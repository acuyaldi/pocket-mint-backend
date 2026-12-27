import { randomUUID } from 'crypto';
import prisma from '../lib/prisma';
import { telegramConfig, channelWorkerConfig } from '../config';
import { createChannelLinkTokenService } from './linkToken.service';
import { createChannelConnectionService } from './connection.service';
import { createTelegramClient } from '../telegram/client';
import { assistantProviderRuntime } from '../assistant/bootstrap';
import { createInboundWorker } from './workers/inbound.worker';
import { createOutboundWorker } from './workers/outbound.worker';
import { createWorkerWakeSignal } from './workers/loop';

export const channelInboundWakeSignal = createWorkerWakeSignal();
export const channelOutboundWakeSignal = createWorkerWakeSignal();

export const channelLinkTokenService = createChannelLinkTokenService(prisma);
export const channelConnectionService = createChannelConnectionService(prisma);

/** One process-unique lease-owner id, stable for the process lifetime (used as `leaseOwner`, not an authorization credential). */
const workerOwnerId = randomUUID();
const telegramClient = telegramConfig.enabled ? createTelegramClient({ botToken: telegramConfig.botToken! }) : undefined;

export const channelInboundWorker = telegramClient
  ? createInboundWorker({
    db: prisma,
    connections: channelConnectionService,
    linkTokens: channelLinkTokenService,
    assistantProviderRuntime,
    telegramClient,
    onOutboundQueued: () => channelOutboundWakeSignal.wake(),
    config: channelWorkerConfig,
    owner: workerOwnerId,
  })
  : undefined;

export const channelOutboundWorker = telegramClient
  ? createOutboundWorker({
    db: prisma,
    client: telegramClient,
    config: channelWorkerConfig,
    owner: workerOwnerId,
  })
  : undefined;
