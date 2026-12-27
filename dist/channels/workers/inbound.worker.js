"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.processJob = processJob;
exports.createInboundWorker = createInboundWorker;
const provider_runtime_1 = require("../../assistant/provider-runtime");
const commands_1 = require("../../telegram/commands");
const commandHandler_1 = require("../../telegram/commandHandler");
const replyRenderer_1 = require("../../telegram/replyRenderer");
const keyboardRenderer_1 = require("../../telegram/keyboardRenderer");
const errorCategory_1 = require("../../utils/errorCategory");
const logger_1 = require("../../utils/logger");
const claim_1 = require("./claim");
const assistantOperationGuard_1 = require("./assistantOperationGuard");
const retry_1 = require("./retry");
const interaction_service_1 = require("../interaction.service");
const callbackToken_service_1 = require("../callbackToken.service");
const capture_events_1 = require("../../assistant/capture-events");
const errors_1 = require("../../assistant/errors");
const PROVIDER_UNAVAILABLE_MESSAGE = 'The Assistant is not available right now. Please try again later.';
async function markSucceeded(db, jobId, assistantTurnId) {
    await db.channelInboundJob.update({
        where: { id: jobId },
        data: { status: 'SUCCEEDED', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, assistantTurnId },
    });
}
/**
 * Phase 30 channel attribution — best-effort only, never blocks reply
 * delivery. Idempotent (re-stamping TELEGRAM on a replay is a no-op change).
 */
async function stampTelegramChannel(db, turnId, correlationId) {
    if (!turnId)
        return;
    try {
        await db.assistantTurn.update({ where: { id: turnId }, data: { channel: 'TELEGRAM' } });
    }
    catch (error) {
        (0, logger_1.logEvent)('warn', { event: 'channel.turn_attribution_failed', requestId: correlationId, provider: 'telegram', errorCategory: (0, errorCategory_1.categorizeError)(error) });
    }
}
async function markFailed(db, job, category, maxAttempts, backoff) {
    const decision = (0, retry_1.decideRetry)(category, job.attempt, maxAttempts, backoff);
    await db.channelInboundJob.update({
        where: { id: job.id },
        data: decision.outcome === 'retry'
            ? { status: 'FAILED_RETRYABLE', availableAt: decision.availableAt, leaseOwner: null, leaseExpiresAt: null, errorCategory: category }
            : { status: 'FAILED_TERMINAL', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, errorCategory: category },
    });
    return decision.outcome;
}
/** Creates the single outbound delivery for a job, idempotent against a reclaim after the row already exists. */
async function ensureOutboundDelivery(deps, job, text, replyMarkup, targetMessageId) {
    try {
        await deps.db.channelOutboundDelivery.create({
            data: {
                inboundJobId: job.id,
                provider: job.provider,
                kind: 'SEND_MESSAGE',
                destinationChatId: job.externalChatId,
                renderedText: (0, replyRenderer_1.truncateOutbound)(text),
                targetMessageId,
                ...(replyMarkup ? { replyMarkup: replyMarkup } : {}),
            },
        });
    }
    catch (error) {
        if (error.code !== 'P2002')
            throw error;
        // Delivery already created by a previous attempt on this job.
    }
    deps.onOutboundQueued?.();
}
/** Idempotent, mirrors ensureOutboundDelivery — targets the message the pressed inline keyboard is attached to. */
async function ensureKeyboardCleanupDelivery(db, job) {
    if (!job.callbackMessageId)
        return;
    try {
        await db.channelOutboundDelivery.create({
            data: {
                inboundJobId: job.id,
                provider: job.provider,
                kind: 'EDIT_REPLY_MARKUP',
                destinationChatId: job.externalChatId,
                renderedText: '',
                targetMessageId: job.callbackMessageId,
            },
        });
    }
    catch (error) {
        if (error.code !== 'P2002')
            throw error;
    }
}
async function showCallbackProgress(client, job, correlationId) {
    const signal = AbortSignal.timeout(2500);
    const clear = job.callbackMessageId
        ? client.editMessageReplyMarkup(job.externalChatId, job.callbackMessageId, undefined, signal)
        : undefined;
    const sendNotice = client.sendMessage(job.externalChatId, 'Tunggu sebentar, permintaan kamu sedang diproses…', undefined, signal)
        .then(result => result.ok ? result.messageId : undefined, () => undefined)
        .then(messageId => {
        (0, logger_1.logEvent)(messageId ? 'info' : 'warn', {
            event: 'channel.telegram.callback_progress',
            requestId: correlationId,
            provider: 'telegram',
            outcome: messageId ? 'sent' : 'failed',
        });
        return messageId;
    });
    const [cleared, messageId] = await Promise.all([
        clear?.then(result => result.ok, () => false),
        sendNotice,
    ]);
    return { messageId, cleared: cleared ?? false };
}
/**
 * Callback jobs never reach the Assistant NL path (parseTelegramCommand /
 * assistantProviderRuntime.sendMessage) — they route straight to the
 * interaction service, which re-derives ownership and calls the same
 * clarification/draft application services the web path uses.
 */
