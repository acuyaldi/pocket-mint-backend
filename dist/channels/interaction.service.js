"use strict";
// ============================================================
// Channel interaction orchestration — the ONLY place a callback job's
// button press is turned into an authoritative action.
// ------------------------------------------------------------
// Re-derives ownership entirely server-side (never trusts Telegram callback
// data as an identifier), then calls the exact same clarification/draft
// application-service methods the web HTTP path uses, via the
// AssistantProviderRuntime passthroughs — no parallel financial logic, no
// natural-language interpretation, no direct transaction creation. See
// docs/product/decisions/016 and test/channels/telegramAdapterBoundary.test.ts.
// ============================================================
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderEditedDraft = renderEditedDraft;
exports.renderApplicationResult = renderApplicationResult;
exports.processCallback = processCallback;
const errors_1 = require("../assistant/errors");
const callbackToken_service_1 = require("./callbackToken.service");
const logger_1 = require("../utils/logger");
const TERMINAL_MESSAGES = {
    not_found: 'This action is no longer available. Please restart in the app or send a new message.',
    consumed: 'This action was already handled.',
    expired: 'This action has expired. Please restart in the app or send a new message.',
    cancelled: 'This action was already cancelled.',
    stale: 'This is no longer valid — the conversation has moved on. Please restart in the app or send a new message.',
    connection_revoked: 'Your Telegram connection is no longer active. Please relink your account in the app.',
    restart_required: 'This action could not be completed. Please restart in the app or send a new message.',
};
function terminal(status, clearOriginalKeyboard = true) {
    return { terminalStatus: status, replyText: TERMINAL_MESSAGES[status] ?? TERMINAL_MESSAGES.restart_required, clearOriginalKeyboard };
}
function mapTokenStatus(status) {
    switch (status) {
        case 'CONSUMED': return 'consumed';
        case 'EXPIRED': return 'expired';
        case 'CANCELLED': return 'cancelled';
        case 'STALE': return 'stale';
        default: return 'restart_required';
    }
}
function mapAssistantErrorToStatus(error) {
    switch (error.code) {
        case 'ASSISTANT_CLARIFICATION_ALREADY_CONSUMED': return 'consumed';
        case 'ASSISTANT_CLARIFICATION_CANCELLED': return 'cancelled';
        case 'ASSISTANT_CLARIFICATION_EXPIRED': return 'expired';
        case 'ASSISTANT_CLARIFICATION_STALE': return 'stale';
        case 'ASSISTANT_CLARIFICATION_NOT_FOUND': return 'not_found';
        case 'ASSISTANT_CLARIFICATION_INVALID_OPTION': return 'not_found';
        case 'ASSISTANT_DRAFT_CONFLICT':
            if (error.detail === 'STALE_REVISION')
                return 'stale';
            return error.detail === 'EXPIRED' ? 'expired' : 'conflict';
        case 'ASSISTANT_IDEMPOTENCY_CONFLICT': return 'conflict';
        case 'ASSISTANT_DRAFT_NOT_FOUND': return 'not_found';
        // Phase 38.1 — draft untouched, confirmable again from the app after restore.
        case 'ASSISTANT_CONVERSATION_NOT_CONTINUABLE': return 'archived';
        default: return 'failed';
    }
}
/** Persists one ChannelCallbackToken per option and builds the neutral button descriptors for a fresh clarification. */
async function buildClarificationKeyboard(db, connectionId, conversationId, projection) {
    // TRANSFER wallet buttons name their slot so source and destination never read alike.
    const prefix = projection.transfer?.field === 'SOURCE_WALLET' ? 'Dari: ' : projection.transfer?.field === 'DESTINATION_WALLET' ? 'Ke: ' : '';
    const scope = { connectionId, conversationId, clarificationRequestId: projection.clarificationId };
    const tokens = await (0, callbackToken_service_1.createCallbackTokens)(db, [
        ...projection.options.map(option => ({
            ...scope, interactionType: 'CLARIFICATION_SELECT', actionSecret: option.token,
        })),
        { ...scope, interactionType: 'CLARIFICATION_CANCEL' },
    ]);
    return [
        ...projection.options.map((option, index) => ({
            label: `${prefix}${option.label}`,
            ...(option.discriminator ? { discriminator: option.discriminator } : {}),
            token: tokens[index],
        })),
        { label: 'Cancel', token: tokens[projection.options.length] },
    ];
}
async function buildDraftKeyboard(db, connectionId, conversationId, draftId, revision = 0) {
    const scope = { connectionId, conversationId, financialDraftId: draftId, draftRevision: revision };
    const [confirm, cancel, amount, wallet] = await (0, callbackToken_service_1.createCallbackTokens)(db, [
        { ...scope, interactionType: 'DRAFT_CONFIRM' },
        { ...scope, interactionType: 'DRAFT_CANCEL' },
        { ...scope, interactionType: 'DRAFT_EDIT_AMOUNT' },
        { ...scope, interactionType: 'DRAFT_EDIT_WALLET' },
    ]);
    return [
        [{ label: 'Konfirmasi', token: confirm }, { label: 'Batal', token: cancel }],
        [{ label: 'Ubah nominal', token: amount }, { label: 'Ubah dompet', token: wallet }],
    ];
}
async function renderEditedDraft(db, connectionId, conversationId, draft) {
    if (!draft.field) {
        const rows = await buildDraftKeyboard(db, connectionId, conversationId, draft.draftId, draft.revision);
        return { terminalStatus: 'draft_ready', replyText: draft.text, keyboard: { rows }, clearOriginalKeyboard: true };
    }
    const scope = { connectionId, conversationId, financialDraftId: draft.draftId, draftRevision: draft.revision };
    const options = draft.wallets ?? [];
    const tokens = await (0, callbackToken_service_1.createCallbackTokens)(db, [
        ...options.map(wallet => ({ ...scope, interactionType: 'DRAFT_SELECT_WALLET', actionSecret: wallet.id })),
        { ...scope, interactionType: 'DRAFT_RESUME_REVIEW' },
    ]);
    const rows = options.map((wallet, index) => [{ label: wallet.name, discriminator: wallet.type, token: tokens[index] }]);
    return {
        terminalStatus: 'draft_editing', replyText: draft.text, clearOriginalKeyboard: true,
        keyboard: { rows: [...rows, [{ label: 'Batal ubah', token: tokens[options.length] }]] },
    };
}
/**
 * Interprets an AssistantApplicationResult (from a callback-driven
 * clarification select/cancel, OR the very first message-path Assistant
 * turn) into a bounded interaction result, chaining a new keyboard when the
 * result unlocked a further clarification or draft. Exported so the
 * inbound-message worker can render buttons for a fresh Assistant turn too,
 * not only for callback follow-ups.
 */
