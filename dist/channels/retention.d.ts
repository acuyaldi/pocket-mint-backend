import type { PrismaClient } from '../generated/prisma/client';
/**
 * Periodic channel retention cleanup, run separately from delivery. Only
 * deletes SUCCEEDED/terminal rows past their window.
 */
export declare function cleanupChannelRecords(db: PrismaClient, retentionDays: number): Promise<void>;
