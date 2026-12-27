import type { AssistantApplicationService, AssistantApplicationResult } from './application.service';
import type { AssistantConversationService } from './conversation.service';
import type { AssistantFinancialDraftService } from './financial-draft.service';
import { type AssistantModelProvider, type AssistantProviderUsage } from './provider-types';
import type { ToolRegistry } from './registry';
import { type CaptureEventEmitter } from './capture-events';
export type { DraftEditAction, DraftEditScope, EditedDraft } from './telegram-draft-editor';
export { recoverSingleExplicitIndonesianAmount } from './rupiah-amount-recovery';
export interface AssistantProviderAudit {
    begin(input: {
        userId: string;
        conversationId: string;
        correlationId: string;
        provider: string;
        model: string;
        inputBytes: number;
    }): Promise<string>;
    finalize(id: string, input: {
        status: 'PLAN_ACCEPTED' | 'CLARIFICATION' | 'UNSUPPORTED' | 'FAILED';
        turnId?: string;
        durationMs: number;
        outputBytes?: number;
        finishClassification?: string;
        safeErrorCode?: string;
        usage?: AssistantProviderUsage;
    }): Promise<void>;
}
export interface AssistantProviderMessageInput {
    readonly conversationId?: string;
    readonly message: string;
    readonly locale?: string;
}
export interface AssistantProviderRuntimeResult {
    readonly httpStatus: number;
    readonly response: AssistantApplicationResult['response'] | {
        readonly status: 'unsupported';
        readonly message: string;
        readonly correlationId: string;
        readonly conversationId: string;
        readonly turnId: string;
    };
    /** Present only when the caller supplied an Idempotency-Key (Phase 27). Log-only — never sent to the client. */
    readonly idempotencyOutcome?: 'new' | 'replay';
}
interface RuntimeDependencies {
    application: AssistantApplicationService;
    conversations: AssistantConversationService;
    financialDrafts: AssistantFinancialDraftService;
    provider: AssistantModelProvider;
    audit: AssistantProviderAudit;
    toolRegistry: ToolRegistry;
    timeoutMs: number;
    captureEvents?: CaptureEventEmitter;
}
export declare function createAssistantProviderRuntime(deps: RuntimeDependencies): {
    sendMessage: (userId: string, correlationId: string, input: AssistantProviderMessageInput, idempotencyKey?: string) => Promise<AssistantProviderRuntimeResult>;
    selectClarification: (userId: string, correlationId: string, token: string, conversationId: string, clarificationId?: string) => Promise<AssistantApplicationResult>;
    cancelClarification: (userId: string, correlationId: string, clarificationId: string, conversationId: string) => Promise<AssistantApplicationResult>;
    confirmDraft: (userId: string, draftId: string, idempotencyKey: string, correlationId: string, revision?: number) => Promise<{
        idempotencyOutcome: "replay";
        draftId: string;
        status: "COMMITTED";
        transactionId: string;
        conversationId: string;
        readonly error?: undefined;
        turnId?: undefined;
        renderedText?: undefined;
    } | {
        draftId: string;
        status: "COMMITTED";
        transactionId: string;
        conversationId: string;
        turnId: string;
        renderedText: string;
        idempotencyOutcome: "new";
        readonly error?: undefined;
    }>;
    cancelDraft: (userId: string, draftId: string, correlationId: string, revision?: number) => Promise<{
        turnId?: string | undefined;
        draftId: string;
        status: "CANCELLED";
        conversationId: string;
    } | {
        draftId: string;
        status: "EXPIRED";
        conversationId: string;
    }>;
    getAssistantState: (userId: string, conversationId: string) => Promise<import("./clarification.types").AssistantStateProjection>;
    findTelegramDraftEdit: (scope: import("./telegram-draft-editor").DraftEditScope, client?: import("@/generated/prisma").Prisma.TransactionClient | undefined, now?: Date | undefined) => import("@/generated/prisma").Prisma.Prisma__AssistantFinancialDraftClient<{
        id: string;
        revision: number;
        channelEditField: import("@/generated/prisma").$Enums.ChannelDraftEditField | null;
    } | null, null, import("@/generated/prisma/runtime/client").DefaultArgs, import("@/generated/prisma").Prisma.PrismaClientOptions>;
    editTelegramDraft: (scope: import("./telegram-draft-editor").DraftEditScope, draftId: string, revision: number, action: import("./telegram-draft-editor").DraftEditAction) => Promise<import("./telegram-draft-editor").EditedDraft>;
};
export type AssistantProviderRuntime = ReturnType<typeof createAssistantProviderRuntime>;