async function renderApplicationResult(db, connectionId, conversationId, result) {
    const response = result.response;
    if (response.status === 'clarification_required' && response.data?.kind === 'entity_selection' && response.data.clarification?.options) {
        const buttons = await buildClarificationKeyboard(db, connectionId, conversationId, {
            clarificationId: response.data.clarification.clarificationId,
            options: response.data.clarification.options,
            transfer: response.data.clarification.transfer,
        });
        return {
            terminalStatus: 'clarification_advanced',
            replyText: response.data.clarification.prompt ?? response.message ?? 'Please choose one option.',
            keyboard: { rows: buttons.map((b) => [b]) },
            clearOriginalKeyboard: true,
            turnId: response.turnId,
        };
    }
    if (response.status === 'clarification_required' && response.data?.kind === 'guided_fields') {
        return {
            terminalStatus: 'guided_fields_handoff',
            replyText: response.message ?? 'Please continue in the Pocket Mint web app to complete this clarification.',
            clearOriginalKeyboard: true,
            turnId: response.turnId,
        };
    }
    // TRANSFER is excluded from Telegram interactive confirm/cancel (PD-026) —
    // it always gets the same fixed web-handoff fallback as an unsupported
    // capability, never an inline keyboard.
    if (response.status === 'success' && response.data?.draftId && response.data.preview?.type === 'TRANSFER') {
        return {
            terminalStatus: 'guided_fields_handoff',
            replyText: 'Please continue in the Pocket Mint web app to review and confirm this transfer.',
            clearOriginalKeyboard: true,
            turnId: response.turnId,
        };
    }
    if (response.status === 'success' && response.data?.draftId) {
        const rows = await buildDraftKeyboard(db, connectionId, conversationId, response.data.draftId);
        return {
            terminalStatus: 'draft_ready',
            replyText: response.data.renderedText ?? response.renderedText ?? 'Draft transaksi siap dikonfirmasi.',
            keyboard: { rows },
            clearOriginalKeyboard: true,
            turnId: response.turnId,
        };
    }
    if (response.status === 'success') {
        return { terminalStatus: 'success', replyText: response.message ?? response.renderedText ?? 'Done.', clearOriginalKeyboard: true, turnId: response.turnId };
    }
    return { terminalStatus: 'failed', replyText: response.message ?? 'This action could not be completed.', clearOriginalKeyboard: true, turnId: response.turnId };
}
/**
 * The single entry point for a CALLBACK job. Re-derives every piece of
 * ownership server-side before calling any authoritative service, and
 * atomically claims the callback token as the race gate between two
 * independent button presses on the same token (mirrors the Persistent
 * Clarification Engine's own PENDING->CONSUMED claim).
 */
