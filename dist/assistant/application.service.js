"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createAssistantApplicationService = createAssistantApplicationService;
const errors_1 = require("./errors");
const executor_1 = require("./executor");
const intent_1 = require("./intent");
const renderer_1 = require("./renderer");
const persistence_1 = require("./persistence");
const policy_1 = require("./policy");
const logger_1 = require("../utils/logger");
const prismaErrors_1 = require("../utils/prismaErrors");
const conversation_service_1 = require("./conversation.service");
const entity_resolution_1 = require("./entity-resolution");
const clarification_service_1 = require("./clarification.service");
const capture_events_1 = require("./capture-events");
const config_1 = require("../config");
const reportingTime_1 = require("../domain/reportingTime");
/**
 * Catch-all category seeded for every user in both directions by
 * `DEFAULT_CATEGORIES` (`services/category.service.ts`). Used as the last
 * deterministic step before giving up on a category, so a missing category
 * never becomes a conversation turn.
 */
const FALLBACK_CATEGORY_NAME = 'Lainnya';
function createAssistantApplicationService(deps) {
    async function prepareProviderExecution(input) {
        if (!deps.contexts)
            throw new Error('Assistant context service is not configured');
        return deps.contexts.buildExecutionContext(input);
    }
    // ---- Canonical trusted context -------------------------------------------
    function buildCanonicalContext(input, wallet, merchant, category, toWallet, pendingWalletRole) {
        const categoryId = 'categoryId' in input ? input.categoryId : undefined;
        const refInput = input;
        return {
            version: 1,
            operation: 'transaction.create',
            type: input.type,
            amount: input.amount,
            ...(input.date ? { date: input.date } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(wallet ? { wallet } : {}),
            ...(toWallet ? { toWallet } : {}),
            ...(merchant ? { merchant } : {}),
            ...(category ? { category } : categoryId ? { category: { internalId: categoryId, displayLabel: '', categoryType: input.type } } : {}),
            ...(pendingWalletRole ? { pendingWalletRole } : {}),
            ...(refInput.merchantReference ? { merchantReference: refInput.merchantReference } : {}),
            ...(refInput.categoryReference ? { categoryReference: refInput.categoryReference } : {}),
            ...(refInput.toWalletReference ? { toWalletReference: refInput.toWalletReference } : {}),
            resumeAt: new Date().toISOString(),
        };
    }
    async function resolveEntity(userId, entityType, referenceText, transactionType, transaction) {
        if (!deps.entityResolution) {
            // Gracefully skip resolution when not wired (e.g. direct-ID only paths)
            return { kind: 'not_found', entityType, normalizedReference: referenceText };
        }
        const constraints = entityType === 'wallet'
            ? (transactionType === 'INCOME' ? entity_resolution_1.WALLET_INCOME_CONSTRAINTS : entity_resolution_1.WALLET_TRANSACTION_CREATE_CONSTRAINTS)
            : entityType === 'merchant'
                ? entity_resolution_1.MERCHANT_TRANSACTION_CREATE_CONSTRAINTS
                : (0, entity_resolution_1.categoryConstraintsForType)(transactionType ?? 'EXPENSE');
        return deps.entityResolution.resolve({
            authenticatedUserId: userId,
            reference: {
                entityType,
                referenceText,
                source: 'provider_extracted',
            },
            trustedConstraints: constraints,
            ...(transaction ? { transaction } : {}),
        });
    }
    // Start an independent read now, but surface its failure only if the
    // earlier wallet/merchant result does not already end this turn.
    function startEntityLookup(lookup) {
        const result = lookup.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
        return async () => {
            const settled = await result;
            if (!settled.ok)
                throw settled.error;
            return settled.value;
        };
    }
    // ---- Clarification creation helper ---------------------------------------
    async function createEntityClarification(params) {
        if (!deps.clarification)
            throw new Error('Clarification service is not configured');
        const prompt = renderEntityClarificationPrompt(params.entityType, params.resolution, (0, clarification_service_1.transferWalletClarification)(params.trustedContext));
        return deps.clarification.create({
            userId: params.userId,
            conversationId: params.conversationId,
            turnId: params.turnId,
            executionId: params.executionId,
            entityType: params.entityType,
            trustedContext: params.trustedContext,
            prompt,
            parentClarificationId: params.parentClarificationId,
            options: params.resolution.options.map((opt) => ({
                displayLabel: opt.displayLabel,
                discriminator: opt.discriminator,
                candidateId: opt.selection.internalId,
            })),
        }, ...(params.transaction ? [{ transaction: params.transaction }] : []));
    }
    function clarificationResponse(turn, executionId, correlationId, startedAt, projection, entityType, captureField = entityType === 'wallet' ? 'WALLET' : entityType === 'merchant' ? 'MERCHANT' : 'CATEGORY') {
        return {
            captureField,
            httpStatus: 200,
            response: {
                status: 'clarification_required',
                message: projection.prompt,
                data: { kind: 'entity_selection', entityType, clarification: projection },
                correlationId, ...turn,
            },
        };
    }
    // ---- Deterministic category inference -------------------------------------
    // Category is never a blocking question: a high/medium-confidence keyword or
    // merchant-mapping suggestion wins, otherwise the user's catch-all category.
    // Both are backend-owned, owner-scoped reads — the user corrects the result on
    // the draft instead of answering a prompt before seeing one.
    async function inferCategoryId(userId, type, hint, transaction) {
        const trimmedHint = hint?.trim();
        if (deps.categorization && trimmedHint) {
            const [best] = await deps.categorization.getSuggestions(userId, trimmedHint, type, transaction ? { transaction } : {});
            if (best && best.confidence !== 'LOW')
                return best.categoryId;
        }
        const fallback = await resolveEntity(userId, 'category', FALLBACK_CATEGORY_NAME, type, transaction);
        return fallback.kind === 'resolved' ? fallback.entity.internalId : undefined;
    }
    // ---- Main execute ---------------------------------------------------------
    /**
     * Request-level idempotency for Web (Phase 27) — Telegram is already covered by
     * assistantOperationGuard at the channel layer. `idempotencyKey` is optional and
     * omitted by internal callers (e.g. provider-runtime's nested call after its own
     * message-level key already governs the whole turn) — omitting it reproduces the
     * pre-Phase-27 behavior exactly (no dedup, a fresh turn every call).
     */
    async function execute(userId, correlationId, request, idempotencyKey) {
        if (idempotencyKey !== undefined) {
            const claim = await deps.conversations.claimIdempotencyKey(userId, idempotencyKey, 'assistant.execute');
            if (claim.outcome === 'in_progress')
                throw errors_1.AssistantError.requestInProgress();
            if (claim.outcome === 'replay')
                return { httpStatus: claim.httpStatus, response: claim.response, idempotencyOutcome: 'replay' };
        }
        let result;
        try {
            result = await executeInner(userId, correlationId, request);
        }
        catch (error) {
            if (idempotencyKey !== undefined)
                await deps.conversations.releaseIdempotencyKey(userId, idempotencyKey);
            throw error;
        }
        // A replay returned above, before re-executing — so it never re-emits.
        await (0, capture_events_1.emitForResult)(deps.captureEvents, result, 'DIRECT');
        if (idempotencyKey !== undefined) {
            await deps.conversations.resolveIdempotencyKey(userId, idempotencyKey, { httpStatus: result.httpStatus, response: result.response, turnId: result.response.turnId });
            return { ...result, idempotencyOutcome: 'new' };
        }
        return result;
    }
    async function executeInner(userId, correlationId, request) {
        const locale = request.locale?.trim() || 'id-ID';
        if (request.conversationId)
            await deps.conversations.assertContinuable(userId, request.conversationId);
        const provided = (0, persistence_1.normalizeProvidedMessage)(request.message);
        let resolved;
        let validatedInput;
        try {
            resolved = (0, intent_1.resolveIntent)(request);
            const contract = deps.toolRegistry.get(resolved.toolId);
            if (!contract)
                throw errors_1.AssistantError.toolNotFound(resolved.toolId);
            validatedInput = contract.validateInput(resolved.arguments);
        }
        catch (error) {
            const operational = error instanceof errors_1.AssistantError ? error : errors_1.AssistantError.invalidRequest('request cannot be validated');
            const safeMessage = (0, persistence_1.safeRejectedAssistantMessage)(operational.code);
            const turn = await deps.conversations.beginTurn({ userId, conversationId: request.conversationId, correlationId, intent: persistence_1.SAFE_REJECTED_INTENT, locale, content: (0, persistence_1.safeRejectedUserMessage)(), source: 'SAFE_REQUEST_SUMMARY' });
            await deps.conversations.finalizeRejected({ ...turn, content: safeMessage, safeErrorCode: operational.code });
            return { httpStatus: operational.statusCode, response: { status: 'rejected', code: operational.code, message: safeMessage, correlationId, ...turn } };
        }
        const fallback = request.intent === 'transaction.create' ? 'Siapkan draft transaksi untuk konfirmasi.' : (0, persistence_1.monthlySummaryFallback)(validatedInput);
        const turn = await deps.conversations.beginTurn({
            userId, conversationId: request.conversationId, correlationId, intent: request.intent, locale,
            content: provided ?? fallback, source: provided ? 'USER_PROVIDED' : 'CANONICAL_FALLBACK', status: 'RUNNING',
        });
        const contract = deps.toolRegistry.get(resolved.toolId);
        const policy = (0, policy_1.evaluatePolicy)(contract);
        const redactedInput = request.intent === 'transaction.create' ? { operation: 'transaction.create' } : (0, persistence_1.monthlySummaryInputForAudit)(validatedInput);
        const executionId = await deps.conversations.beginToolExecution({ ...turn, correlationId, toolId: contract.id, capability: contract.capability, riskLevel: contract.riskLevel, policyDecision: policy.action, redactedInput });
        const startedAt = Date.now();
        if (policy.action === 'DRAFT_AND_CONFIRM') {
            return executeTransactionCreate(userId, correlationId, turn, executionId, startedAt, validatedInput);
        }
        return executeAnalytics(userId, correlationId, turn, executionId, startedAt, resolved.toolId, validatedInput);
    }
    // ---- Transaction create with sequential clarification ---------------------
    async function executeTransactionCreate(userId, correlationId, turn, executionId, startedAt, transactionInput) {
        if (!deps.financialDrafts)
            throw new Error('Financial draft service is not configured');
        if (transactionInput.type === 'TRANSFER') {
            return executeTransferCreate(userId, correlationId, turn, executionId, startedAt, transactionInput);
        }
        // The reads are independent. Preserve the user-facing order for questions.
        const explicitMerchantRef = transactionInput.merchantReference;
        const merchantRef = explicitMerchantRef ?? (deps.entityResolution ? transactionInput.description : undefined) ?? '';
        const categoryRef = transactionInput.categoryReference;
        const merchantLookup = merchantRef && deps.entityResolution
            ? startEntityLookup(resolveEntity(userId, 'merchant', merchantRef))
            : undefined;
        const categoryLookup = categoryRef
            ? startEntityLookup(resolveEntity(userId, 'category', categoryRef, transactionInput.type))
            : undefined;
        const hasWalletRef = 'walletReference' in transactionInput;
        let walletData;
        let lastClarificationId;
        if (hasWalletRef) {
            const ref = transactionInput.walletReference;
            const walletResult = await resolveEntity(userId, 'wallet', ref, transactionInput.type);
            if (walletResult.kind === 'ambiguous') {
                const canonical = buildCanonicalContext(transactionInput);
                const projection = await createEntityClarification({
                    userId, conversationId: turn.conversationId, turnId: turn.turnId,
                    executionId, entityType: 'wallet', trustedContext: canonical,
                    resolution: walletResult,
                });
                lastClarificationId = projection.clarificationId;
                await deps.conversations.finalize({
                    executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                    assistantContent: projection.prompt, assistantSource: 'DETERMINISTIC_RENDERER',
                    durationMs: Date.now() - startedAt,
                    outputSummary: { operation: 'transaction.create', walletResolution: 'ambiguous', clarificationId: projection.clarificationId },
                });
                return clarificationResponse(turn, executionId, correlationId, startedAt, projection, 'wallet');
            }
            if (walletResult.kind === 'not_found') {
                const message = renderWalletNotFound(walletResult);
                await deps.conversations.finalize({
                    executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                    assistantContent: message, assistantSource: 'DETERMINISTIC_RENDERER',
                    durationMs: Date.now() - startedAt,
                    outputSummary: { operation: 'transaction.create', walletResolution: 'not_found' },
                });
                return { captureField: 'WALLET', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' }, correlationId, ...turn } };
            }
            if (walletResult.kind !== 'resolved') {
                const invalid = errors_1.AssistantError.invalidInput('transaction.create', 'walletReference is invalid');
                const safeMessage = (0, persistence_1.safeRejectedAssistantMessage)(invalid.code);
                await deps.conversations.finalize({
                    executionId, ...turn, status: 'FAILED', turnStatus: 'REJECTED',
                    assistantContent: safeMessage, assistantSource: 'SAFE_ERROR',
                    durationMs: Date.now() - startedAt, safeErrorCode: invalid.code,
                    outputSummary: { operation: 'transaction.create', walletResolution: walletResult.kind },
                });
                return { httpStatus: invalid.statusCode, response: { status: 'rejected', code: invalid.code, message: safeMessage, correlationId, ...turn } };
            }
            walletData = { internalId: walletResult.entity.internalId, displayLabel: walletResult.displayLabel };
        }
        // Step 2: Resolve merchant (from merchantReference, or description)
        let merchantData;
        if (merchantLookup) {
            const merchantResult = await merchantLookup();
            // Only a merchant the user actually named is worth a question. Ambiguity in
            // a merchant guessed from the description is dropped — the merchant is
            // display metadata, not a reason to interrupt the draft.
            if (merchantResult.kind === 'ambiguous' && explicitMerchantRef) {
                const canonical = buildCanonicalContext(transactionInput, walletData);
                const projection = await createEntityClarification({
                    userId, conversationId: turn.conversationId, turnId: turn.turnId,
                    executionId, entityType: 'merchant', trustedContext: canonical,
                    resolution: merchantResult,
                    parentClarificationId: lastClarificationId,
                });
                lastClarificationId = projection.clarificationId;
                await deps.conversations.finalize({
                    executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                    assistantContent: projection.prompt, assistantSource: 'DETERMINISTIC_RENDERER',
                    durationMs: Date.now() - startedAt,
                    outputSummary: { operation: 'transaction.create', merchantResolution: 'ambiguous', clarificationId: projection.clarificationId },
                });
                return clarificationResponse(turn, executionId, correlationId, startedAt, projection, 'merchant');
            }
            if (merchantResult.kind === 'resolved') {
                merchantData = { internalId: merchantResult.entity.internalId, displayLabel: merchantResult.displayLabel };
            }
            if (merchantResult.kind === 'not_found') {
                // Reject unsafe markup in free-form merchant references
                const normalized = merchantResult.normalizedReference ?? merchantRef;
                if (/<[^>]*>/.test(normalized)) {
                    const invalid = errors_1.AssistantError.invalidInput('transaction.create', 'merchantReference contains unsafe content');
                    const safeMsg2 = (0, persistence_1.safeRejectedAssistantMessage)(invalid.code);
                    await deps.conversations.finalize({
                        executionId, ...turn, status: 'FAILED', turnStatus: 'REJECTED',
                        assistantContent: safeMsg2, assistantSource: 'SAFE_ERROR',
                        durationMs: Date.now() - startedAt, safeErrorCode: invalid.code,
                        outputSummary: { operation: 'transaction.create', merchantResolution: 'invalid' },
                    });
                    return { httpStatus: invalid.statusCode, response: { status: 'error', code: invalid.code, message: safeMsg2, correlationId, ...turn } };
                }
            }
            // not_found: continue with free-form merchant (no clarification)
        }
        // Step 3: Resolve category (from categoryReference if present)
        let categoryData;
        if (categoryLookup) {
            const categoryResult = await categoryLookup();
            if (categoryResult.kind === 'ambiguous') {
                const canonical = buildCanonicalContext(transactionInput, walletData, merchantData);
                const projection = await createEntityClarification({
                    userId, conversationId: turn.conversationId, turnId: turn.turnId,
                    executionId, entityType: 'category', trustedContext: canonical,
                    resolution: categoryResult,
                    parentClarificationId: lastClarificationId,
                });
                lastClarificationId = projection.clarificationId;
                await deps.conversations.finalize({
                    executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                    assistantContent: projection.prompt, assistantSource: 'DETERMINISTIC_RENDERER',
                    durationMs: Date.now() - startedAt,
                    outputSummary: { operation: 'transaction.create', categoryResolution: 'ambiguous', clarificationId: projection.clarificationId },
                });
                return clarificationResponse(turn, executionId, correlationId, startedAt, projection, 'category');
            }
            if (categoryResult.kind === 'resolved') {
                categoryData = { internalId: categoryResult.entity.internalId, displayLabel: categoryResult.displayLabel, categoryType: transactionInput.type };
            }
            else if (categoryResult.kind !== 'not_found') {
                // Any other kind is an invalid reference — reject before drafting
                const invalid = errors_1.AssistantError.invalidInput('transaction.create', 'categoryReference is invalid');
                const safeMsg = (0, persistence_1.safeRejectedAssistantMessage)(invalid.code);
                await deps.conversations.finalize({
                    executionId, ...turn, status: 'FAILED', turnStatus: 'REJECTED',
                    assistantContent: safeMsg, assistantSource: 'SAFE_ERROR',
                    durationMs: Date.now() - startedAt, safeErrorCode: invalid.code,
                    outputSummary: { operation: 'transaction.create', categoryResolution: categoryResult.kind },
                });
                return { httpStatus: invalid.statusCode, response: { status: 'rejected', code: invalid.code, message: safeMsg, correlationId, ...turn } };
            }
            // not_found: fall through — the draft infers a category from the same hint
        }
        // All resolved — create draft
        return finalizeTransactionDraft(userId, correlationId, turn, executionId, startedAt, transactionInput, walletData, merchantData, categoryData);
    }
    async function resolveTransferWallet(userId, reference, transaction) {
        const result = await resolveEntity(userId, 'wallet', reference, undefined, transaction);
        if (result.kind === 'resolved')
            return { kind: 'resolved', data: { internalId: result.entity.internalId, displayLabel: result.displayLabel } };
        if (result.kind === 'ambiguous')
            return { kind: 'ambiguous', resolution: result };
        if (result.kind === 'not_found')
            return { kind: 'not_found' };
        return { kind: 'invalid' };
    }
    function buildTransferTransactionInput(ctx) {
        return {
            type: 'TRANSFER',
            amount: ctx.amount,
            walletReference: '',
            toWalletReference: ctx.toWalletReference ?? '',
            ...(ctx.date ? { date: ctx.date } : {}),
            ...(ctx.description !== undefined ? { description: ctx.description } : {}),
        };
    }
    async function rejectTransferWalletNotFound(turn, executionId, correlationId, startedAt, role, transaction) {
        const message = role === 'source'
            ? 'Wallet sumber transfer tidak ditemukan atau tidak dapat digunakan. Sebutkan nama wallet aktif yang lain.'
            : 'Wallet tujuan transfer tidak ditemukan atau tidak dapat digunakan. Sebutkan nama wallet aktif yang lain.';
        await deps.conversations.finalize({
            executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
            assistantContent: message, assistantSource: 'DETERMINISTIC_RENDERER',
            durationMs: Date.now() - startedAt,
            outputSummary: { operation: 'transaction.create', transferWalletResolution: `${role}_not_found` },
        }, { transaction });
        return { captureField: role === 'source' ? 'SOURCE_WALLET' : 'DESTINATION_WALLET', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' }, correlationId, ...turn } };
    }
    async function executeTransferCreate(userId, correlationId, turn, executionId, startedAt, transactionInput) {
        // Source accepts either a reference (the model's only path — resolved like
        // any other wallet reference) or a direct walletId (deterministic callers
        // only — never the model, since the tool contract never offers that key).
        // Destination is always a reference: toWalletId is never an accepted
        // tool-input key (see tools.ts) — the model, and any deterministic caller
        // reconstructing input, must always go through toWalletReference.
        const directSourceId = transactionInput.walletId;
        const sourceRef = transactionInput.walletReference;
        const destRef = transactionInput.toWalletReference;
        if (!destRef) {
            throw errors_1.AssistantError.invalidInput('transaction.create', 'toWalletReference is required for TRANSFER');
        }
        const sourceOutcome = directSourceId
            ? { kind: 'resolved', data: { internalId: directSourceId, displayLabel: directSourceId } }
            : sourceRef
                ? await resolveTransferWallet(userId, sourceRef)
                : (() => { throw errors_1.AssistantError.invalidInput('transaction.create', 'walletId or walletReference is required for TRANSFER'); })();
        const destOutcome = await resolveTransferWallet(userId, destRef);
        return settleTransferWallets(userId, correlationId, turn, executionId, startedAt, transactionInput, sourceOutcome, destOutcome);
    }
    async function settleTransferWallets(userId, correlationId, turn, executionId, startedAt, transactionInput, sourceOutcome, destOutcome, parentClarificationId, transaction) {
        if (sourceOutcome.kind === 'not_found' || sourceOutcome.kind === 'invalid') {
            return rejectTransferWalletNotFound(turn, executionId, correlationId, startedAt, 'source', transaction);
        }
        if (destOutcome.kind === 'not_found' || destOutcome.kind === 'invalid') {
            return rejectTransferWalletNotFound(turn, executionId, correlationId, startedAt, 'destination', transaction);
        }
        // Source resolves first, even when the destination is also ambiguous.
        if (sourceOutcome.kind === 'ambiguous') {
            const canonical = buildCanonicalContext(transactionInput, undefined, undefined, undefined, undefined, 'wallet');
            const projection = await createEntityClarification({
                userId, conversationId: turn.conversationId, turnId: turn.turnId,
                executionId, entityType: 'wallet', trustedContext: canonical,
                resolution: sourceOutcome.resolution, parentClarificationId, transaction,
            });
            await deps.conversations.finalize({
                executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                assistantContent: projection.prompt, assistantSource: 'DETERMINISTIC_RENDERER',
                durationMs: Date.now() - startedAt,
                outputSummary: { operation: 'transaction.create', transferWalletResolution: 'source_ambiguous', clarificationId: projection.clarificationId },
            }, { transaction });
            return clarificationResponse(turn, executionId, correlationId, startedAt, projection, 'wallet', 'SOURCE_WALLET');
        }
        const sourceData = sourceOutcome.data;
        if (destOutcome.kind === 'ambiguous') {
            const canonical = buildCanonicalContext(transactionInput, sourceData, undefined, undefined, undefined, 'toWallet');
            const projection = await createEntityClarification({
                userId, conversationId: turn.conversationId, turnId: turn.turnId,
                executionId, entityType: 'wallet', trustedContext: canonical,
                resolution: destOutcome.resolution, parentClarificationId, transaction,
            });
            await deps.conversations.finalize({
                executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                assistantContent: projection.prompt, assistantSource: 'DETERMINISTIC_RENDERER',
                durationMs: Date.now() - startedAt,
                outputSummary: { operation: 'transaction.create', transferWalletResolution: 'destination_ambiguous', clarificationId: projection.clarificationId },
            }, { transaction });
            return clarificationResponse(turn, executionId, correlationId, startedAt, projection, 'wallet', 'DESTINATION_WALLET');
        }
        return finalizeTransferDraft(userId, correlationId, turn, executionId, startedAt, transactionInput, sourceData, destOutcome.data, transaction);
    }
    async function continueTransferChain(userId, correlationId, turn, executionId, startedAt, ctx, result, transaction) {
        const selected = { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel };
        const role = ctx.pendingWalletRole ?? 'wallet';
        const sourceData = role === 'wallet' ? selected : (ctx.wallet ? { internalId: ctx.wallet.internalId, displayLabel: ctx.wallet.displayLabel } : undefined);
        const destData = role === 'toWallet' ? selected : (ctx.toWallet ? { internalId: ctx.toWallet.internalId, displayLabel: ctx.toWallet.displayLabel } : undefined);
        const txInput = buildTransferTransactionInput(ctx);
        if (!sourceData) {
            throw errors_1.AssistantError.invalidInput('transaction.create', 'transfer source wallet is missing');
        }
        if (!destData) {
            // Source was the ambiguous side; destination still needs resolving from the
            // original reference text, carried forward as ctx.toWalletReference.
            const destRef = ctx.toWalletReference ?? '';
            const destOutcome = destRef ? await resolveTransferWallet(userId, destRef, transaction) : { kind: 'not_found' };
            return settleTransferWallets(userId, correlationId, turn, executionId, startedAt, txInput, { kind: 'resolved', data: sourceData }, destOutcome, result.clarificationId, transaction);
        }
        return finalizeTransferDraft(userId, correlationId, turn, executionId, startedAt, txInput, sourceData, destData, transaction);
    }
    async function finalizeTransferDraft(userId, correlationId, turn, executionId, startedAt, transactionInput, sourceData, destData, transaction) {
        if (!deps.financialDrafts)
            throw new Error('Financial draft service is not configured');
        if (sourceData.internalId === destData.internalId) {
            const message = 'Wallet asal dan tujuan transfer tidak boleh sama. Sebutkan dua wallet yang berbeda.';
            await deps.conversations.finalize({
                executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                assistantContent: message, assistantSource: 'DETERMINISTIC_RENDERER',
                durationMs: Date.now() - startedAt,
                outputSummary: { operation: 'transaction.create', transferWalletResolution: 'same_wallet' },
            }, { transaction });
            return { captureField: 'DESTINATION_WALLET', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' }, correlationId, ...turn } };
        }
        const transactionDate = transactionInput.date || (0, reportingTime_1.formatReportingDate)(new Date(), config_1.reportingConfig.timezone);
        try {
            const draft = await deps.financialDrafts.prepare({
                type: 'TRANSFER',
                amount: transactionInput.amount,
                walletId: sourceData.internalId,
                toWalletId: destData.internalId,
                date: transactionDate,
                ...(transactionInput.description === undefined ? {} : { description: transactionInput.description }),
                walletDisplayLabel: sourceData.displayLabel,
                toWalletDisplayLabel: destData.displayLabel,
                userId,
                ...turn,
                executionId,
                ...(transaction ? { transaction } : {}),
            });
            // No ASSISTANT chat bubble for drafts — the Transaction Review workspace replaces it.
            await deps.conversations.finalize({
                executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'SUCCEEDED',
                assistantContent: '', assistantSource: 'DETERMINISTIC_RENDERER',
                durationMs: Date.now() - startedAt,
                outputSummary: { draftId: draft.draftId, operation: 'transaction.create', status: 'PENDING_CONFIRMATION' },
            }, { transaction });
            return { httpStatus: 200, response: { status: 'success', data: draft, correlationId, ...turn } };
        }
        catch (error) {
            if (transaction) {
                // Inside the caller's transaction (the select/claim flow): propagate so the
                // whole transaction — including the clarification claim — rolls back.
                throw error;
            }
            const operational = error instanceof errors_1.AssistantError ? error : { message: 'Assistant draft preparation failed', statusCode: 500, code: 'ASSISTANT_DRAFT_PREPARATION_FAILED' };
            await deps.conversations.finalize({
                executionId, ...turn, status: 'FAILED', turnStatus: 'FAILED',
                assistantContent: operational.message, assistantSource: 'SAFE_ERROR',
                durationMs: Date.now() - startedAt, safeErrorCode: operational.code,
            }).catch(() => undefined);
            return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, correlationId, ...turn } };
        }
    }
    // ---- Finalize transaction draft -------------------------------------------
    async function finalizeTransactionDraft(userId, correlationId, turn, executionId, startedAt, transactionInput, walletData, merchantData, categoryData, transaction) {
        if (!deps.financialDrafts)
            throw new Error('Financial draft service is not configured');
        const walletId = walletData?.internalId ?? transactionInput.walletId;
        // An omitted date is today in the reporting timezone — never a question.
        const transactionDate = transactionInput.date || (0, reportingTime_1.formatReportingDate)(new Date(), config_1.reportingConfig.timezone);
        const providedCategoryId = categoryData?.internalId || transactionInput.categoryId;
        const categoryId = providedCategoryId || await inferCategoryId(userId, transactionInput.type, transactionInput.categoryReference ?? transactionInput.description, transaction);
        if (!categoryId) {
            // Nothing left to infer from: the user owns no matching and no catch-all
            // category, so drafting is impossible. Terminal safe message, not a wizard.
            const message = renderCategoryNotFound();
            await deps.conversations.finalize({
                executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                assistantContent: message, assistantSource: 'DETERMINISTIC_RENDERER',
                durationMs: Date.now() - startedAt,
                outputSummary: { operation: 'transaction.create', categoryResolution: 'not_found' },
            }, { transaction });
            return { captureField: 'CATEGORY', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' }, correlationId, ...turn } };
        }
        if (!walletId) {
            throw errors_1.AssistantError.invalidInput('transaction.create', 'wallet is required before drafting');
        }
        const draftInput = {
            type: transactionInput.type,
            amount: transactionInput.amount,
            walletId,
            categoryId,
            date: transactionDate,
            ...(transactionInput.description === undefined ? {} : { description: transactionInput.description }),
        };
        try {
            const draft = await deps.financialDrafts.prepare({
                ...draftInput,
                ...(walletData === undefined ? {} : { walletDisplayLabel: walletData.displayLabel }),
                ...(merchantData === undefined ? {} : { merchantDisplayLabel: merchantData.displayLabel }),
                userId,
                ...turn,
                executionId,
                ...(transaction ? { transaction } : {}),
            });
            // No ASSISTANT chat bubble for drafts — the Transaction Review workspace replaces it.
            await deps.conversations.finalize({
                executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'SUCCEEDED',
                assistantContent: '', assistantSource: 'DETERMINISTIC_RENDERER',
                durationMs: Date.now() - startedAt,
                outputSummary: { draftId: draft.draftId, operation: 'transaction.create', status: 'PENDING_CONFIRMATION' },
            }, { transaction });
            return { httpStatus: 200, response: { status: 'success', data: draft, correlationId, ...turn } };
        }
        catch (error) {
            if (transaction) {
                // Inside the caller's transaction (the select/claim flow): propagate
                // so the whole transaction — including the clarification claim —
                // rolls back. The caller's own catch records the failure once,
                // after rollback, against a fresh connection.
                throw error;
            }
            const operational = error instanceof errors_1.AssistantError ? error : { message: 'Assistant draft preparation failed', statusCode: 500, code: 'ASSISTANT_DRAFT_PREPARATION_FAILED' };
            await deps.conversations.finalize({
                executionId, ...turn, status: 'FAILED', turnStatus: 'FAILED',
                assistantContent: operational.message, assistantSource: 'SAFE_ERROR',
                durationMs: Date.now() - startedAt, safeErrorCode: operational.code,
            }).catch(() => undefined);
            return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, correlationId, ...turn } };
        }
    }
    // ---- Clarification selection (sequential continuation) --------------------
    /**
     * First statement of every clarification continuation transaction: the
     * conversation lock comes before the clarification claim and any child
     * clarification / draft / turn write (global lock order, Phase 38.2), and an
     * archived conversation is rejected with nothing claimed.
     */
    async function lockActiveConversation(tx, conversationId) {
        const status = await (0, conversation_service_1.lockConversation)(tx, conversationId);
        if (status === undefined)
            throw errors_1.AssistantError.conversationNotFound();
        if (status === 'ARCHIVED')
            throw errors_1.AssistantError.conversationArchived();
        if (status !== 'ACTIVE')
            throw errors_1.AssistantError.conversationNotContinuable();
    }
    const detailOf = (error) => (error instanceof errors_1.AssistantError && error.detail ? { detail: error.detail } : {});
    async function selectClarification(userId, correlationId, token, conversationId, clarificationId) {
        if (!deps.clarification)
            throw new Error('Clarification service is not configured');
        if (!deps.financialDrafts)
            throw new Error('Financial draft service is not configured');
        const clarification = deps.clarification;
        const startedAt = Date.now();
        const locale = 'id-ID';
        const turn = await deps.conversations.beginTurn({
            userId, conversationId, correlationId,
            intent: 'clarification.select',
            locale,
            content: 'Pilih opsi klarifikasi.',
            source: 'USER_PROVIDED',
            status: 'RUNNING',
        });
        const executionId = await deps.conversations.beginToolExecution({
            ...turn, correlationId, toolId: 'clarification.select',
            capability: 'transaction.create', riskLevel: 'HIGH',
            policyDecision: 'EXPLICIT',
            redactedInput: { operation: 'clarification.select' },
        });
        try {
            // The clarification claim (PENDING -> CONSUMED) and everything it
            // unlocks — child clarification creation or draft creation, and the
            // Assistant lifecycle write that finalizes this turn — commit or roll
            // back together. A failure anywhere in this block leaves the parent
            // clarification PENDING (its token still usable) with no partial
            // child/draft/lifecycle state, so the caller can safely retry.
            return await clarification.runInTransaction(async (tx) => {
                await lockActiveConversation(tx, conversationId);
                const result = await clarification.select({
                    userId, conversationId, token, correlationId,
                    ...(clarificationId ? { clarificationId } : {}),
                }, { transaction: tx });
                const ctx = result.trustedContext;
                if (ctx.type === 'TRANSFER') {
                    return continueTransferChain(userId, correlationId, turn, executionId, startedAt, ctx, result, tx);
                }
                const walletData = result.entityType === 'wallet'
                    ? { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel }
                    : (ctx.wallet ? { internalId: ctx.wallet.internalId, displayLabel: ctx.wallet.displayLabel } : undefined);
                const merchantData = result.entityType === 'merchant'
                    ? { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel }
                    : (ctx.merchant ? { internalId: ctx.merchant.internalId, displayLabel: ctx.merchant.displayLabel } : undefined);
                const categoryData = result.entityType === 'category'
                    ? { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel, categoryType: ctx.type }
                    : undefined;
                const txInput = buildTransactionInput(ctx, walletData);
                const nextEntity = result.entityType === 'wallet' ? 'merchant'
                    : result.entityType === 'merchant' ? 'category'
                        : null;
                // After wallet: try resolving merchant (from merchantReference, or description)
                if (nextEntity === 'merchant') {
                    const ref = ctx.merchantReference ?? ctx.description ?? '';
                    if (ref) {
                        const mr = await resolveEntity(userId, 'merchant', ref, undefined, tx);
                        // Same rule as the first turn: only a user-named merchant may clarify.
                        if (mr.kind === 'ambiguous' && ctx.merchantReference) {
                            const projection = await createEntityClarification({
                                userId, conversationId, turnId: turn.turnId,
                                executionId, entityType: 'merchant',
                                trustedContext: buildCanonicalContext(txInput, walletData),
                                resolution: mr,
                                parentClarificationId: result.clarificationId,
                                transaction: tx,
                            });
                            await deps.conversations.finalize({
                                executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                                assistantContent: projection.prompt, assistantSource: 'DETERMINISTIC_RENDERER',
                                durationMs: Date.now() - startedAt,
                                outputSummary: { operation: 'transaction.create', merchantResolution: 'ambiguous', clarificationId: projection.clarificationId },
                            }, { transaction: tx });
                            return clarificationResponse(turn, executionId, correlationId, startedAt, projection, 'merchant');
                        }
                        // resolved or not_found: continue to category
                        if (mr.kind === 'resolved') {
                            return continueToCategory(userId, correlationId, turn, executionId, startedAt, txInput, walletData, { internalId: mr.entity.internalId, displayLabel: mr.displayLabel }, undefined, tx);
                        }
                        // not_found: free-form merchant, continue to category
                        return continueToCategory(userId, correlationId, turn, executionId, startedAt, txInput, walletData, undefined, undefined, tx);
                    }
                    // no merchant reference: skip to category
                    return continueToCategory(userId, correlationId, turn, executionId, startedAt, txInput, walletData, undefined, undefined, tx);
                }
                // After merchant: resolve category
                if (nextEntity === 'category') {
                    return continueToCategory(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, result.clarificationId, tx);
                }
                // After category or no more entities: create draft
                return finalizeTransactionDraft(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, categoryData, tx);
            });
        }
        catch (error) {
            // P2028: the whole continuation rolled back, so the clarification is still PENDING and its token reusable.
            const operational = error instanceof errors_1.AssistantError ? error : (0, prismaErrors_1.isTransactionTimeout)(error, 'clarification.select') ? errors_1.AssistantError.transactionTimeout() : { message: 'Clarification selection failed', statusCode: 500, code: 'ASSISTANT_CLARIFICATION_FAILED' };
            await deps.conversations.finalize({
                executionId, ...turn, status: 'FAILED', turnStatus: 'FAILED',
                assistantContent: operational.message, assistantSource: 'SAFE_ERROR',
                durationMs: Date.now() - startedAt, safeErrorCode: operational.code,
            }).catch(() => undefined);
            return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, ...detailOf(operational), correlationId, ...turn } };
        }
    }
    async function submitGuidedClarification(userId, correlationId, fields, conversationId, clarificationId) {
        if (!deps.clarification)
            throw new Error('Clarification service is not configured');
        if (!deps.financialDrafts)
            throw new Error('Financial draft service is not configured');
        const clarification = deps.clarification;
        const startedAt = Date.now();
        const locale = 'id-ID';
        const turn = await deps.conversations.beginTurn({
            userId, conversationId, correlationId,
            intent: 'clarification.guided_submit',
            locale,
            content: 'Lengkapi klarifikasi transaksi.',
            source: 'USER_PROVIDED',
        });
        await deps.conversations.markTurnRunning(turn.turnId);
        const executionId = await deps.conversations.beginToolExecution({
            ...turn, correlationId, toolId: 'clarification.guided_submit',
            capability: 'transaction.create', riskLevel: 'HIGH',
            policyDecision: 'EXPLICIT',
            redactedInput: { operation: 'clarification.guided_submit' },
        });
        try {
            const submittedDate = fields.date;
            if (submittedDate !== undefined && (typeof submittedDate !== 'string' || !isCalendarDay(submittedDate))) {
                throw errors_1.AssistantError.invalidInput('clarification.guided_submit', 'date must be a valid YYYY-MM-DD day');
            }
            return await clarification.runInTransaction(async (tx) => {
                await lockActiveConversation(tx, conversationId);
                const result = await clarification.consumeGuidedFields({
                    userId, conversationId, clarificationId, correlationId,
                }, { transaction: tx });
                const ctx = result.trustedContext;
                const walletData = ctx.wallet ? { internalId: ctx.wallet.internalId, displayLabel: ctx.wallet.displayLabel } : undefined;
                const merchantData = ctx.merchant ? { internalId: ctx.merchant.internalId, displayLabel: ctx.merchant.displayLabel } : undefined;
                const categoryData = ctx.category ? { internalId: ctx.category.internalId, displayLabel: ctx.category.displayLabel, categoryType: ctx.type } : undefined;
                const date = ctx.date ?? submittedDate;
                if (typeof date !== 'string' || !isCalendarDay(date)) {
                    throw errors_1.AssistantError.invalidInput('clarification.guided_submit', 'date must be a valid YYYY-MM-DD day');
                }
                const submittedCategory = typeof fields.categoryReference === 'string'
                    ? fields.categoryReference.trim()
                    : typeof fields.category === 'string'
                        ? fields.category.trim()
                        : undefined;
                const txInput = {
                    type: ctx.type,
                    amount: ctx.amount,
                    date,
                    ...(ctx.description ? { description: ctx.description } : {}),
                    ...(ctx.merchantReference ? { merchantReference: ctx.merchantReference } : {}),
                    ...(ctx.categoryReference ? { categoryReference: ctx.categoryReference } : submittedCategory ? { categoryReference: submittedCategory } : {}),
                    ...(walletData ? { walletId: walletData.internalId } : { walletReference: '' }),
                    categoryId: categoryData?.internalId ?? '',
                };
                return continueToCategory(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, result.clarificationId, tx);
            });
        }
        catch (error) {
            const operational = error instanceof errors_1.AssistantError ? error : (0, prismaErrors_1.isTransactionTimeout)(error, 'clarification.guided_submit') ? errors_1.AssistantError.transactionTimeout() : { message: 'Guided clarification submission failed', statusCode: 500, code: 'ASSISTANT_CLARIFICATION_FAILED' };
            await deps.conversations.finalize({
                executionId, ...turn, status: 'FAILED', turnStatus: 'FAILED',
                assistantContent: operational.message, assistantSource: 'SAFE_ERROR',
                durationMs: Date.now() - startedAt, safeErrorCode: operational.code,
            }).catch(() => undefined);
            return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, ...detailOf(operational), correlationId, ...turn } };
        }
    }
    // ---- Continue to category after merchant resolution -----------------------
    async function continueToCategory(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, parentClarificationId, transaction) {
        // Only resolve category if categoryReference is explicitly provided.
        // Otherwise, use the direct categoryId from the input context.
        const categoryRef = txInput.categoryReference;
        if (categoryRef) {
            const cr = await resolveEntity(userId, 'category', categoryRef, txInput.type, transaction);
            if (cr.kind === 'ambiguous') {
                const projection = await createEntityClarification({
                    userId, conversationId: turn.conversationId, turnId: turn.turnId,
                    executionId, entityType: 'category',
                    trustedContext: buildCanonicalContext(txInput, walletData, merchantData),
                    resolution: cr,
                    parentClarificationId,
                    transaction,
                });
                await deps.conversations.finalize({
                    executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
                    assistantContent: projection.prompt, assistantSource: 'DETERMINISTIC_RENDERER',
                    durationMs: Date.now() - startedAt,
                    outputSummary: { operation: 'transaction.create', categoryResolution: 'ambiguous', clarificationId: projection.clarificationId },
                }, { transaction });
                return clarificationResponse(turn, executionId, correlationId, startedAt, projection, 'category');
            }
            if (cr.kind === 'resolved') {
                return finalizeTransactionDraft(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, { internalId: cr.entity.internalId, displayLabel: cr.displayLabel, categoryType: txInput.type }, transaction);
            }
            // not_found: fall through — the draft infers a category from the same hint
        }
        // No category reference: use direct categoryId from input → draft
        return finalizeTransactionDraft(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, undefined, transaction);
    }
    // ---- Helper: reconstruct TransactionCreateToolInput from context ----------
    function buildTransactionInput(ctx, walletData) {
        const base = {
            type: ctx.type,
            amount: ctx.amount,
            date: ctx.date,
            ...(ctx.description ? { description: ctx.description } : {}),
            ...(ctx.merchantReference ? { merchantReference: ctx.merchantReference } : {}),
            ...(ctx.categoryReference ? { categoryReference: ctx.categoryReference } : {}),
        };
        if (walletData) {
            return { ...base, walletId: walletData.internalId, categoryId: ctx.category?.internalId ?? '' };
        }
        return {
            ...base,
            walletReference: '',
            categoryId: ctx.category?.internalId ?? '',
        };
    }
    // ---- Cancel clarification -------------------------------------------------
    async function cancelClarification(userId, correlationId, clarificationId, conversationId) {
        if (!deps.clarification)
            throw new Error('Clarification service is not configured');
        const locale = 'id-ID';
        const turn = await deps.conversations.beginTurn({
            userId, conversationId, correlationId,
            intent: 'clarification.cancel',
            locale,
            content: 'Batalkan klarifikasi.',
            source: 'USER_PROVIDED',
        });
        await deps.conversations.markTurnRunning(turn.turnId);
        try {
            const { entityType } = await deps.clarification.cancel({ userId, clarificationId, conversationId, reason: 'user_cancelled' });
            const message = 'Klarifikasi dibatalkan. Silakan mulai ulang pembuatan transaksi.';
            await deps.conversations.finalizeWithoutTool({
                ...turn,
                turnStatus: 'SUCCEEDED',
                assistantContent: message,
                assistantSource: 'DETERMINISTIC_RENDERER',
            });
            // A repeated cancel-of-cancelled is a no-op success; the unique key dedupes its event.
            await deps.captureEvents?.({ type: 'CLARIFICATION_CANCELLED', entityId: clarificationId });
            return { httpStatus: 200, response: { status: 'success', renderedText: message, data: { clarificationId, status: 'CANCELLED', entityType }, correlationId, ...turn } };
        }
        catch (error) {
            const operational = error instanceof errors_1.AssistantError ? error : { message: 'Clarification cancellation failed', statusCode: 500, code: 'ASSISTANT_CLARIFICATION_FAILED' };
            await deps.conversations.finalizeWithoutTool({
                ...turn,
                turnStatus: 'FAILED',
                assistantContent: operational.message,
                assistantSource: 'SAFE_ERROR',
                safeErrorCode: operational.code,
            }).catch(() => undefined);
            return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, correlationId, ...turn } };
        }
    }
    // ---- Get assistant state --------------------------------------------------
    async function getAssistantState(userId, conversationId) {
        if (!deps.clarification)
            return {};
        return deps.clarification.getAssistantState(userId, conversationId);
    }
    // ---- Analytics flow (unchanged) -------------------------------------------
    async function executeAnalytics(userId, correlationId, turn, executionId, startedAt, toolId, validatedInput) {
        let result;
        try {
            result = await (0, executor_1.executeTool)(toolId, validatedInput, { userId, correlationId, ...turn, timestamp: new Date() }, deps.toolRegistry, deps.handlerRegistry);
        }
        catch (error) {
            const operational = error instanceof errors_1.AssistantError ? error : { message: 'Assistant execution failed', statusCode: 500, code: 'ASSISTANT_EXECUTION_FAILED' };
            const status = operational.code === 'ASSISTANT_EXECUTION_TIMEOUT' ? 'TIMED_OUT'
                : operational.code === 'ASSISTANT_POLICY_DENIED' || operational.code === 'ASSISTANT_TOOL_DISABLED' ? 'DENIED'
                    : 'FAILED';
            await deps.conversations.finalize({ executionId, ...turn, status, turnStatus: 'FAILED', assistantContent: operational.message, assistantSource: 'SAFE_ERROR', durationMs: Date.now() - startedAt, safeErrorCode: operational.code }).catch(() => undefined);
            return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, correlationId, ...turn } };
        }
        const renderedText = (0, persistence_1.assertAssistantMessageLength)((0, renderer_1.renderMonthlySpendingSummary)(result.output));
        try {
            await deps.conversations.finalize({ executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'SUCCEEDED', assistantContent: renderedText, assistantSource: 'DETERMINISTIC_RENDERER', durationMs: result.durationMs, outputSummary: (0, persistence_1.monthlySummaryOutputForAudit)(result.output) });
        }
        catch (error) {
            logger_1.logger.error('assistant_finalization_failed', { correlationId, conversationId: turn.conversationId, turnId: turn.turnId });
            throw error;
        }
        return { httpStatus: 200, response: { status: 'success', renderedText, data: result.output, correlationId, ...turn } };
    }
    // Capture events fire here, after runInTransaction has committed — never inside it.
    async function selectClarificationWithCapture(...args) {
        const result = await selectClarification(...args);
        await (0, capture_events_1.emitForResult)(deps.captureEvents, result, 'AFTER_CLARIFICATION', args[4]);
        return result;
    }
    async function submitGuidedClarificationWithCapture(...args) {
        const result = await submitGuidedClarification(...args);
        await (0, capture_events_1.emitForResult)(deps.captureEvents, result, 'AFTER_CLARIFICATION', args[4]);
        return result;
    }
    return {
        execute,
        prepareProviderExecution,
        selectClarification: selectClarificationWithCapture,
        submitGuidedClarification: submitGuidedClarificationWithCapture,
        cancelClarification,
        getAssistantState,
        inferCategoryId,
    };
}
// ---- Render helpers ----------------------------------------------------------
function renderEntityClarificationPrompt(entityType, resolution, transfer) {
    const label = entityType === 'wallet' ? 'Wallet' : entityType === 'merchant' ? 'Pedagang' : 'Kategori';
    // Phase 38: a TRANSFER wallet question names its slot, and the destination
    // question shows the already chosen source first.
    const lead = transfer?.field === 'SOURCE_WALLET'
        ? 'Dari wallet mana?'
        : transfer
            ? `${transfer.sourceWalletLabel ? `Dari: ${transfer.sourceWalletLabel}. ` : ''}Ke wallet mana?`
            : `${label} yang dimaksud belum jelas.`;
    const options = resolution.options
        .map((opt) => opt.discriminator
        ? `${opt.displayLabel} (${opt.discriminator})`
        : opt.displayLabel)
        .join(', ');
    return `${lead} Pilih salah satu: ${options}.`;
}
function renderWalletNotFound(resolution) {
    return 'Wallet tersebut tidak ditemukan atau tidak dapat digunakan. Sebutkan nama wallet aktif yang lain.';
}
function renderCategoryNotFound() {
    return 'Kategori tidak ditemukan. Silakan mulai ulang pembuatan transaksi dengan kategori yang valid.';
}
function isCalendarDay(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
        return false;
    const [year, month, day] = value.split('-').map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}
//# sourceMappingURL=application.service.js.map