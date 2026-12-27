import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import type { ChannelConnectionService } from '../connection.service';
import type { ChannelLinkTokenService } from '../linkToken.service';
import type { AssistantProviderRuntime } from '../../assistant/provider-runtime';
import { parseTelegramCommand } from '../../telegram/commands';
import { handleTelegramCommand } from '../../telegram/commandHandler';
import { renderAssistantReply, truncateOutbound } from '../../telegram/replyRenderer';
import { renderInlineKeyboard } from '../../telegram/keyboardRenderer';
import { categorizeError } from '../../utils/errorCategory';
import { logEvent, startTimer } from '../../utils/logger';
import { claimInboundJobs, type ClaimedInboundJob } from './claim';
import {
  beginAssistantOperation,
  beginCallbackOperation,
  channelOperationId,
  completeAssistantOperation,
  completeCallbackOperation,
} from './assistantOperationGuard';
import { decideRetry } from './retry';
import { cleanupChannelRecords } from '../retention';
import { processCallback, renderApplicationResult } from '../interaction.service';
import { findCallbackTokenByRaw } from '../callbackToken.service';
import type { ChannelWorkerConfig } from '../workerConfig';
import { runWithCaptureSource } from '../../assistant/capture-events';
import type { TelegramClient } from '../../telegram/client';

export interface InboundWorkerDeps {
  readonly db: PrismaClient;
  readonly connections: ChannelConnectionService;
  readonly linkTokens: ChannelLinkTokenService;
  readonly assistantProviderRuntime?: AssistantProviderRuntime;
  readonly telegramClient?: TelegramClient;
  readonly onOutboundQueued?: () => void;
  readonly config: ChannelWorkerConfig;
  readonly owner: string;
}

const PROVIDER_UNAVAILABLE_MESSAGE = 'The Assistant is not available right now. Please try again later.';

async function markSucceeded(db: PrismaClient, jobId: string, assistantTurnId?: string): Promise<void> {
  await db.channelInboundJob.update({
    where: { id: jobId },
    data: { status: 'SUCCEEDED', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, assistantTurnId },
  });
}

/**
 * Phase 30 channel attribution — best-effort only, never blocks reply
 * delivery. Idempotent (re-stamping TELEGRAM on a replay is a no-op change).
 */
async function stampTelegramChannel(db: PrismaClient, turnId: string | undefined, correlationId: string): Promise<void> {
  if (!turnId) return;
  try {
    await db.assistantTurn.update({ where: { id: turnId }, data: { channel: 'TELEGRAM' } });
  } catch (error) {
    logEvent('warn', { event: 'channel.turn_attribution_failed', requestId: correlationId, provider: 'telegram', errorCategory: categorizeError(error) });
  }
}

async function markFailed(
  db: PrismaClient,
  job: ClaimedInboundJob,
  category: ReturnType<typeof categorizeError>,
  maxAttempts: number,
  backoff: { baseMs: number; maxMs: number },
): Promise<'retry' | 'terminal'> {
  const decision = decideRetry(category, job.attempt, maxAttempts, backoff);
  await db.channelInboundJob.update({
    where: { id: job.id },
    data: decision.outcome === 'retry'
      ? { status: 'FAILED_RETRYABLE', availableAt: decision.availableAt, leaseOwner: null, leaseExpiresAt: null, errorCategory: category }
      : { status: 'FAILED_TERMINAL', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, errorCategory: category },
  });
  return decision.outcome;
}

