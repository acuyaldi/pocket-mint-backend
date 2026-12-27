import { AssistantError } from './errors';
import { executeTool, type HandlerRegistry } from './executor';
import { resolveIntent } from './intent';
import { renderMonthlySpendingSummary } from './renderer';
import type { ToolRegistry } from './registry';
import type { AssistantCanonicalRequest, AssistantCanonicalResponse } from './types';
import type { AssistantConversationService } from './conversation.service';
import { assertAssistantMessageLength, monthlySummaryFallback, monthlySummaryInputForAudit, monthlySummaryOutputForAudit, normalizeProvidedMessage, safeRejectedAssistantMessage, safeRejectedUserMessage, SAFE_REJECTED_INTENT } from './persistence';
import { evaluatePolicy } from './policy';
import { logger } from '../utils/logger';
import { isTransactionTimeout } from '../utils/prismaErrors';
import { lockConversation } from './conversation.service';
import type {
  TransactionCreateInput,
  TransactionCreateReferenceInput,
  TransactionCreateToolInput,
} from './tools';
import type { AssistantFinancialDraftService } from './financial-draft.service';
import type { AssistantContextService, BuildAssistantExecutionContextInput } from './context.service';
import {
  WALLET_TRANSACTION_CREATE_CONSTRAINTS,
  WALLET_INCOME_CONSTRAINTS,
  MERCHANT_TRANSACTION_CREATE_CONSTRAINTS,
  categoryConstraintsForType,
  type EntityResolutionResult,
  type EntityResolutionService,
} from './entity-resolution';
import { transferWalletClarification, type ClarificationService } from './clarification.service';
import type { CanonicalContext, TransferWalletClarification } from './clarification.types';
import type { AssistantCaptureField, Prisma } from '../generated/prisma/client';
import { emitForResult, type CaptureEventEmitter } from './capture-events';
import { reportingConfig } from '../config';
import { formatReportingDate } from '../domain/reportingTime';
import type { CategorySuggestion } from '../domain/categorization';

type TxClient = Prisma.TransactionClient;

/**
 * Catch-all category seeded for every user in both directions by
 * `DEFAULT_CATEGORIES` (`services/category.service.ts`). Used as the last
 * deterministic step before giving up on a category, so a missing category
 * never becomes a conversation turn.
 */
const FALLBACK_CATEGORY_NAME = 'Lainnya';

export interface AssistantApplicationResult {
  response: AssistantCanonicalResponse;
  httpStatus: number;
  /** Present only when the caller supplied an Idempotency-Key (Phase 27). Log-only — never sent to the client. */
  idempotencyOutcome?: 'new' | 'replay';
  /** Which field a clarification asks about (Phase 35.1 capture events). Never sent to the client. */
  captureField?: AssistantCaptureField;
}

