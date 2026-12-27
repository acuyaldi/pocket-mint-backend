"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CONFIRM_TRANSACTION_OPTIONS = void 0;
exports.createAssistantFinancialDraftService = createAssistantFinancialDraftService;
const client_1 = require("../generated/prisma/client");
const config_1 = require("../config");
const reportingTime_1 = require("../domain/reportingTime");
const transaction_errors_1 = require("../services/transaction.errors");
const transaction_service_1 = require("../services/transaction.service");
const prismaErrors_1 = require("../utils/prismaErrors");
const conversation_service_1 = require("./conversation.service");
const logger_1 = require("../utils/logger");
const financial_1 = require("../utils/financial");
const errors_1 = require("./errors");
const effective_status_1 = require("./effective-status");
const financial_draft_1 = require("./financial-draft");
const renderer_1 = require("./renderer");
const telegram_draft_editor_1 = require("./telegram-draft-editor");
const CONFIRM_INTENT = 'transaction.create.confirm';
const CANCEL_INTENT = 'transaction.create.cancel';
/**
 * Interactive-transaction budget for confirm() only — the Prisma default
 * (timeout 5000) is too tight for ~16 round-trips to a far pooler (Jakarta →
 * ap-southeast-2 ≈ 250–350 ms each). Every other transaction keeps the default.
 */
exports.CONFIRM_TRANSACTION_OPTIONS = { maxWait: 5000, timeout: 15000 };
function preview(input, categoryName) {
    return {
        type: input.type,
        amount: input.amount,
        ...(input.walletDisplayLabel === undefined
            ? { walletId: input.walletId }
            : { wallet: input.walletDisplayLabel }),
        // TRANSFER never carries a category — only INCOME/EXPENSE do.
        ...(input.type === 'TRANSFER' ? {} : { categoryId: input.categoryId, category: categoryName }),
        ...(input.type === 'TRANSFER'
            ? (input.toWalletDisplayLabel === undefined
                ? { toWalletId: input.toWalletId }
                : { toWallet: input.toWalletDisplayLabel })
            : {}),
        ...(input.merchantDisplayLabel === undefined
            ? {}
            : { merchant: input.merchantDisplayLabel }),
        date: input.date,
        // Raw ISO (YYYY-MM-DD) business date, additive alongside `date` — only the
        // authenticated draft owner ever sees this preview, so it is safe to expose
        // for faithful edit-mode prefill without a second lookup.
        transactionDate: input.date,
        ...(input.description === undefined ? {} : { description: input.description }),
    };
}
function assertIncomeWallet(transactionType, walletType) {
    if (transactionType === 'INCOME' && (0, financial_1.classifyWalletForNetWorth)(walletType) !== 'ASSET') {
        throw errors_1.AssistantError.invalidInput('transaction.create', 'Pemasukan hanya bisa masuk ke dompet kas, bank, atau e-wallet.');
    }
}
function assertDraftConversationActive(status) {
    if (!status)
        throw errors_1.AssistantError.draftNotFound();
    if (status !== 'ACTIVE')
        throw errors_1.AssistantError.conversationArchived();
}
/**
 * Runs after the draft advisory lock, in a fresh statement snapshot. Read the
 * key even if the draft is missing, so an existing key conflict still wins.
 * Only an actionable draft with a matching or unused key needs to lock its
 * conversation. Keep the same conversation lock as lockConversation(), ahead
 * of all Assistant row writes and until the transaction completes.
 */