async function processCallback(deps, job, correlationId, token, onAccepted) {
    const found = token === undefined ? await (0, callbackToken_service_1.findCallbackTokenByRaw)(deps.db, job.text) : token;
    if (!found) {
        (0, logger_1.logEvent)('info', { event: 'channel.callback.terminal', requestId: correlationId, provider: 'telegram', terminalStatus: 'not_found' });
        return terminal('not_found');
    }
    if (found.status !== 'PENDING') {
        const status = mapTokenStatus(found.status);
        (0, logger_1.logEvent)('info', { event: 'channel.callback.terminal', requestId: correlationId, provider: 'telegram', terminalStatus: status, interactionType: found.interactionType });
        return terminal(status);
    }
    if (found.expiresAt.getTime() <= Date.now()) {
        await (0, callbackToken_service_1.expireCallbackToken)(deps.db, found.id);
        (0, logger_1.logEvent)('info', { event: 'channel.callback.token_expired', requestId: correlationId, provider: 'telegram', interactionType: found.interactionType });
        return terminal('expired');
    }
    const connection = await deps.db.channelConnection.findUnique({ where: { id: found.connectionId } });
    if (!connection || connection.status !== 'ACTIVE') {
        (0, logger_1.logEvent)('warn', { event: 'channel.callback.rejected', requestId: correlationId, provider: 'telegram', outcome: 'connection_revoked' });
        return terminal('connection_revoked');
    }
    if (connection.externalUserId !== job.externalSenderId) {
        // Never reveal *why* — from Telegram's perspective this looks identical to a stale/expired button.
        (0, logger_1.logEvent)('warn', { event: 'channel.callback.rejected', requestId: correlationId, provider: 'telegram', outcome: 'identity_mismatch' });
        return terminal('restart_required');
    }
    if (found.conversationId !== connection.conversationId) {
        (0, logger_1.logEvent)('info', { event: 'channel.callback.terminal', requestId: correlationId, provider: 'telegram', terminalStatus: 'stale' });
        return terminal('stale');
    }
    const claimed = await (0, callbackToken_service_1.claimCallbackToken)(deps.db, found.id);
    if (!claimed) {
        const current = await deps.db.channelCallbackToken.findUniqueOrThrow({ where: { id: found.id } });
        const status = mapTokenStatus(current.status);
        (0, logger_1.logEvent)('info', { event: 'channel.callback.duplicate', requestId: correlationId, provider: 'telegram', terminalStatus: status });
        return terminal(status);
    }
    (0, logger_1.logEvent)('info', { event: 'channel.callback.token_consumed', requestId: correlationId, provider: 'telegram', interactionType: found.interactionType });
    const userId = connection.userId;
    const interactionType = found.interactionType;
    try {
        if (interactionType === 'CLARIFICATION_SELECT') {
            if (!found.actionSecret || !found.clarificationRequestId)
                return terminal('restart_required');
            onAccepted?.();
            const result = await deps.providerRuntime.selectClarification(userId, correlationId, found.actionSecret, found.conversationId, found.clarificationRequestId);
            return await renderApplicationResult(deps.db, found.connectionId, found.conversationId, result);
        }
        if (interactionType === 'CLARIFICATION_CANCEL') {
            if (!found.clarificationRequestId)
                return terminal('restart_required');
            const result = await deps.providerRuntime.cancelClarification(userId, correlationId, found.clarificationRequestId, found.conversationId);
            return await renderApplicationResult(deps.db, found.connectionId, found.conversationId, result);
        }
        let edit;
        if (interactionType === 'DRAFT_EDIT_AMOUNT')
            edit = { kind: 'start', field: 'AMOUNT' };
        if (interactionType === 'DRAFT_EDIT_WALLET')
            edit = { kind: 'start', field: 'WALLET' };
        if (interactionType === 'DRAFT_SELECT_WALLET' && found.actionSecret)
            edit = { kind: 'wallet', walletId: found.actionSecret };
        if (interactionType === 'DRAFT_RESUME_REVIEW')
            edit = { kind: 'resume' };
        if (edit && found.financialDraftId) {
            const draft = await deps.providerRuntime.editTelegramDraft({ userId, connectionId: found.connectionId, conversationId: found.conversationId }, found.financialDraftId, found.draftRevision ?? 0, edit);
            return await renderEditedDraft(deps.db, found.connectionId, found.conversationId, draft);
        }
        if (interactionType === 'DRAFT_CONFIRM') {
            if (!found.financialDraftId)
                return terminal('restart_required');
            onAccepted?.();
            const idempotencyKey = `channel:telegram:${found.id}`;
            const result = await deps.providerRuntime.confirmDraft(userId, found.financialDraftId, idempotencyKey, correlationId, found.draftRevision ?? 0);
            return {
                terminalStatus: result.status.toLowerCase(),
                replyText: result.renderedText ?? 'Transaksi sudah tersimpan.',
                clearOriginalKeyboard: true,
                turnId: result.turnId,
            };
        }
        if (interactionType !== 'DRAFT_CANCEL' || !found.financialDraftId)
            return terminal('restart_required');
        const result = await deps.providerRuntime.cancelDraft(userId, found.financialDraftId, correlationId, found.draftRevision ?? 0);
        return { terminalStatus: result.status.toLowerCase(), replyText: 'Draft cancelled.', clearOriginalKeyboard: true };
    }
    catch (error) {
        const status = error instanceof errors_1.AssistantError ? mapAssistantErrorToStatus(error) : 'failed';
        const message = status === 'stale' ? 'Draft ini sudah berubah. Gunakan tombol pada draft terbaru.'
            : error instanceof errors_1.AssistantError ? error.message : 'This action could not be completed.';
        (0, logger_1.logEvent)('warn', { event: 'channel.callback.rejected', requestId: correlationId, provider: 'telegram', outcome: status });
        const editRejected = interactionType === 'DRAFT_EDIT_AMOUNT' || interactionType === 'DRAFT_EDIT_WALLET'
            || interactionType === 'DRAFT_SELECT_WALLET' || interactionType === 'DRAFT_RESUME_REVIEW';
        return { terminalStatus: status, replyText: message, clearOriginalKeyboard: !editRejected || status === 'stale' };
    }
}
//# sourceMappingURL=interaction.service.js.map