export function createAssistantApplicationService(deps: {
  conversations: AssistantConversationService;
  contexts?: AssistantContextService;
  toolRegistry: ToolRegistry;
  handlerRegistry: HandlerRegistry;
  financialDrafts?: AssistantFinancialDraftService;
  entityResolution?: EntityResolutionService;
  clarification?: ClarificationService;
  /** Deterministic keyword/merchant-mapping category suggestion (owner-scoped). */
  categorization?: {
    getSuggestions(
      userId: string,
      description: string,
      type: 'INCOME' | 'EXPENSE',
      options?: { transaction?: TxClient },
    ): Promise<readonly CategorySuggestion[]>;
  };
  captureEvents?: CaptureEventEmitter;
}) {
  async function prepareProviderExecution(input: BuildAssistantExecutionContextInput) {
    if (!deps.contexts) throw new Error('Assistant context service is not configured');
    return deps.contexts.buildExecutionContext(input);
  }

  // ---- Canonical trusted context -------------------------------------------

  function buildCanonicalContext(
    input: TransactionCreateToolInput,
    wallet?: { internalId: string; displayLabel: string },
    merchant?: { internalId: string; displayLabel: string },
    category?: { internalId: string; displayLabel: string; categoryType: string },
    toWallet?: { internalId: string; displayLabel: string },
    pendingWalletRole?: 'wallet' | 'toWallet',
  ): CanonicalContext {
    const categoryId = 'categoryId' in input ? (input as { categoryId: string }).categoryId : undefined;
    const refInput = input as { merchantReference?: string; categoryReference?: string; toWalletReference?: string };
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

  // ---- Entity resolution helpers -------------------------------------------

  type EntityKind = 'wallet' | 'merchant' | 'category';

  interface ResolvedWallet { internalId: string; displayLabel: string }
  interface ResolvedMerchant { internalId: string; displayLabel: string }
  interface ResolvedCategory { internalId: string; displayLabel: string; categoryType: string }

  async function resolveEntity(
    userId: string,
    entityType: EntityKind,
    referenceText: string,
    transactionType?: 'INCOME' | 'EXPENSE',
    transaction?: TxClient,
  ): Promise<EntityResolutionResult> {
    if (!deps.entityResolution) {
      // Gracefully skip resolution when not wired (e.g. direct-ID only paths)
      return { kind: 'not_found', entityType, normalizedReference: referenceText };
    }

    const constraints = entityType === 'wallet'
      ? (transactionType === 'INCOME' ? WALLET_INCOME_CONSTRAINTS : WALLET_TRANSACTION_CREATE_CONSTRAINTS)
      : entityType === 'merchant'
        ? MERCHANT_TRANSACTION_CREATE_CONSTRAINTS
        : categoryConstraintsForType(transactionType ?? 'EXPENSE');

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
  function startEntityLookup(lookup: Promise<EntityResolutionResult>) {
    const result = lookup.then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    return async () => {
      const settled = await result;
      if (!settled.ok) throw settled.error;
      return settled.value;
    };
  }

  // ---- Clarification creation helper ---------------------------------------

  async function createEntityClarification(params: {
    userId: string;
    conversationId: string;
    turnId: string;
    executionId: string;
    entityType: EntityKind;
    trustedContext: CanonicalContext;
    resolution: Extract<EntityResolutionResult, { kind: 'ambiguous' }>;
    parentClarificationId?: string;
    transaction?: TxClient;
  }) {
    if (!deps.clarification) throw new Error('Clarification service is not configured');

    const prompt = renderEntityClarificationPrompt(params.entityType, params.resolution, transferWalletClarification(params.trustedContext));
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
    }, ...(params.transaction ? [{ transaction: params.transaction }] as const : []));
  }

  function clarificationResponse(
    turn: { conversationId: string; turnId: string },
    executionId: string,
    correlationId: string,
    startedAt: number,
    projection: Awaited<ReturnType<NonNullable<typeof deps.clarification>['create']>>,
    entityType: EntityKind,
    captureField: AssistantCaptureField = entityType === 'wallet' ? 'WALLET' : entityType === 'merchant' ? 'MERCHANT' : 'CATEGORY',
  ): AssistantApplicationResult {
    return {
      captureField,
      httpStatus: 200,
      response: {
        status: 'clarification_required',
        message: projection.prompt,
        data: { kind: 'entity_selection' as const, entityType, clarification: projection },
        correlationId, ...turn,
      },
    };
  }

  // ---- Deterministic category inference -------------------------------------
  // Category is never a blocking question: a high/medium-confidence keyword or
  // merchant-mapping suggestion wins, otherwise the user's catch-all category.
  // Both are backend-owned, owner-scoped reads — the user corrects the result on
  // the draft instead of answering a prompt before seeing one.

  async function inferCategoryId(
    userId: string,
    type: 'INCOME' | 'EXPENSE',
    hint: string | undefined,
    transaction?: TxClient,
  ): Promise<string | undefined> {
    const trimmedHint = hint?.trim();
    if (deps.categorization && trimmedHint) {
      const [best] = await deps.categorization.getSuggestions(
        userId,
        trimmedHint,
        type,
        transaction ? { transaction } : {},
      );
      if (best && best.confidence !== 'LOW') return best.categoryId;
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
  async function execute(userId: string, correlationId: string, request: AssistantCanonicalRequest, idempotencyKey?: string): Promise<AssistantApplicationResult> {
    if (idempotencyKey !== undefined) {
      const claim = await deps.conversations.claimIdempotencyKey(userId, idempotencyKey, 'assistant.execute');
      if (claim.outcome === 'in_progress') throw AssistantError.requestInProgress();
      if (claim.outcome === 'replay') return { httpStatus: claim.httpStatus, response: claim.response as AssistantCanonicalResponse, idempotencyOutcome: 'replay' };
    }
    let result: AssistantApplicationResult;
    try {
      result = await executeInner(userId, correlationId, request);
    } catch (error) {
      if (idempotencyKey !== undefined) await deps.conversations.releaseIdempotencyKey(userId, idempotencyKey);
      throw error;
    }
    // A replay returned above, before re-executing — so it never re-emits.
    await emitForResult(deps.captureEvents, result, 'DIRECT');
    if (idempotencyKey !== undefined) {
      await deps.conversations.resolveIdempotencyKey(userId, idempotencyKey, { httpStatus: result.httpStatus, response: result.response, turnId: result.response.turnId });
      return { ...result, idempotencyOutcome: 'new' };
    }
    return result;
  }

  async function executeInner(userId: string, correlationId: string, request: AssistantCanonicalRequest): Promise<AssistantApplicationResult> {
    const locale = request.locale?.trim() || 'id-ID';
    if (request.conversationId) await deps.conversations.assertContinuable(userId, request.conversationId);
    const provided = normalizeProvidedMessage(request.message);
    let resolved: ReturnType<typeof resolveIntent>;
    let validatedInput: { month: string } | TransactionCreateToolInput;
    try {
      resolved = resolveIntent(request);
      const contract = deps.toolRegistry.get(resolved.toolId);
      if (!contract) throw AssistantError.toolNotFound(resolved.toolId);
      validatedInput = contract.validateInput(resolved.arguments) as
        | { month: string }
        | TransactionCreateToolInput;
    } catch (error) {
      const operational = error instanceof AssistantError ? error : AssistantError.invalidRequest('request cannot be validated');
      const safeMessage = safeRejectedAssistantMessage(operational.code);
      const turn = await deps.conversations.beginTurn({ userId, conversationId: request.conversationId, correlationId, intent: SAFE_REJECTED_INTENT, locale, content: safeRejectedUserMessage(), source: 'SAFE_REQUEST_SUMMARY' });
      await deps.conversations.finalizeRejected({ ...turn, content: safeMessage, safeErrorCode: operational.code });
      return { httpStatus: operational.statusCode, response: { status: 'rejected', code: operational.code, message: safeMessage, correlationId, ...turn } };
    }
    const fallback = request.intent === 'transaction.create' ? 'Siapkan draft transaksi untuk konfirmasi.' : monthlySummaryFallback(validatedInput as { month: string });
    const turn = await deps.conversations.beginTurn({
      userId, conversationId: request.conversationId, correlationId, intent: request.intent, locale,
      content: provided ?? fallback, source: provided ? 'USER_PROVIDED' : 'CANONICAL_FALLBACK', status: 'RUNNING',
    });
    const contract = deps.toolRegistry.get(resolved.toolId)!;
    const policy = evaluatePolicy(contract);
    const redactedInput = request.intent === 'transaction.create' ? { operation: 'transaction.create' } : monthlySummaryInputForAudit(validatedInput as { month: string });
    const executionId = await deps.conversations.beginToolExecution({ ...turn, correlationId, toolId: contract.id, capability: contract.capability, riskLevel: contract.riskLevel, policyDecision: policy.action, redactedInput });
    const startedAt = Date.now();

    if (policy.action === 'DRAFT_AND_CONFIRM') {
      return executeTransactionCreate(userId, correlationId, turn, executionId, startedAt, validatedInput as TransactionCreateToolInput);
    }
    return executeAnalytics(userId, correlationId, turn, executionId, startedAt, resolved.toolId, validatedInput as { month: string });
  }

  // ---- Transaction create with sequential clarification ---------------------

  async function executeTransactionCreate(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    transactionInput: TransactionCreateToolInput,
  ): Promise<AssistantApplicationResult> {
    if (!deps.financialDrafts) throw new Error('Financial draft service is not configured');

    if (transactionInput.type === 'TRANSFER') {
      return executeTransferCreate(userId, correlationId, turn, executionId, startedAt, transactionInput);
    }

    // The reads are independent. Preserve the user-facing order for questions.
    const explicitMerchantRef = (transactionInput as { merchantReference?: string }).merchantReference;
    const merchantRef = explicitMerchantRef ?? (deps.entityResolution ? transactionInput.description : undefined) ?? '';
    const categoryRef = (transactionInput as { categoryReference?: string }).categoryReference;
    const merchantLookup = merchantRef && deps.entityResolution
      ? startEntityLookup(resolveEntity(userId, 'merchant', merchantRef))
      : undefined;
    const categoryLookup = categoryRef
      ? startEntityLookup(resolveEntity(userId, 'category', categoryRef, transactionInput.type))
      : undefined;
    const hasWalletRef = 'walletReference' in transactionInput;
    let walletData: ResolvedWallet | undefined;
    let lastClarificationId: string | undefined;

    if (hasWalletRef) {
      const ref = (transactionInput as { walletReference: string }).walletReference;
      const walletResult = await resolveEntity(userId, 'wallet', ref, transactionInput.type);

      if (walletResult.kind === 'ambiguous') {
        const canonical = buildCanonicalContext(transactionInput);
        const projection = await createEntityClarification({
          userId, conversationId: turn.conversationId, turnId: turn.turnId,
          executionId, entityType: 'wallet', trustedContext: canonical,
          resolution: walletResult as Extract<EntityResolutionResult, { kind: 'ambiguous' }>,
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
        return { captureField: 'WALLET', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' as const }, correlationId, ...turn } };
      }
      if (walletResult.kind !== 'resolved') {
        const invalid = AssistantError.invalidInput('transaction.create', 'walletReference is invalid');
        const safeMessage = safeRejectedAssistantMessage(invalid.code);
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
    let merchantData: ResolvedMerchant | undefined;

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
          resolution: merchantResult as Extract<EntityResolutionResult, { kind: 'ambiguous' }>,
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
        const normalized = (merchantResult as { normalizedReference?: string }).normalizedReference ?? merchantRef;
        if (/<[^>]*>/.test(normalized)) {
          const invalid = AssistantError.invalidInput('transaction.create', 'merchantReference contains unsafe content');
          const safeMsg2 = safeRejectedAssistantMessage(invalid.code);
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
    let categoryData: ResolvedCategory | undefined;

    if (categoryLookup) {
      const categoryResult = await categoryLookup();

      if (categoryResult.kind === 'ambiguous') {
        const canonical = buildCanonicalContext(transactionInput, walletData, merchantData);
        const projection = await createEntityClarification({
          userId, conversationId: turn.conversationId, turnId: turn.turnId,
          executionId, entityType: 'category', trustedContext: canonical,
          resolution: categoryResult as Extract<EntityResolutionResult, { kind: 'ambiguous' }>,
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
      } else if (categoryResult.kind !== 'not_found') {
        // Any other kind is an invalid reference — reject before drafting
        const invalid = AssistantError.invalidInput('transaction.create', 'categoryReference is invalid');
        const safeMsg = safeRejectedAssistantMessage(invalid.code);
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

  // ---- TRANSFER: independent two-wallet resolution with sequential clarification ----
  // Source resolves first; destination clarifies as a child of the source
  // clarification when both references are ambiguous. Neither selection ever
  // overwrites the other slot — each clarification carries the already-resolved
  // side (if any) forward in its own trustedContext (`wallet` / `toWallet`).

  type WalletResolutionOutcome =
    | { kind: 'resolved'; data: ResolvedWallet }
    | { kind: 'ambiguous'; resolution: Extract<EntityResolutionResult, { kind: 'ambiguous' }> }
    | { kind: 'not_found' }
    | { kind: 'invalid' };

  async function resolveTransferWallet(userId: string, reference: string, transaction?: TxClient): Promise<WalletResolutionOutcome> {
    const result = await resolveEntity(userId, 'wallet', reference, undefined, transaction);
    if (result.kind === 'resolved') return { kind: 'resolved', data: { internalId: result.entity.internalId, displayLabel: result.displayLabel } };
    if (result.kind === 'ambiguous') return { kind: 'ambiguous', resolution: result as Extract<EntityResolutionResult, { kind: 'ambiguous' }> };
    if (result.kind === 'not_found') return { kind: 'not_found' };
    return { kind: 'invalid' };
  }

  function buildTransferTransactionInput(ctx: CanonicalContext): TransactionCreateToolInput {
    return {
      type: 'TRANSFER',
      amount: ctx.amount,
      walletReference: '',
      toWalletReference: ctx.toWalletReference ?? '',
      ...(ctx.date ? { date: ctx.date } : {}),
      ...(ctx.description !== undefined ? { description: ctx.description } : {}),
    } as TransactionCreateToolInput;
  }

  async function rejectTransferWalletNotFound(
    turn: { conversationId: string; turnId: string },
    executionId: string,
    correlationId: string,
    startedAt: number,
    role: 'source' | 'destination',
    transaction?: TxClient,
  ): Promise<AssistantApplicationResult> {
    const message = role === 'source'
      ? 'Wallet sumber transfer tidak ditemukan atau tidak dapat digunakan. Sebutkan nama wallet aktif yang lain.'
      : 'Wallet tujuan transfer tidak ditemukan atau tidak dapat digunakan. Sebutkan nama wallet aktif yang lain.';
    await deps.conversations.finalize({
      executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
      assistantContent: message, assistantSource: 'DETERMINISTIC_RENDERER',
      durationMs: Date.now() - startedAt,
      outputSummary: { operation: 'transaction.create', transferWalletResolution: `${role}_not_found` },
    }, { transaction });
    return { captureField: role === 'source' ? 'SOURCE_WALLET' : 'DESTINATION_WALLET', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' as const }, correlationId, ...turn } };
  }

  async function executeTransferCreate(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    transactionInput: TransactionCreateToolInput,
  ): Promise<AssistantApplicationResult> {
    // Source accepts either a reference (the model's only path — resolved like
    // any other wallet reference) or a direct walletId (deterministic callers
    // only — never the model, since the tool contract never offers that key).
    // Destination is always a reference: toWalletId is never an accepted
    // tool-input key (see tools.ts) — the model, and any deterministic caller
    // reconstructing input, must always go through toWalletReference.
    const directSourceId = (transactionInput as { walletId?: string }).walletId;
    const sourceRef = (transactionInput as { walletReference?: string }).walletReference;
    const destRef = (transactionInput as { toWalletReference?: string }).toWalletReference;
    if (!destRef) {
      throw AssistantError.invalidInput('transaction.create', 'toWalletReference is required for TRANSFER');
    }
    const sourceOutcome: WalletResolutionOutcome = directSourceId
      ? { kind: 'resolved', data: { internalId: directSourceId, displayLabel: directSourceId } }
      : sourceRef
        ? await resolveTransferWallet(userId, sourceRef)
        : (() => { throw AssistantError.invalidInput('transaction.create', 'walletId or walletReference is required for TRANSFER'); })();
    const destOutcome = await resolveTransferWallet(userId, destRef);
    return settleTransferWallets(userId, correlationId, turn, executionId, startedAt, transactionInput, sourceOutcome, destOutcome);
  }

  async function settleTransferWallets(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    transactionInput: TransactionCreateToolInput,
    sourceOutcome: WalletResolutionOutcome,
    destOutcome: WalletResolutionOutcome,
    parentClarificationId?: string,
    transaction?: TxClient,
  ): Promise<AssistantApplicationResult> {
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

  async function continueTransferChain(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    ctx: CanonicalContext,
    result: { selectedCandidateId: string; selectedDisplayLabel: string; clarificationId: string },
    transaction: TxClient,
  ): Promise<AssistantApplicationResult> {
    const selected: ResolvedWallet = { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel };
    const role = ctx.pendingWalletRole ?? 'wallet';
    const sourceData: ResolvedWallet | undefined = role === 'wallet' ? selected : (ctx.wallet ? { internalId: ctx.wallet.internalId, displayLabel: ctx.wallet.displayLabel } : undefined);
    const destData: ResolvedWallet | undefined = role === 'toWallet' ? selected : (ctx.toWallet ? { internalId: ctx.toWallet.internalId, displayLabel: ctx.toWallet.displayLabel } : undefined);
    const txInput = buildTransferTransactionInput(ctx);

    if (!sourceData) {
      throw AssistantError.invalidInput('transaction.create', 'transfer source wallet is missing');
    }

    if (!destData) {
      // Source was the ambiguous side; destination still needs resolving from the
      // original reference text, carried forward as ctx.toWalletReference.
      const destRef = ctx.toWalletReference ?? '';
      const destOutcome = destRef ? await resolveTransferWallet(userId, destRef, transaction) : { kind: 'not_found' as const };
      return settleTransferWallets(
        userId, correlationId, turn, executionId, startedAt, txInput,
        { kind: 'resolved', data: sourceData }, destOutcome, result.clarificationId, transaction,
      );
    }

    return finalizeTransferDraft(userId, correlationId, turn, executionId, startedAt, txInput, sourceData, destData, transaction);
  }

  async function finalizeTransferDraft(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    transactionInput: TransactionCreateToolInput,
    sourceData: ResolvedWallet,
    destData: ResolvedWallet,
    transaction?: TxClient,
  ): Promise<AssistantApplicationResult> {
    if (!deps.financialDrafts) throw new Error('Financial draft service is not configured');

    if (sourceData.internalId === destData.internalId) {
      const message = 'Wallet asal dan tujuan transfer tidak boleh sama. Sebutkan dua wallet yang berbeda.';
      await deps.conversations.finalize({
        executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'CLARIFICATION_REQUIRED',
        assistantContent: message, assistantSource: 'DETERMINISTIC_RENDERER',
        durationMs: Date.now() - startedAt,
        outputSummary: { operation: 'transaction.create', transferWalletResolution: 'same_wallet' },
      }, { transaction });
      return { captureField: 'DESTINATION_WALLET', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' as const }, correlationId, ...turn } };
    }

    const transactionDate = transactionInput.date || formatReportingDate(new Date(), reportingConfig.timezone);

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
    } catch (error) {
      if (transaction) {
        // Inside the caller's transaction (the select/claim flow): propagate so the
        // whole transaction — including the clarification claim — rolls back.
        throw error;
      }
      const operational = error instanceof AssistantError ? error : { message: 'Assistant draft preparation failed', statusCode: 500, code: 'ASSISTANT_DRAFT_PREPARATION_FAILED' };
      await deps.conversations.finalize({
        executionId, ...turn, status: 'FAILED', turnStatus: 'FAILED',
        assistantContent: operational.message, assistantSource: 'SAFE_ERROR',
        durationMs: Date.now() - startedAt, safeErrorCode: operational.code,
      }).catch(() => undefined);
      return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, correlationId, ...turn } };
    }
  }

  // ---- Finalize transaction draft -------------------------------------------

  async function finalizeTransactionDraft(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    transactionInput: TransactionCreateToolInput,
    walletData?: ResolvedWallet,
    merchantData?: ResolvedMerchant,
    categoryData?: ResolvedCategory,
    transaction?: TxClient,
  ): Promise<AssistantApplicationResult> {
    if (!deps.financialDrafts) throw new Error('Financial draft service is not configured');

    const walletId = walletData?.internalId ?? (transactionInput as TransactionCreateInput).walletId;
    // An omitted date is today in the reporting timezone — never a question.
    const transactionDate = transactionInput.date || formatReportingDate(new Date(), reportingConfig.timezone);
    const providedCategoryId = categoryData?.internalId || (transactionInput as { categoryId?: string }).categoryId;
    const categoryId = providedCategoryId || await inferCategoryId(
      userId,
      transactionInput.type as 'INCOME' | 'EXPENSE',
      (transactionInput as { categoryReference?: string }).categoryReference ?? transactionInput.description,
      transaction,
    );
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
      return { captureField: 'CATEGORY', httpStatus: 200, response: { status: 'clarification_required', message, data: { kind: 'provider_text' as const }, correlationId, ...turn } };
    }
    if (!walletId) {
      throw AssistantError.invalidInput('transaction.create', 'wallet is required before drafting');
    }
    const draftInput: TransactionCreateInput & { walletId: string; categoryId: string; date: string } = {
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
    } catch (error) {
      if (transaction) {
        // Inside the caller's transaction (the select/claim flow): propagate
        // so the whole transaction — including the clarification claim —
        // rolls back. The caller's own catch records the failure once,
        // after rollback, against a fresh connection.
        throw error;
      }
      const operational = error instanceof AssistantError ? error : { message: 'Assistant draft preparation failed', statusCode: 500, code: 'ASSISTANT_DRAFT_PREPARATION_FAILED' };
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
  async function lockActiveConversation(tx: TxClient, conversationId: string): Promise<void> {
    const status = await lockConversation(tx, conversationId);
    if (status === undefined) throw AssistantError.conversationNotFound();
    if (status === 'ARCHIVED') throw AssistantError.conversationArchived();
    if (status !== 'ACTIVE') throw AssistantError.conversationNotContinuable();
  }

  const detailOf = (error: object) => (error instanceof AssistantError && error.detail ? { detail: error.detail } : {});

  async function selectClarification(
    userId: string,
    correlationId: string,
    token: string,
    conversationId: string,
    clarificationId?: string,
  ): Promise<AssistantApplicationResult> {
    if (!deps.clarification) throw new Error('Clarification service is not configured');
    if (!deps.financialDrafts) throw new Error('Financial draft service is not configured');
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

        const walletData: ResolvedWallet | undefined = result.entityType === 'wallet'
          ? { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel }
          : (ctx.wallet ? { internalId: ctx.wallet.internalId, displayLabel: ctx.wallet.displayLabel } : undefined);
        const merchantData: ResolvedMerchant | undefined = result.entityType === 'merchant'
          ? { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel }
          : (ctx.merchant ? { internalId: ctx.merchant.internalId, displayLabel: ctx.merchant.displayLabel } : undefined);
        const categoryData: ResolvedCategory | undefined = result.entityType === 'category'
          ? { internalId: result.selectedCandidateId, displayLabel: result.selectedDisplayLabel, categoryType: ctx.type }
          : undefined;

        const txInput = buildTransactionInput(ctx, walletData);
        const nextEntity: EntityKind | null = result.entityType === 'wallet' ? 'merchant'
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
                resolution: mr as Extract<EntityResolutionResult, { kind: 'ambiguous' }>,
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
    } catch (error) {
      // P2028: the whole continuation rolled back, so the clarification is still PENDING and its token reusable.
      const operational = error instanceof AssistantError ? error : isTransactionTimeout(error, 'clarification.select') ? AssistantError.transactionTimeout() : { message: 'Clarification selection failed', statusCode: 500, code: 'ASSISTANT_CLARIFICATION_FAILED' };
      await deps.conversations.finalize({
        executionId, ...turn, status: 'FAILED', turnStatus: 'FAILED',
        assistantContent: operational.message, assistantSource: 'SAFE_ERROR',
        durationMs: Date.now() - startedAt, safeErrorCode: operational.code,
      }).catch(() => undefined);
      return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, ...detailOf(operational), correlationId, ...turn } };
    }
  }

  async function submitGuidedClarification(
    userId: string,
    correlationId: string,
    fields: Record<string, unknown>,
    conversationId: string,
    clarificationId: string,
  ): Promise<AssistantApplicationResult> {
    if (!deps.clarification) throw new Error('Clarification service is not configured');
    if (!deps.financialDrafts) throw new Error('Financial draft service is not configured');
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
        throw AssistantError.invalidInput('clarification.guided_submit', 'date must be a valid YYYY-MM-DD day');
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
          throw AssistantError.invalidInput('clarification.guided_submit', 'date must be a valid YYYY-MM-DD day');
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
        } as TransactionCreateToolInput;
        return continueToCategory(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, result.clarificationId, tx);
      });
    } catch (error) {
      const operational = error instanceof AssistantError ? error : isTransactionTimeout(error, 'clarification.guided_submit') ? AssistantError.transactionTimeout() : { message: 'Guided clarification submission failed', statusCode: 500, code: 'ASSISTANT_CLARIFICATION_FAILED' };
      await deps.conversations.finalize({
        executionId, ...turn, status: 'FAILED', turnStatus: 'FAILED',
        assistantContent: operational.message, assistantSource: 'SAFE_ERROR',
        durationMs: Date.now() - startedAt, safeErrorCode: operational.code,
      }).catch(() => undefined);
      return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, ...detailOf(operational), correlationId, ...turn } };
    }
  }

  // ---- Continue to category after merchant resolution -----------------------

  async function continueToCategory(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    txInput: TransactionCreateToolInput,
    walletData?: ResolvedWallet,
    merchantData?: ResolvedMerchant,
    parentClarificationId?: string,
    transaction?: TxClient,
  ): Promise<AssistantApplicationResult> {
    // Only resolve category if categoryReference is explicitly provided.
    // Otherwise, use the direct categoryId from the input context.
    const categoryRef = (txInput as { categoryReference?: string }).categoryReference;
    if (categoryRef) {
      const cr = await resolveEntity(userId, 'category', categoryRef, txInput.type as 'INCOME' | 'EXPENSE', transaction);
      if (cr.kind === 'ambiguous') {
        const projection = await createEntityClarification({
          userId, conversationId: turn.conversationId, turnId: turn.turnId,
          executionId, entityType: 'category',
          trustedContext: buildCanonicalContext(txInput, walletData, merchantData),
          resolution: cr as Extract<EntityResolutionResult, { kind: 'ambiguous' }>,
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
        return finalizeTransactionDraft(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData,
          { internalId: cr.entity.internalId, displayLabel: cr.displayLabel, categoryType: txInput.type }, transaction);
      }
      // not_found: fall through — the draft infers a category from the same hint
    }
    // No category reference: use direct categoryId from input → draft
    return finalizeTransactionDraft(userId, correlationId, turn, executionId, startedAt, txInput, walletData, merchantData, undefined, transaction);
  }

  // ---- Helper: reconstruct TransactionCreateToolInput from context ----------

  function buildTransactionInput(
    ctx: CanonicalContext,
    walletData?: ResolvedWallet,
  ): TransactionCreateToolInput {
    const base = {
      type: ctx.type,
      amount: ctx.amount,
      date: ctx.date,
      ...(ctx.description ? { description: ctx.description } : {}),
      ...(ctx.merchantReference ? { merchantReference: ctx.merchantReference } : {}),
      ...(ctx.categoryReference ? { categoryReference: ctx.categoryReference } : {}),
    };
    if (walletData) {
      return { ...base, walletId: walletData.internalId, categoryId: ctx.category?.internalId ?? '' } as TransactionCreateInput;
    }
    return {
      ...base,
      walletReference: '',
      categoryId: ctx.category?.internalId ?? '',
    } as TransactionCreateReferenceInput;
  }

  // ---- Cancel clarification -------------------------------------------------

  async function cancelClarification(
    userId: string,
    correlationId: string,
    clarificationId: string,
    conversationId: string,
  ): Promise<AssistantApplicationResult> {
    if (!deps.clarification) throw new Error('Clarification service is not configured');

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
    } catch (error) {
      const operational = error instanceof AssistantError ? error : { message: 'Clarification cancellation failed', statusCode: 500, code: 'ASSISTANT_CLARIFICATION_FAILED' };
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

  async function getAssistantState(userId: string, conversationId: string) {
    if (!deps.clarification) return {};
    return deps.clarification.getAssistantState(userId, conversationId);
  }

  // ---- Analytics flow (unchanged) -------------------------------------------

  async function executeAnalytics(
    userId: string,
    correlationId: string,
    turn: { conversationId: string; turnId: string },
    executionId: string,
    startedAt: number,
    toolId: string,
    validatedInput: { month: string },
  ): Promise<AssistantApplicationResult> {
    let result: Awaited<ReturnType<typeof executeTool>>;
    try {
      result = await executeTool(toolId, validatedInput, { userId, correlationId, ...turn, timestamp: new Date() }, deps.toolRegistry, deps.handlerRegistry);
    } catch (error) {
      const operational = error instanceof AssistantError ? error : { message: 'Assistant execution failed', statusCode: 500, code: 'ASSISTANT_EXECUTION_FAILED' };
      const status = operational.code === 'ASSISTANT_EXECUTION_TIMEOUT' ? 'TIMED_OUT'
        : operational.code === 'ASSISTANT_POLICY_DENIED' || operational.code === 'ASSISTANT_TOOL_DISABLED' ? 'DENIED'
        : 'FAILED';
      await deps.conversations.finalize({ executionId, ...turn, status, turnStatus: 'FAILED', assistantContent: operational.message, assistantSource: 'SAFE_ERROR', durationMs: Date.now() - startedAt, safeErrorCode: operational.code }).catch(() => undefined);
      return { httpStatus: operational.statusCode, response: { status: 'error', code: operational.code, message: operational.message, correlationId, ...turn } };
    }
    const renderedText = assertAssistantMessageLength(renderMonthlySpendingSummary(result.output as never));
    try {
      await deps.conversations.finalize({ executionId, ...turn, status: 'SUCCEEDED', turnStatus: 'SUCCEEDED', assistantContent: renderedText, assistantSource: 'DETERMINISTIC_RENDERER', durationMs: result.durationMs, outputSummary: monthlySummaryOutputForAudit(result.output as never) });
    } catch (error) {
      logger.error('assistant_finalization_failed', { correlationId, conversationId: turn.conversationId, turnId: turn.turnId });
      throw error;
    }
    return { httpStatus: 200, response: { status: 'success', renderedText, data: result.output, correlationId, ...turn } };
  }

  // Capture events fire here, after runInTransaction has committed — never inside it.
  async function selectClarificationWithCapture(...args: Parameters<typeof selectClarification>): Promise<AssistantApplicationResult> {
    const result = await selectClarification(...args);
    await emitForResult(deps.captureEvents, result, 'AFTER_CLARIFICATION', args[4]);
    return result;
  }

  async function submitGuidedClarificationWithCapture(...args: Parameters<typeof submitGuidedClarification>): Promise<AssistantApplicationResult> {
    const result = await submitGuidedClarification(...args);
    await emitForResult(deps.captureEvents, result, 'AFTER_CLARIFICATION', args[4]);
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

export type AssistantApplicationService = ReturnType<typeof createAssistantApplicationService>;

// ---- Render helpers ----------------------------------------------------------

function renderEntityClarificationPrompt(
  entityType: 'wallet' | 'merchant' | 'category',
  resolution: Extract<EntityResolutionResult, { kind: 'ambiguous' }>,
  transfer?: TransferWalletClarification,
): string {
  const label = entityType === 'wallet' ? 'Wallet' : entityType === 'merchant' ? 'Pedagang' : 'Kategori';
  // Phase 38: a TRANSFER wallet question names its slot, and the destination
  // question shows the already chosen source first.
  const lead = transfer?.field === 'SOURCE_WALLET'
    ? 'Dari wallet mana?'
    : transfer
      ? `${transfer.sourceWalletLabel ? `Dari: ${transfer.sourceWalletLabel}. ` : ''}Ke wallet mana?`
      : `${label} yang dimaksud belum jelas.`;
  const options = resolution.options
    .map((opt) =>
      opt.discriminator
        ? `${opt.displayLabel} (${opt.discriminator})`
        : opt.displayLabel,
    )
    .join(', ');
  return `${lead} Pilih salah satu: ${options}.`;
}

function renderWalletNotFound(
  resolution: Extract<EntityResolutionResult, { kind: 'not_found' }>,
): string {
  return 'Wallet tersebut tidak ditemukan atau tidak dapat digunakan. Sebutkan nama wallet aktif yang lain.';
}

function renderCategoryNotFound(): string {
  return 'Kategori tidak ditemukan. Silakan mulai ulang pembuatan transaksi dengan kategori yang valid.';
}

function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}