async function processCallbackJob(deps, job, correlationId) {
    const backoff = { baseMs: 1000, maxMs: 60000 };
    try {
        if (!deps.assistantProviderRuntime) {
            await ensureOutboundDelivery(deps, job, PROVIDER_UNAVAILABLE_MESSAGE);
            await markSucceeded(deps.db, job.id);
            return;
        }
        // Resolve the ingest-time connection in parallel with the token lookup.
        // The token still determines whose operation is recorded; processCallback
        // independently revalidates the current connection before claiming it.
        const [found, linked] = await Promise.all([
            (0, callbackToken_service_1.findCallbackTokenByRaw)(deps.db, job.text),
            job.channelConnectionId
                ? deps.db.channelConnection.findUnique({ where: { id: job.channelConnectionId } })
                : null,
        ]);
        const owner = found && (linked?.id === found.connectionId
            ? linked
            : await deps.db.channelConnection.findUnique({ where: { id: found.connectionId } }));
        const operationUserId = owner ? owner.userId : job.externalSenderId;
        const operationId = (0, assistantOperationGuard_1.channelOperationId)(job.provider, job.id);
        const guard = await (0, assistantOperationGuard_1.beginCallbackOperation)(deps.db, operationId, operationUserId, found?.id ?? null);
        if (guard.status === 'ambiguous') {
            await deps.db.channelInboundJob.update({
                where: { id: job.id },
                data: { status: 'FAILED_TERMINAL', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, errorCategory: 'ambiguous_callback_execution' },
            });
            (0, logger_1.logEvent)('warn', { event: 'channel.inbound.failed', requestId: correlationId, provider: 'telegram', errorCategory: 'internal', retryable: false });
            return;
        }
        let terminalStatus;
        let replyText;
        let keyboard;
        let clearOriginalKeyboard = false;
        let progress;
        if (guard.status === 'replay') {
            // A prior attempt already executed the callback action and recorded the
            // terminal result — reuse it verbatim, never repeat the action for this job.
            terminalStatus = guard.terminalStatus;
            replyText = guard.renderedText;
        }
        else {
            const elapsed = (0, logger_1.startTimer)();
            const result = await (0, interaction_service_1.processCallback)({ db: deps.db, providerRuntime: deps.assistantProviderRuntime }, job, correlationId, found, () => {
                if (deps.telegramClient)
                    progress = showCallbackProgress(deps.telegramClient, job, correlationId);
            });
            terminalStatus = result.terminalStatus;
            replyText = result.replyText;
            clearOriginalKeyboard = result.clearOriginalKeyboard;
            if (result.keyboard)
                keyboard = (0, keyboardRenderer_1.renderInlineKeyboard)(result.keyboard);
            await stampTelegramChannel(deps.db, result.turnId, correlationId);
            (0, logger_1.logEvent)('info', {
                event: 'channel.callback.completed',
                requestId: correlationId,
                provider: 'telegram',
                durationMs: elapsed(),
                terminalStatus,
            });
        }
        const notice = await progress;
        await ensureOutboundDelivery(deps, job, replyText, keyboard, notice?.messageId);
        if (guard.status === 'new') {
            // Store buttons together with the reply before recording completion, so a
            // replay cannot replace the corrected review message with a text-only one.
            await (0, assistantOperationGuard_1.completeCallbackOperation)(deps.db, operationId, terminalStatus, replyText);
        }
        if (clearOriginalKeyboard && !notice?.cleared) {
            await ensureKeyboardCleanupDelivery(deps.db, job);
            (0, logger_1.logEvent)('info', { event: 'channel.telegram.keyboard_cleanup_scheduled', requestId: correlationId, provider: 'telegram' });
        }
        await markSucceeded(deps.db, job.id);
        (0, logger_1.logEvent)('info', { event: 'channel.inbound.completed', requestId: correlationId, provider: 'telegram', attempt: job.attempt });
    }
    catch (error) {
        const category = (0, errorCategory_1.categorizeError)(error);
        (0, logger_1.logEvent)('warn', { event: 'channel.callback.rejected', requestId: correlationId, provider: 'telegram', errorCategory: category });
        const outcome = await markFailed(deps.db, job, category, deps.config.maxAttemptsInbound, backoff);
        (0, logger_1.logEvent)(outcome === 'retry' ? 'info' : 'warn', {
            event: outcome === 'retry' ? 'channel.inbound.retry_scheduled' : 'channel.inbound.failed',
            requestId: correlationId,
            provider: 'telegram',
            attempt: job.attempt,
            errorCategory: category,
            retryable: outcome === 'retry',
        });
    }
}
/**
 * Exported for direct unit testing — pollOnce composes this with the raw-SQL claim step.
 * The single Telegram entry point: every Assistant service call below emits its
 * capture events (Phase 35.1) labelled TELEGRAM.
 */
