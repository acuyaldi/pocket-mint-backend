import { Prisma, type PrismaClient } from '../generated/prisma/client';
import type { CaptureEventEmitter } from './capture-events';
export interface DraftEditScope {
    userId: string;
    connectionId: string;
    conversationId: string;
}
export type DraftEditAction = {
    kind: 'start';
    field: 'AMOUNT' | 'WALLET';
} | {
    kind: 'amount';
    amount: string;
} | {
    kind: 'wallet';
    walletId: string;
} | {
    kind: 'walletName';
    name: string;
} | {
    kind: 'resume';
};
export interface EditedDraft {
    draftId: string;
    revision: number;
    field: 'AMOUNT' | 'WALLET' | null;
    text: string;
    wallets?: {
        id: string;
        name: string;
        type: string;
    }[];
}
export declare function createTelegramDraftEditor(db: PrismaClient, clock: () => Date, emit: CaptureEventEmitter): {
    pending: (scope: DraftEditScope, client?: Prisma.TransactionClient, now?: Date) => Prisma.Prisma__AssistantFinancialDraftClient<{
        id: string;
        revision: number;
        channelEditField: import("@/generated/prisma").$Enums.ChannelDraftEditField | null;
    } | null, null, import("@/generated/prisma/runtime/client").DefaultArgs, Prisma.PrismaClientOptions>;
    edit: (scope: DraftEditScope, draftId: string, revision: number, action: DraftEditAction) => Promise<EditedDraft>;
};