/** Creates the single outbound delivery for a job, idempotent against a reclaim after the row already exists. */
async function ensureOutboundDelivery(
  deps: InboundWorkerDeps,
  job: ClaimedInboundJob,
  text: string,
  replyMarkup?: unknown,
  targetMessageId?: string,
): Promise<void> {
  try {
    await deps.db.channelOutboundDelivery.create({
      data: {
        inboundJobId: job.id,
        provider: job.provider as 'TELEGRAM',
        kind: 'SEND_MESSAGE',
        destinationChatId: job.externalChatId,
        renderedText: truncateOutbound(text),
        targetMessageId,
        ...(replyMarkup ? { replyMarkup: replyMarkup as Prisma.InputJsonValue } : {}),
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error;
    // Delivery already created by a previous attempt on this job.
  }
  deps.onOutboundQueued?.();
}

/** Idempotent, mirrors ensureOutboundDelivery — targets the message the pressed inline keyboard is attached to. */
async function ensureKeyboardCleanupDelivery(db: PrismaClient, job: ClaimedInboundJob): Promise<void> {
  if (!job.callbackMessageId) return;
  try {
    await db.channelOutboundDelivery.create({
      data: {
        inboundJobId: job.id,
        provider: job.provider as 'TELEGRAM',
        kind: 'EDIT_REPLY_MARKUP',
        destinationChatId: job.externalChatId,
        renderedText: '',
        targetMessageId: job.callbackMessageId,
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error;
  }
}

type CallbackProgress = { messageId?: string; cleared: boolean };

async function showCallbackProgress(client: TelegramClient, job: ClaimedInboundJob, correlationId: string): Promise<CallbackProgress> {
  const signal = AbortSignal.timeout(2500);
  const clear = job.callbackMessageId
    ? client.editMessageReplyMarkup(job.externalChatId, job.callbackMessageId, undefined, signal)
    : undefined;
  const sendNotice = client.sendMessage(job.externalChatId, 'Tunggu sebentar, permintaan kamu sedang diproses…', undefined, signal)
    .then(result => result.ok ? result.messageId : undefined, () => undefined)
    .then(messageId => {
      logEvent(messageId ? 'info' : 'warn', {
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
async function processCallbackJob(deps: InboundWorkerDeps, job: ClaimedInboundJob, correlationId: string): Promise<void> {
  const backoff = { baseMs: 1000, maxMs: 60_000 };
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
      findCallbackTokenByRaw(deps.db, job.text),
      job.channelConnectionId
        ? deps.db.channelConnection.findUnique({ where: { id: job.channelConnectionId } })
        : null,
    ]);
    const owner = found && (linked?.id === found.connectionId
      ? linked
      : await deps.db.channelConnection.findUnique({ where: { id: found.connectionId } }));
    const operationUserId = owner ? owner.userId : job.externalSenderId;
    const operationId = channelOperationId(job.provider, job.id);
    const guard = await beginCallbackOperation(deps.db, operationId, operationUserId, found?.id ?? null);

    if (guard.status === 'ambiguous') {
      await deps.db.channelInboundJob.update({
        where: { id: job.id },
        data: { status: 'FAILED_TERMINAL', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, errorCategory: 'ambiguous_callback_execution' },
      });
      logEvent('warn', { event: 'channel.inbound.failed', requestId: correlationId, provider: 'telegram', errorCategory: 'internal', retryable: false });
      return;
    }

    let terminalStatus: string;
    let replyText: string;
    let keyboard: ReturnType<typeof renderInlineKeyboard> | undefined;
    let clearOriginalKeyboard = false;
    let progress: Promise<CallbackProgress> | undefined;

    if (guard.status === 'replay') {
      // A prior attempt already executed the callback action and recorded the
      // terminal result — reuse it verbatim, never repeat the action for this job.
      terminalStatus = guard.terminalStatus;
      replyText = guard.renderedText;
    } else {
      const elapsed = startTimer();
      const result = await processCallback({ db: deps.db, providerRuntime: deps.assistantProviderRuntime }, job, correlationId, found, () => {
        if (deps.telegramClient) progress = showCallbackProgress(deps.telegramClient, job, correlationId);
      });
      terminalStatus = result.terminalStatus;
      replyText = result.replyText;
      clearOriginalKeyboard = result.clearOriginalKeyboard;
      if (result.keyboard) keyboard = renderInlineKeyboard(result.keyboard);
      await Promise.all([
        completeCallbackOperation(deps.db, operationId, terminalStatus, replyText),
        stampTelegramChannel(deps.db, result.turnId, correlationId),
      ]);
      logEvent('info', {
        event: 'channel.callback.completed',
        requestId: correlationId,
        provider: 'telegram',
        durationMs: elapsed(),
        terminalStatus,
      });
    }

    const notice = await progress;
    await ensureOutboundDelivery(deps, job, replyText, keyboard, notice?.messageId);
    if (clearOriginalKeyboard && !notice?.cleared) {
      await ensureKeyboardCleanupDelivery(deps.db, job);
      logEvent('info', { event: 'channel.telegram.keyboard_cleanup_scheduled', requestId: correlationId, provider: 'telegram' });
    }
    await markSucceeded(deps.db, job.id);
    logEvent('info', { event: 'channel.inbound.completed', requestId: correlationId, provider: 'telegram', attempt: job.attempt });
  } catch (error) {
    const category = categorizeError(error);
    logEvent('warn', { event: 'channel.callback.rejected', requestId: correlationId, provider: 'telegram', errorCategory: category });
    const outcome = await markFailed(deps.db, job, category, deps.config.maxAttemptsInbound, backoff);
    logEvent(outcome === 'retry' ? 'info' : 'warn', {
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
export function processJob(deps: InboundWorkerDeps, job: ClaimedInboundJob, correlationId: string): Promise<void> {
  return runWithCaptureSource('TELEGRAM', () => (job.kind === 'CALLBACK'
    ? processCallbackJob(deps, job, correlationId)
    : processMessageJob(deps, job, correlationId)));
}

function showTyping(client: TelegramClient, chatId: string, correlationId: string): () => void {
  const stop = new AbortController();
  const refresh = async () => {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(1500)]);
    return client.sendTyping(chatId, signal).catch(() => undefined);
  };
  void refresh().then(result => {
    logEvent(result?.ok ? 'info' : 'warn', {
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

async function processMessageJob(deps: InboundWorkerDeps, job: ClaimedInboundJob, correlationId: string): Promise<void> {
  let stopTyping: (() => void) | undefined;
  const backoff = { baseMs: 1000, maxMs: 60_000 };
  try {
    const command = parseTelegramCommand(job.text);

    if (command) {
      const reply = await handleTelegramCommand(
        { linkTokens: deps.linkTokens, connections: deps.connections },
        command,
        job.externalSenderId,
        job.externalChatId,
      );
      await ensureOutboundDelivery(deps, job, reply);
      await markSucceeded(deps.db, job.id);
      logEvent('info', { event: 'channel.inbound.completed', requestId: correlationId, provider: 'telegram', attempt: job.attempt });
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

    const operationId = channelOperationId(job.provider, job.id);
    const guard = await beginAssistantOperation(deps.db, operationId, activeConnection.userId);

    if (guard.status === 'ambiguous') {
      await deps.db.channelInboundJob.update({
        where: { id: job.id },
        data: { status: 'FAILED_TERMINAL', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, errorCategory: 'ambiguous_assistant_execution' },
      });
      logEvent('warn', { event: 'channel.inbound.failed', requestId: correlationId, provider: 'telegram', errorCategory: 'internal', retryable: false });
      return;
    }

    let turnId: string;
    let replyText: string;
    let keyboard: ReturnType<typeof renderInlineKeyboard> | undefined;

    if (guard.status === 'replay') {
      // A prior attempt on this job already completed the Assistant call and
      // recorded the rendered reply — reuse it verbatim, never call the
      // Assistant again for this job (crash-window C). No keyboard is
      // rebuilt on replay: buttons are rendered once, at first success, same
      // as the callback path.
      turnId = guard.turnId;
      replyText = guard.renderedText;
    } else {
      const elapsed = startTimer();
      if (deps.telegramClient) stopTyping = showTyping(deps.telegramClient, job.externalChatId, correlationId);
      logEvent('info', { event: 'channel.assistant.started', requestId: correlationId, provider: 'telegram' });
      const result = await deps.assistantProviderRuntime.sendMessage(activeConnection.userId, correlationId, {
        message: job.text,
        ...(activeConnection.conversationId ? { conversationId: activeConnection.conversationId } : {}),
      });
      logEvent('info', {
        event: 'channel.assistant.completed',
        requestId: correlationId,
        provider: 'telegram',
        durationMs: elapsed(),
        outcome: result.response.status,
      });

      const responseConversationId = (result.response as { conversationId?: string }).conversationId;
      if (responseConversationId && responseConversationId !== activeConnection.conversationId) {
        await deps.connections.setCurrentConversation(activeConnection.id, responseConversationId);
      }

      turnId = (result.response as { turnId: string }).turnId;
      // Only a clarification (with supported options) or a freshly created
      // draft gets rendered as an inline keyboard — everything else
      // (unsupported/rejected/plain analytics success) falls back to the
      // existing bounded text rendering, unchanged from Phase 25.
      const responseStatus = (result.response as { status?: string }).status;
      if (responseStatus === 'clarification_required' || responseStatus === 'success') {
        const rendered = await renderApplicationResult(
          deps.db,
          activeConnection.id,
          responseConversationId ?? activeConnection.conversationId ?? '',
          result,
        );
        if (rendered.keyboard) {
          replyText = rendered.replyText;
          keyboard = renderInlineKeyboard(rendered.keyboard);
        } else {
          replyText = renderAssistantReply(result.response);
        }
      } else {
        replyText = renderAssistantReply(result.response);
      }
      await completeAssistantOperation(deps.db, operationId, turnId, replyText);
    }

    stopTyping?.();
    await Promise.all([
      stampTelegramChannel(deps.db, turnId, correlationId),
      ensureOutboundDelivery(deps, job, replyText, keyboard),
    ]);
    await markSucceeded(deps.db, job.id, turnId);
    logEvent('info', { event: 'channel.inbound.completed', requestId: correlationId, provider: 'telegram', attempt: job.attempt });
  } catch (error) {
    const category = categorizeError(error);
    logEvent('warn', { event: 'channel.assistant.failed', requestId: correlationId, provider: 'telegram', errorCategory: category });
    const outcome = await markFailed(deps.db, job, category, deps.config.maxAttemptsInbound, backoff);
    logEvent(outcome === 'retry' ? 'info' : 'warn', {
      event: outcome === 'retry' ? 'channel.inbound.retry_scheduled' : 'channel.inbound.failed',
      requestId: correlationId,
      provider: 'telegram',
      attempt: job.attempt,
      errorCategory: category,
      retryable: outcome === 'retry',
    });
  } finally {
    stopTyping?.();
  }
}

export function createInboundWorker(deps: InboundWorkerDeps) {
  async function pollOnce(): Promise<number> {
    const jobs = await claimInboundJobs(deps.db, { batchSize: deps.config.batchSize, leaseMs: deps.config.leaseMs, owner: deps.owner });
    for (const job of jobs) {
      if (job.attempt > 1) {
        logEvent('info', { event: 'channel.inbound.claimed', requestId: job.id, provider: 'telegram', attempt: job.attempt, leaseRecovered: true });
      }
      await processJob(deps, job, job.id);
    }
    if (jobs.length > 0) {
      await cleanupChannelRecords(deps.db, deps.config.retentionDays).catch(() => undefined);
    }
    return jobs.length;
  }

  return { pollOnce };
}