function processJob(deps, job, correlationId) {
    return (0, capture_events_1.runWithCaptureSource)('TELEGRAM', () => (job.kind === 'CALLBACK'
        ? processCallbackJob(deps, job, correlationId)
        : processMessageJob(deps, job, correlationId)));
}
function showTyping(client, chatId, correlationId) {
    const stop = new AbortController();
    const refresh = async () => {
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(1500)]);
        return client.sendTyping(chatId, signal).catch(() => undefined);
    };
    void refresh().then(result => {
        (0, logger_1.logEvent)(result?.ok ? 'info' : 'warn', {
            event: 'channel.telegram.typing',
            requestId: correlationId,
            provider: 'telegram',
            outcome: result?.ok ? 'sent' : 'failed',
        });
    });
    const timer = setInterval(() => { void refresh(); }, 4000);
    return () => {
        clearInterval(timer);
        stop.abort();
    };
}
const AMOUNT_REPLY = /^(?:rp\s*)?\d[\d.,]*(?:\s*(?:rb|ribu|jt|juta|k))?$/iu;
function readDraftEditReply(message) {
    const text = message.trim();
    const command = /^\/(nominal|dompet)(?:@\w+)?(?:\s+(.+))?$/iu.exec(text);
    if (command)
        return { field: command[1].toLowerCase() === 'nominal' ? 'AMOUNT' : 'WALLET', value: command[2]?.trim() ?? '', explicit: true };
    if (AMOUNT_REPLY.test(text))
        return { field: 'AMOUNT', value: text, explicit: false };
    return undefined;
}
async function processDraftEditReply(deps, job, scope, input) {
    const runtime = deps.assistantProviderRuntime;
    const pending = await runtime.findTelegramDraftEdit(scope);
    const operationId = (0, assistantOperationGuard_1.channelOperationId)(job.provider, job.id);
    if (!pending && !input.explicit) {
        if (job.attempt < 2)
            return false;
        const existing = await deps.db.channelAssistantOperation.findUnique({ where: { id: operationId }, select: { kind: true } });
        if (existing?.kind !== 'CALLBACK_INTERACTION')
            return false;
    }
    const guard = await (0, assistantOperationGuard_1.beginCallbackOperation)(deps.db, operationId, scope.userId, null);
    if (guard.status === 'ambiguous') {
        await ensureOutboundDelivery(deps, job, 'Koreksi sebelumnya belum bisa dipastikan. Periksa draft terbaru sebelum melanjutkan.');
        await markSucceeded(deps.db, job.id);
        return true;
    }
    if (guard.status === 'replay') {
        await ensureOutboundDelivery(deps, job, guard.renderedText);
        await markSucceeded(deps.db, job.id);
        return true;
    }
    let status = 'edit_input_invalid';
    let text = 'Buka Ubah nominal atau Ubah dompet dari draft yang ingin dikoreksi.';
    let keyboard;
    if (pending?.channelEditField === input.field) {
        const amountText = input.value.replace(/^rp\s*/iu, '');
        const amount = /^[1-9]\d{0,12}$/.test(amountText)
            ? amountText : AMOUNT_REPLY.test(input.value) ? (0, provider_runtime_1.recoverSingleExplicitIndonesianAmount)(input.value) : null;
        const action = input.field === 'AMOUNT'
            ? (amount ? { kind: 'amount', amount } : undefined)
            : (input.value ? { kind: 'walletName', name: input.value } : undefined);
        text = input.field === 'AMOUNT' ? 'Ketik nominal yang valid, misalnya 32 ribu.' : 'Ketik /dompet diikuti nama lengkap dompet.';
        if (action) {
            try {
                const edited = await runtime.editTelegramDraft(scope, pending.id, pending.revision, action);
                const rendered = await (0, interaction_service_1.renderEditedDraft)(deps.db, scope.connectionId, scope.conversationId, edited);
                status = rendered.terminalStatus;
                text = rendered.replyText;
                if (rendered.keyboard)
                    keyboard = (0, keyboardRenderer_1.renderInlineKeyboard)(rendered.keyboard);
            }
            catch (error) {
                if (!(error instanceof errors_1.AssistantError))
                    throw error;
                text = error.detail === 'STALE_REVISION' ? 'Draft ini sudah berubah. Gunakan draft terbaru.' : error.message;
            }
        }
    }
    await ensureOutboundDelivery(deps, job, text, keyboard);
    await (0, assistantOperationGuard_1.completeCallbackOperation)(deps.db, operationId, status, text);
    await markSucceeded(deps.db, job.id);
    return true;
}
async function processMessageJob(deps, job, correlationId) {
    let stopTyping;
    const backoff = { baseMs: 1000, maxMs: 60000 };
    try {
        const editReply = readDraftEditReply(job.text);
        const command = editReply?.explicit ? null : (0, commands_1.parseTelegramCommand)(job.text);
        if (command) {
            const reply = await (0, commandHandler_1.handleTelegramCommand)({ linkTokens: deps.linkTokens, connections: deps.connections }, command, job.externalSenderId, job.externalChatId);
            await ensureOutboundDelivery(deps, job, reply);
            await markSucceeded(deps.db, job.id);
            (0, logger_1.logEvent)('info', { event: 'channel.inbound.completed', requestId: correlationId, provider: 'telegram', attempt: job.attempt });
            return;
        }
        const activeConnection = await deps.connections.getActiveConnection('TELEGRAM', job.externalSenderId);
        if (!activeConnection) {
            const reply = 'Your Telegram account is not linked yet. Open Pocket Mint on the web, generate a linking code, then send /link <code> here.';
            await ensureOutboundDelivery(deps, job, reply);
            await markSucceeded(deps.db, job.id);
            return;
        }
        if (!deps.assistantProviderRuntime) {
            await ensureOutboundDelivery(deps, job, PROVIDER_UNAVAILABLE_MESSAGE);
            await markSucceeded(deps.db, job.id);
            return;
        }
        if (editReply && activeConnection.conversationId && await processDraftEditReply(deps, job, {
            userId: activeConnection.userId, connectionId: activeConnection.id, conversationId: activeConnection.conversationId,
        }, editReply))
            return;
        const operationId = (0, assistantOperationGuard_1.channelOperationId)(job.provider, job.id);
        const guard = await (0, assistantOperationGuard_1.beginAssistantOperation)(deps.db, operationId, activeConnection.userId);
        if (guard.status === 'ambiguous') {
            await deps.db.channelInboundJob.update({
                where: { id: job.id },
                data: { status: 'FAILED_TERMINAL', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, errorCategory: 'ambiguous_assistant_execution' },
            });
            (0, logger_1.logEvent)('warn', { event: 'channel.inbound.failed', requestId: correlationId, provider: 'telegram', errorCategory: 'internal', retryable: false });
            return;
        }
        let turnId;
        let replyText;
        let keyboard;
        if (guard.status === 'replay') {
            // A prior attempt on this job already completed the Assistant call and
            // recorded the rendered reply — reuse it verbatim, never call the
            // Assistant again for this job (crash-window C). No keyboard is
            // rebuilt on replay: buttons are rendered once, at first success, same
            // as the callback path.
            turnId = guard.turnId;
            replyText = guard.renderedText;
        }
        else {
            const elapsed = (0, logger_1.startTimer)();
            if (deps.telegramClient)
                stopTyping = showTyping(deps.telegramClient, job.externalChatId, correlationId);
            (0, logger_1.logEvent)('info', { event: 'channel.assistant.started', requestId: correlationId, provider: 'telegram' });
            const result = await deps.assistantProviderRuntime.sendMessage(activeConnection.userId, correlationId, {
                message: job.text,
                ...(activeConnection.conversationId ? { conversationId: activeConnection.conversationId } : {}),
            });
            (0, logger_1.logEvent)('info', {
                event: 'channel.assistant.completed',
                requestId: correlationId,
                provider: 'telegram',
                durationMs: elapsed(),
                outcome: result.response.status,
            });
            const responseConversationId = result.response.conversationId;
            if (responseConversationId && responseConversationId !== activeConnection.conversationId) {
                await deps.connections.setCurrentConversation(activeConnection.id, responseConversationId);
            }
            turnId = result.response.turnId;
            // Only a clarification (with supported options) or a freshly created
            // draft gets rendered as an inline keyboard — everything else
            // (unsupported/rejected/plain analytics success) falls back to the
            // existing bounded text rendering, unchanged from Phase 25.
            const responseStatus = result.response.status;
            if (responseStatus === 'clarification_required' || responseStatus === 'success') {
                const rendered = await (0, interaction_service_1.renderApplicationResult)(deps.db, activeConnection.id, responseConversationId ?? activeConnection.conversationId ?? '', result);
                if (rendered.keyboard) {
                    replyText = rendered.replyText;
                    keyboard = (0, keyboardRenderer_1.renderInlineKeyboard)(rendered.keyboard);
                }
                else {
                    replyText = (0, replyRenderer_1.renderAssistantReply)(result.response);
                }
            }
            else {
                replyText = (0, replyRenderer_1.renderAssistantReply)(result.response);
            }
            await (0, assistantOperationGuard_1.completeAssistantOperation)(deps.db, operationId, turnId, replyText);
        }
        stopTyping?.();
        await Promise.all([
            stampTelegramChannel(deps.db, turnId, correlationId),
            ensureOutboundDelivery(deps, job, replyText, keyboard),
        ]);
        await markSucceeded(deps.db, job.id, turnId);
        (0, logger_1.logEvent)('info', { event: 'channel.inbound.completed', requestId: correlationId, provider: 'telegram', attempt: job.attempt });
    }
    catch (error) {
        const category = (0, errorCategory_1.categorizeError)(error);
        (0, logger_1.logEvent)('warn', { event: 'channel.assistant.failed', requestId: correlationId, provider: 'telegram', errorCategory: category });
        const outcome = await markFailed(deps.db, job, category, deps.config.maxAttemptsInbound, backoff);
        (0, logger_1.logEvent)(outcome === 'retry' ? 'info' : 'warn', {
            event: outcome === 'retry' ? 'channel.inbound.retry_scheduled' : 'channel.inbound.failed',
            requestId: correlationId,
            provider: 'telegram',
            attempt: job.attempt,
            errorCategory: category,
            retryable: outcome === 'retry',
        });
    }
    finally {
        stopTyping?.();
    }
}
function createInboundWorker(deps) {
    async function pollOnce() {
        const jobs = await (0, claim_1.claimInboundJobs)(deps.db, { batchSize: deps.config.batchSize, leaseMs: deps.config.leaseMs, owner: deps.owner });
        for (const job of jobs) {
            if (job.attempt > 1) {
                (0, logger_1.logEvent)('info', { event: 'channel.inbound.claimed', requestId: job.id, provider: 'telegram', attempt: job.attempt, leaseRecovered: true });
            }
            await processJob(deps, job, job.id);
        }
        return jobs.length;
    }
    return { pollOnce };
}
//# sourceMappingURL=inbound.worker.js.map