async function readConfirmationDraft(tx, userId, draftId, key) {
    const [row] = await tx.$queryRaw(client_1.Prisma.sql `
    SELECT d.id,
      d.status::text AS "status",
      d.conversation_id AS "conversationId",
      d.transaction_id AS "transactionId",
      d.transaction_type::text AS "transactionType",
      d.amount,
      d.wallet_id AS "walletId",
      d.to_wallet_id AS "toWalletId",
      d.category_id AS "categoryId",
      d.transaction_date AS "transactionDate",
      d.description,
      d.expires_at AS "expiresAt",
      d.revision,
      d.channel_edit_field::text AS "channelEditField",
      (k.id IS NOT NULL) AS "hasKey",
      k.draft_id AS "keyDraftId",
      c.status::text AS "conversationStatus"
    FROM (VALUES (1)) AS request(seed)
    LEFT JOIN assistant_financial_drafts d ON d.id = ${draftId} AND d.user_id = ${userId}
    LEFT JOIN assistant_idempotency_records k ON k.user_id = ${userId} AND k.key = ${key}
    LEFT JOIN LATERAL (
      SELECT status FROM assistant_conversations
      WHERE id = d.conversation_id AND d.status = 'PENDING_CONFIRMATION'
        AND (k.id IS NULL OR k.draft_id = d.id)
      FOR NO KEY UPDATE
    ) c ON TRUE
  `);
    if (row.hasKey && row.keyDraftId !== draftId)
        throw errors_1.AssistantError.idempotencyConflict();
    if (row.id === null)
        throw errors_1.AssistantError.draftNotFound();
    return row;
}
function createAssistantFinancialDraftService(db, transactions, deps, clock = () => new Date(), captureEvents) {
    const emit = captureEvents ?? (async () => undefined);
    const telegramEditor = (0, telegram_draft_editor_1.createTelegramDraftEditor)(db, clock, emit);
    async function prepare(input) {
        const client = input.transaction ?? db;
        const isTransfer = input.type === 'TRANSFER';
        const walletQuery = client.wallet.findFirst({ where: { id: input.walletId, userId: input.userId }, select: { id: true, type: true } });
        const categoryQuery = !isTransfer && input.categoryId ? client.category.findFirst({
            where: { id: input.categoryId, userId: input.userId, type: input.type },
            select: { id: true, name: true },
        }) : null;
        // Keep queries sequential when the caller supplies a single transaction connection.
        const [wallet, category] = input.transaction
            ? [await walletQuery, await categoryQuery]
            : await Promise.all([walletQuery, categoryQuery]);
        if (!wallet)
            throw errors_1.AssistantError.draftNotFound();
        assertIncomeWallet(input.type, wallet.type);
        let toWallet = null;
        if (isTransfer) {
            if (input.categoryId)
                throw errors_1.AssistantError.invalidInput('transaction.create', 'TRANSFER does not accept a category');
            if (!input.toWalletId)
                throw errors_1.AssistantError.draftNotFound();
            if (input.toWalletId === input.walletId)
                throw errors_1.AssistantError.invalidInput('transaction.create', 'Wallet asal dan tujuan tidak boleh sama');
            if (!transaction_service_1.TRANSFER_SOURCE_TYPES.includes(wallet.type)) {
                throw errors_1.AssistantError.invalidInput('transaction.create', 'Sumber transfer harus Kas, Bank, atau E-Wallet');
            }
            toWallet = await client.wallet.findFirst({ where: { id: input.toWalletId, userId: input.userId }, select: { id: true } });
            if (!toWallet)
                throw errors_1.AssistantError.draftNotFound();
        }
        else if (!category) {
            throw errors_1.AssistantError.draftNotFound();
        }
        const now = input.now ?? new Date();
        // P2003: the conversation (or its turn/execution) was deleted after the
        // turn began (Phase 38.2) — a typed 404, not a draft-preparation 500.
        const row = await (0, prismaErrors_1.withPrismaErrorTranslation)(() => client.assistantFinancialDraft.create({ data: {
                userId: input.userId, conversationId: input.conversationId, originatingTurnId: input.turnId,
                originatingExecutionId: input.executionId, operation: 'transaction.create', transactionType: input.type,
                amount: new client_1.Prisma.Decimal(input.amount), walletId: input.walletId,
                toWalletId: isTransfer ? input.toWalletId : null,
                categoryId: isTransfer ? null : input.categoryId,
                transactionDate: (0, reportingTime_1.parseBusinessDate)(input.date, config_1.reportingConfig.timezone), description: input.description ?? null,
                expiresAt: new Date(now.getTime() + financial_draft_1.ASSISTANT_FINANCIAL_DRAFT_TTL_MS),
            } }), { P2003: () => errors_1.AssistantError.conversationNotFound() });
        return {
            draftId: row.id,
            status: row.status,
            expiresAt: row.expiresAt,
            preview: preview(input, category?.name),
            confirmationRequired: true,
            renderedText: (0, financial_draft_1.renderTransactionDraftPreview)(input, input.walletDisplayLabel, category?.name, input.merchantDisplayLabel, input.toWalletDisplayLabel),
        };
    }
    async function confirm(userId, draftId, keyValue, correlationId, overrides, expectedRevision) {
        const key = (0, financial_draft_1.validateIdempotencyKey)(keyValue);
        // Resolve deps lazily — supports deferred wiring to break the circular dependency with application service.
        const resolvedDeps = typeof deps === 'function' ? deps() : deps;
        // Filled inside the transaction, emitted only after it commits (Phase 35.1).
        let editedFields = [];
        try {
            const result = await db.$transaction(async (tx) => {
                await tx.$queryRaw(client_1.Prisma.sql `SELECT pg_advisory_xact_lock(hashtextextended(${draftId}, 0))::text AS "lock"`);
                const draft = await readConfirmationDraft(tx, userId, draftId, key);
                if (expectedRevision !== undefined && draft.revision !== expectedRevision)
                    throw errors_1.AssistantError.draftConflict('STALE_REVISION');
                if (draft.status === 'PENDING_CONFIRMATION' && draft.channelEditField)
                    throw errors_1.AssistantError.draftConflict('EDIT_IN_PROGRESS');
                if (draft.status === 'COMMITTED' && draft.transactionId) {
                    return { ...committedResult(draft), idempotencyOutcome: 'replay' };
                }
                const now = clock();
                // A terminal draft keeps answering with its own status (below); only a
                // still-actionable one is held back by an archived conversation.
                if (draft.status === 'PENDING_CONFIRMATION')
                    assertDraftConversationActive(draft.conversationStatus);
                if ((0, effective_status_1.effectiveDraftStatus)(draft, now) !== draft.status) {
                    // Lazy EXPIRED transition (Phase 37.3). Race-safe against a
                    // concurrent confirm/cancel on the SAME draft: both acquired the
                    // advisory lock above, serializing them — only the first to reach
                    // here performs this write, the second re-reads a status that is
                    // already non-PENDING_CONFIRMATION and falls into the generic
                    // conflict guard below. Race-safe against a concurrent
                    // deleteOwnedConversation (which cascade-deletes this draft): that
                    // is a DIFFERENT transaction the advisory lock does not cover, so
                    // this write can lose a real TOCTOU and throw Prisma P2025 —
                    // translated into the same typed 404 `owned()`-style lookups use,
                    // never an unhandled 500 (same helper as Phase 37.2).
                    await (0, prismaErrors_1.withPrismaErrorTranslation)(() => tx.assistantFinancialDraft.update({ where: { id: draftId }, data: { status: 'EXPIRED' } }), { P2025: () => errors_1.AssistantError.draftNotFound() });
                    return { error: errors_1.AssistantError.draftConflict('EXPIRED') };
                }
                // Everything else (COMMITTED, CANCELLED, EXPIRED, FAILED) is terminal
                // from confirm()'s point of view: no status reachable here ever
                // transitions back to PENDING_CONFIRMATION, so this single allowlist
                // check ("must still be PENDING_CONFIRMATION") is the one place an
                // illegal confirm-from-a-terminal-state is rejected. FAILED
                // specifically is never auto-replayed — there is no code path
                // anywhere that re-attempts the underlying transaction for a FAILED
                // draft; `draftConflict('FAILED')` here is the terminal, explicit
                // answer, and the caller's only legal recovery is starting a new
                // draft from a fresh message (see docs/assistant-stuck-states.md).
                if (draft.status !== 'PENDING_CONFIRMATION')
                    throw errors_1.AssistantError.draftConflict(draft.status);
                // ---- Merge overrides with immutable draft values (override wins, draft is fallback) ----
                // Type itself is never overridable — DraftConfirmOverride has no `type`
                // field, so a confirmed transaction's type always equals the draft's.
                const effectiveType = draft.transactionType;
                const isTransfer = effectiveType === 'TRANSFER';
                const effectiveAmount = overrides?.amount !== undefined ? new client_1.Prisma.Decimal(overrides.amount) : draft.amount;
                const effectiveWalletId = overrides?.walletId ?? draft.walletId;
                const effectiveToWalletId = overrides?.toWalletId ?? draft.toWalletId ?? undefined;
                const effectiveDate = overrides?.date ?? (0, reportingTime_1.formatReportingDate)(draft.transactionDate, config_1.reportingConfig.timezone);
                const descriptionChanged = overrides?.description !== undefined && overrides.description !== (draft.description ?? undefined);
                const effectiveDescription = overrides?.description !== undefined ? overrides.description : (draft.description ?? undefined);
                if (overrides?.toWalletId !== undefined && !isTransfer) {
                    throw errors_1.AssistantError.invalidInput('transaction.create.confirm', 'toWalletId override is only valid for a TRANSFER draft');
                }
                if (overrides?.categoryId !== undefined && isTransfer) {
                    throw errors_1.AssistantError.invalidInput('transaction.create.confirm', 'categoryId override is not valid for a TRANSFER draft');
                }
                // ---- Re-run deterministic validation only for caller-supplied overrides ----
                // The draft's own walletId/categoryId were already validated at prepare()
                // time; re-checking them here would intercept a since-changed domain state
                // (e.g. a deleted or retyped category) with a generic 404 and skip the
                // FAILED-lifecycle recording that transactions.createTransaction() below
                // already produces for that case. Only an explicit override — untrusted
                // input like prepare()'s — needs this ownership/type gate up front.
                // 1. Validate source wallet ownership (and, for TRANSFER, source type) only when overridden
                if (overrides?.walletId !== undefined) {
                    const wallet = await tx.wallet.findFirst({ where: { id: effectiveWalletId, userId }, select: { id: true, type: true } });
                    if (!wallet)
                        throw errors_1.AssistantError.draftNotFound();
                    assertIncomeWallet(effectiveType, wallet.type);
                    if (isTransfer && !transaction_service_1.TRANSFER_SOURCE_TYPES.includes(wallet.type)) {
                        throw errors_1.AssistantError.invalidInput('transaction.create.confirm', 'Sumber transfer harus Kas, Bank, atau E-Wallet');
                    }
                }
                // 1b. Validate destination wallet ownership only when overridden
                if (isTransfer && overrides?.toWalletId !== undefined) {
                    const toWallet = await tx.wallet.findFirst({ where: { id: effectiveToWalletId, userId }, select: { id: true } });
                    if (!toWallet)
                        throw errors_1.AssistantError.draftNotFound();
                }
                // 1c. Same-wallet rejection — re-checked whenever either side changed via override
                if (isTransfer && (overrides?.walletId !== undefined || overrides?.toWalletId !== undefined) && effectiveWalletId === effectiveToWalletId) {
                    throw errors_1.AssistantError.invalidInput('transaction.create.confirm', 'Wallet asal dan tujuan tidak boleh sama');
                }
                // 2. Determine effective category (rule priority: explicit user choice > backend inference > draft proposal). TRANSFER never has one.
                let effectiveCategoryId;
                if (isTransfer) {
                    effectiveCategoryId = undefined;
                }
                else if (overrides?.categoryId !== undefined) {
                    const category = await tx.category.findFirst({
                        where: { id: overrides.categoryId, userId, type: effectiveType },
                        select: { id: true },
                    });
                    if (!category)
                        throw errors_1.AssistantError.draftNotFound();
                    effectiveCategoryId = overrides.categoryId;
                }
                else if (descriptionChanged && resolvedDeps?.inferCategoryId) {
                    const inferred = await resolvedDeps.inferCategoryId(userId, effectiveType, effectiveDescription, tx);
                    effectiveCategoryId = inferred ?? draft.categoryId ?? undefined;
                }
                else {
                    effectiveCategoryId = draft.categoryId ?? undefined;
                }
                // 3. Parse and validate date
                const parsedDate = (0, reportingTime_1.parseBusinessDate)(effectiveDate, config_1.reportingConfig.timezone);
                // Capture-event bookkeeping only (Phase 35.1): which overrides actually
                // changed a draft value. Read-only — never feeds the transaction below.
                editedFields = [
                    ...(overrides?.amount !== undefined && !effectiveAmount.equals(draft.amount) ? ['AMOUNT'] : []),
                    ...(overrides?.walletId !== undefined && effectiveWalletId !== draft.walletId ? [isTransfer ? 'SOURCE_WALLET' : 'WALLET'] : []),
                    ...(overrides?.toWalletId !== undefined && effectiveToWalletId !== draft.toWalletId ? ['DESTINATION_WALLET'] : []),
                    ...(overrides?.categoryId !== undefined && effectiveCategoryId !== draft.categoryId ? ['CATEGORY'] : []),
                    ...(descriptionChanged ? ['DESCRIPTION'] : []),
                    ...(overrides?.date !== undefined && overrides.date !== (0, reportingTime_1.formatReportingDate)(draft.transactionDate, config_1.reportingConfig.timezone) ? ['DATE'] : []),
                ];
                // ---- Build canonical transaction input ----
                // Turn and execution rows are written once, already in their final
                // SUCCEEDED state: a RUNNING → SUCCEEDED update pair inside this same
                // transaction was never visible outside it (any failure rolls the
                // rows back), so it only cost two extra round-trips.
                const turn = await tx.assistantTurn.create({ data: { conversationId: draft.conversationId, correlationId, intent: CONFIRM_INTENT, locale: 'id-ID', status: 'SUCCEEDED', finishedAt: now } });
                const executionStartedAt = new Date();
                const created = await transactions.createTransaction({
                    userId,
                    type: effectiveType,
                    amount: effectiveAmount,
                    walletId: effectiveWalletId,
                    ...(isTransfer ? { toWalletId: effectiveToWalletId } : { categoryId: effectiveCategoryId }),
                    date: parsedDate.toISOString(),
                    description: effectiveDescription,
                }, { transaction: tx, relations: false, includeWalletNames: true });
                const claimed = await tx.assistantFinancialDraft.updateMany({ where: { id: draft.id, userId, status: 'PENDING_CONFIRMATION', transactionId: null }, data: { status: 'COMMITTED', committedAt: now, transactionId: created.id } });
                if (claimed.count !== 1)
                    throw errors_1.AssistantError.draftConflict('TERMINAL');
                // One write instead of create-then-update. A same-key race on another
                // draft still loses here with P2002 and rolls back (handled below).
                if (draft.hasKey)
                    await tx.assistantIdempotencyRecord.update({ where: { userId_key: { userId, key } }, data: { transactionId: created.id } });
                else
                    await tx.assistantIdempotencyRecord.create({ data: { userId, draftId, operation: CONFIRM_INTENT, key, transactionId: created.id } });
                const receiptWallet = created.toWalletName ? `${created.walletName} ke ${created.toWalletName}` : created.walletName;
                const renderedText = (0, renderer_1.renderCommittedTransaction)(created.amount.toNumber(), receiptWallet, created.description);
                await tx.assistantMessage.create({ data: {
                        conversationId: draft.conversationId,
                        turnId: turn.id,
                        role: 'ASSISTANT',
                        source: 'CANONICAL_FALLBACK',
                        content: renderedText,
                    } });
                await tx.assistantToolExecution.create({ data: { conversationId: draft.conversationId, turnId: turn.id, toolId: CONFIRM_INTENT, capability: 'transaction.create', riskLevel: 'HIGH', policyDecision: 'EXPLICITLY_CONFIRMED', status: 'SUCCEEDED', correlationId, startedAt: executionStartedAt, completedAt: now, idempotencyKey: key, redactedInput: { draftId: draft.id }, outputSummary: { draftId: draft.id, transactionId: created.id, status: 'COMMITTED' } } });
                // Phase 37.4 — a concurrent deleteOwnedConversation can cascade-delete
                // the conversation between the draft-claim above and this touch. The
                // draft is already COMMITTED and the transaction already created in
                // THIS SAME transaction — losing a real financial commit over this
                // last bookkeeping write would be far worse than skipping it, so
                // no-op + log instead of throwing (same decision as the turn-finalize
                // family in conversation.service.ts).
                await (0, prismaErrors_1.withPrismaErrorSwallowed)(() => tx.assistantConversation.update({ where: { id: draft.conversationId }, data: { lastActivityAt: now } }), { P2025: () => (0, logger_1.logEvent)('warn', { event: 'assistant.conversation_race_skip', stage: 'financialDraft.confirm.commit', conversationId: draft.conversationId, draftId: draft.id }) });
                return { draftId: draft.id, status: 'COMMITTED', transactionId: created.id, conversationId: draft.conversationId, turnId: turn.id, renderedText, idempotencyOutcome: 'new' };
            }, exports.CONFIRM_TRANSACTION_OPTIONS);
            if ('error' in result) {
                // Only reachable after the lazy EXPIRED transition committed above.
                await emit({ type: 'DRAFT_EXPIRED', entityId: draftId });
                throw result.error;
            }
            if (result.idempotencyOutcome === 'new') {
                if (editedFields.length > 0)
                    await emit({ type: 'DRAFT_EDITED', entityId: draftId, fields: editedFields });
                await emit({ type: 'DRAFT_CONFIRMED', entityId: draftId });
            }
            return result;
        }
        catch (error) {
            if (error instanceof errors_1.AssistantError)
                throw error;
            // Rolled back, draft still PENDING_CONFIRMATION: never FAILED. Retrying
            // with the same Idempotency-Key is safe either way — it commits once or
            // replays the committed result.
            if ((0, prismaErrors_1.isTransactionTimeout)(error, 'financialDraft.confirm'))
                throw errors_1.AssistantError.transactionTimeout();
            if (error.code === 'P2002') {
                const existingKey = await db.assistantIdempotencyRecord.findUnique({ where: { userId_key: { userId, key } }, select: { draftId: true } });
                if (existingKey && existingKey.draftId !== draftId)
                    throw errors_1.AssistantError.idempotencyConflict();
            }
            if (error instanceof transaction_errors_1.TransactionConcurrencyError) {
                // Phase 37.4 — a transient concurrency race inside createTransaction
                // (the wallet/category vanished between this confirm's own ownership
                // checks and the write), NOT a genuine business failure. The whole
                // confirm $transaction already rolled back, so the draft is
                // untouched — still PENDING_CONFIRMATION. Deliberately rethrown
                // as-is, before the TransactionError branch below, so it is never
                // swept into FAILED: the user can edit the draft (Phase 34) to point
                // at a different wallet/category and retry confirm.
                throw error;
            }
            if (error instanceof transaction_errors_1.TransactionError) {
                // FAILED is a terminal, one-way transition (Phase 37.3): nothing in
                // this codebase ever moves a draft OUT of FAILED, and nothing ever
                // auto-replays the underlying transaction attempt for it — see the
                // comment on the PENDING_CONFIRMATION guard above. Guarded on the
                // draft still being PENDING_CONFIRMATION (a no-op if it already
                // raced to some other terminal state), and the write itself is
                // translated against the same conversation-delete TOCTOU as the
                // EXPIRED transition above, for the same reason.
                const failed = await db.$transaction(async (tx) => {
                    const draft = await tx.assistantFinancialDraft.findFirst({ where: { id: draftId, userId, status: 'PENDING_CONFIRMATION' } });
                    if (!draft)
                        return false;
                    const now = new Date();
                    const turn = await tx.assistantTurn.create({ data: { conversationId: draft.conversationId, correlationId, intent: CONFIRM_INTENT, locale: 'id-ID', status: 'FAILED', safeErrorCode: error.code, finishedAt: now } });
                    await tx.assistantMessage.create({ data: { conversationId: draft.conversationId, turnId: turn.id, role: 'USER', source: 'CANONICAL_FALLBACK', content: `Konfirmasi draft transaksi ${draft.id}.` } });
                    await tx.assistantToolExecution.create({ data: { conversationId: draft.conversationId, turnId: turn.id, toolId: CONFIRM_INTENT, capability: 'transaction.create', riskLevel: 'HIGH', policyDecision: 'EXPLICITLY_CONFIRMED', status: 'FAILED', correlationId, completedAt: now, safeErrorCode: error.code, idempotencyKey: key, redactedInput: { draftId }, outputSummary: { draftId, status: 'FAILED' } } });
                    await (0, prismaErrors_1.withPrismaErrorTranslation)(() => tx.assistantFinancialDraft.update({ where: { id: draft.id }, data: { status: 'FAILED', failedAt: now } }), { P2025: () => errors_1.AssistantError.draftNotFound() });
                    await (0, prismaErrors_1.withPrismaErrorSwallowed)(() => tx.assistantConversation.update({ where: { id: draft.conversationId }, data: { lastActivityAt: now } }), { P2025: () => (0, logger_1.logEvent)('warn', { event: 'assistant.conversation_race_skip', stage: 'financialDraft.confirm.failed', conversationId: draft.conversationId, draftId: draft.id }) });
                    return true;
                }, exports.CONFIRM_TRANSACTION_OPTIONS).catch((recordError) => {
                    // FAILED was not recorded, so the draft is still PENDING — same retryable answer.
                    throw (0, prismaErrors_1.isTransactionTimeout)(recordError, 'financialDraft.confirm.failed') ? errors_1.AssistantError.transactionTimeout() : recordError;
                });
                if (failed)
                    await emit({ type: 'DRAFT_FAILED', entityId: draftId });
                throw error;
            }
            throw error;
        }
    }
    async function cancel(userId, draftId, correlationId, expectedRevision) {
        const result = await cancelInTransaction(userId, draftId, correlationId, expectedRevision);
        // A fresh cancel carries turnId; a repeated cancel-of-cancelled does not.
        if (result.status === 'EXPIRED')
            await emit({ type: 'DRAFT_EXPIRED', entityId: draftId });
        else if ('turnId' in result)
            await emit({ type: 'DRAFT_CANCELLED', entityId: draftId });
        return result;
    }
    async function cancelInTransaction(userId, draftId, correlationId, expectedRevision) {
        return db.$transaction(async (tx) => {
            await tx.$queryRaw(client_1.Prisma.sql `SELECT pg_advisory_xact_lock(hashtextextended(${draftId}, 0))::text AS "lock"`);
            let draft = await tx.assistantFinancialDraft.findFirst({ where: { id: draftId, userId } });
            if (!draft)
                throw errors_1.AssistantError.draftNotFound();
            if (expectedRevision !== undefined && draft.revision !== expectedRevision)
                throw errors_1.AssistantError.draftConflict('STALE_REVISION');
            if (draft.status === 'CANCELLED')
                return cancelledResult(draft);
            const now = clock();
            if (draft.status === 'PENDING_CONFIRMATION')
                assertDraftConversationActive(await (0, conversation_service_1.lockConversation)(tx, draft.conversationId));
            if ((0, effective_status_1.effectiveDraftStatus)(draft, now) !== draft.status) {
                // Same lazy EXPIRED transition and race-safety rationale as confirm()
                // (Phase 37.3) — serialized against a concurrent confirm()/cancel()
                // on this draft by the shared advisory lock above; translated
                // against a concurrent deleteOwnedConversation's cascade delete,
                // which the lock does not cover.
                draft = await (0, prismaErrors_1.withPrismaErrorTranslation)(
                // `draftId` (the function parameter) is the same row — `draft.id`
                // would re-narrow to possibly-null inside this closure.
                () => tx.assistantFinancialDraft.update({ where: { id: draftId }, data: { status: 'EXPIRED' } }), { P2025: () => errors_1.AssistantError.draftNotFound() });
                return { draftId: draft.id, status: 'EXPIRED', conversationId: draft.conversationId };
            }
            // See confirm()'s identical guard for why this single allowlist check
            // is also where cancel() rejects every terminal state, FAILED included.
            if (draft.status !== 'PENDING_CONFIRMATION')
                throw errors_1.AssistantError.draftConflict(draft.status);
            const turn = await tx.assistantTurn.create({ data: { conversationId: draft.conversationId, correlationId, intent: CANCEL_INTENT, locale: 'id-ID', status: 'SUCCEEDED', finishedAt: now } });
            await tx.assistantMessage.create({ data: { conversationId: draft.conversationId, turnId: turn.id, role: 'USER', source: 'CANONICAL_FALLBACK', content: `Batalkan draft transaksi ${draft.id}.` } });
            await tx.assistantToolExecution.create({ data: { conversationId: draft.conversationId, turnId: turn.id, toolId: CANCEL_INTENT, capability: 'transaction.create', riskLevel: 'HIGH', policyDecision: 'CANCEL', status: 'SUCCEEDED', correlationId, completedAt: now, redactedInput: { draftId: draft.id }, outputSummary: { draftId: draft.id, status: 'CANCELLED' } } });
            draft = await tx.assistantFinancialDraft.update({ where: { id: draft.id }, data: { status: 'CANCELLED', cancelledAt: now } });
            // Same no-op-and-log decision as confirm()'s conversation touch above.
            await (0, prismaErrors_1.withPrismaErrorSwallowed)(() => tx.assistantConversation.update({ where: { id: draft.conversationId }, data: { lastActivityAt: now } }), { P2025: () => (0, logger_1.logEvent)('warn', { event: 'assistant.conversation_race_skip', stage: 'financialDraft.cancel', conversationId: draft.conversationId, draftId: draft.id }) });
            return cancelledResult(draft, turn.id);
        });
    }
    return { prepare, confirm, cancel, telegramEditor };
}
function committedResult(draft) {
    return { draftId: draft.id, status: 'COMMITTED', transactionId: draft.transactionId, conversationId: draft.conversationId };
}
function cancelledResult(draft, turnId) {
    return { draftId: draft.id, status: 'CANCELLED', conversationId: draft.conversationId, ...(turnId ? { turnId } : {}) };
}
//# sourceMappingURL=financial-draft.service.js.map