import { type PrismaClient } from '../../generated/prisma/client';
import type { ChannelConnectionService } from '../connection.service';
import type { ChannelLinkTokenService } from '../linkToken.service';
import { type AssistantProviderRuntime } from '../../assistant/provider-runtime';
import { type ClaimedInboundJob } from './claim';
import type { ChannelWorkerConfig } from '../workerConfig';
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
/**
 * Exported for direct unit testing — pollOnce composes this with the raw-SQL claim step.
 * The single Telegram entry point: every Assistant service call below emits its
 * capture events (Phase 35.1) labelled TELEGRAM.
 */
export declare function processJob(deps: InboundWorkerDeps, job: ClaimedInboundJob, correlationId: string): Promise<void>;
export declare function createInboundWorker(deps: InboundWorkerDeps): {
    pollOnce: () => Promise<number>;
};
