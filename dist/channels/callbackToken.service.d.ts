import type { Prisma, PrismaClient } from '../generated/prisma/client';
export declare const CALLBACK_TOKEN_TTL_MS: number;
export type ChannelCallbackInteractionType = 'CLARIFICATION_SELECT' | 'CLARIFICATION_CANCEL' | 'DRAFT_CONFIRM' | 'DRAFT_CANCEL' | 'DRAFT_EDIT_AMOUNT' | 'DRAFT_EDIT_WALLET' | 'DRAFT_SELECT_WALLET' | 'DRAFT_RESUME_REVIEW';
export interface CreateCallbackTokenInput {
    readonly connectionId: string;
    readonly conversationId: string;
    readonly interactionType: ChannelCallbackInteractionType;
    readonly clarificationRequestId?: string;
    readonly clarificationOptionId?: string;
    readonly financialDraftId?: string;
    readonly draftRevision?: number;
    /** Server-side-only; never returned alongside the plaintext token. */
    readonly actionSecret?: string;
}
/** Creates a token row and returns its plaintext once for Telegram callback_data. */
export declare function createCallbackToken(db: PrismaClient, input: CreateCallbackTokenInput): Promise<{
    id: string;
    token: string;
}>;
/** Persist a whole keyboard atomically, returning opaque handles in input order. */
export declare function createCallbackTokens(db: PrismaClient, inputs: readonly CreateCallbackTokenInput[]): Promise<string[]>;
/** Digest lookup only — the raw callback_data handle is never trusted as anything but a lookup key. */
export declare function findCallbackTokenByRaw(db: PrismaClient, rawToken: string): Prisma.Prisma__ChannelCallbackTokenClient<{
    provider: import("@/generated/prisma").$Enums.ChannelProvider;
    interactionType: import("@/generated/prisma").$Enums.ChannelCallbackInteractionType;
    conversationId: string;
    id: string;
    createdAt: Date;
    updatedAt: Date;
    status: import("@/generated/prisma").$Enums.ChannelCallbackTokenStatus;
    expiresAt: Date;
    consumedAt: Date | null;
    tokenDigest: string;
    connectionId: string;
    clarificationRequestId: string | null;
    clarificationOptionId: string | null;
    financialDraftId: string | null;
    draftRevision: number | null;
    actionSecret: string | null;
} | null, null, import("@/generated/prisma/runtime/client").DefaultArgs, Prisma.PrismaClientOptions>;
/**
 * Atomic one-time claim — the actual concurrency guard between two
 * independent button presses on the same token (mirrors ClarificationRequest's
 * PENDING->CONSUMED conditional update). Clears `actionSecret` on success.
 */
export declare function claimCallbackToken(db: PrismaClient, id: string): Promise<boolean>;
/** Lazy terminalization on read, mirroring ClarificationRequest's expiry-on-read pattern. */
export declare function expireCallbackToken(db: PrismaClient, id: string): Promise<void>;
export declare function staleCallbackToken(db: PrismaClient, id: string): Promise<void>;
