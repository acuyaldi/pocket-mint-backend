import { Prisma, type PrismaClient } from '../generated/prisma/client';
import { reportingConfig } from '../config';
import { formatReportingDate } from '../domain/reportingTime';
import { ASSET_WALLET_TYPES } from '../utils/financial';
import { lockConversation } from './conversation.service';
import { AssistantError } from './errors';
import { renderTransactionDraftPreview } from './financial-draft';
import { transactionCreate } from './tools';
import type { CaptureEventEmitter } from './capture-events';

export interface DraftEditScope {
  userId: string;
  connectionId: string;
  conversationId: string;
}

export type DraftEditAction =
  | { kind: 'start'; field: 'AMOUNT' | 'WALLET' }
  | { kind: 'amount'; amount: string }
  | { kind: 'wallet'; walletId: string }
  | { kind: 'walletName'; name: string }
  | { kind: 'resume' };

export interface EditedDraft {
  draftId: string;
  revision: number;
  field: 'AMOUNT' | 'WALLET' | null;
  text: string;
  wallets?: { id: string; name: string; type: string }[];
}

export function createTelegramDraftEditor(db: PrismaClient, clock: () => Date, emit: CaptureEventEmitter) {
  function pending(scope: DraftEditScope, client: Prisma.TransactionClient = db, now = clock()) {
    return client.assistantFinancialDraft.findFirst({
      where: {
        userId: scope.userId, conversationId: scope.conversationId,
        channelEditConnectionId: scope.connectionId, channelEditField: { not: null },
        status: 'PENDING_CONFIRMATION', expiresAt: { gt: now },
      },
      select: { id: true, revision: true, channelEditField: true },
    });
  }

  async function edit(scope: DraftEditScope, draftId: string, revision: number, action: DraftEditAction): Promise<EditedDraft> {
    const result = await db.$transaction(async tx => {
      // Share the confirmation/cancellation lock. Each old keyboard is bound
      // to the exact revision it showed, even if Telegram retries its callback.
      await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${draftId}, 0))::text AS "lock"`);
      const draft = await tx.assistantFinancialDraft.findFirst({
        where: { id: draftId, userId: scope.userId, conversationId: scope.conversationId },
      });
      if (!draft) throw AssistantError.draftNotFound();
      if (await lockConversation(tx, scope.conversationId) !== 'ACTIVE') throw AssistantError.conversationArchived();
      const connection = await tx.channelConnection.findFirst({
        where: { id: scope.connectionId, userId: scope.userId, conversationId: scope.conversationId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!connection) throw AssistantError.draftNotFound();
      const now = clock();
      if (draft.status !== 'PENDING_CONFIRMATION') throw AssistantError.draftConflict(draft.status);
      if (draft.expiresAt <= now) throw AssistantError.draftConflict('EXPIRED');
      if (draft.revision !== revision) throw AssistantError.draftConflict('STALE_REVISION');
      if (draft.transactionType === 'TRANSFER') throw AssistantError.invalidInput('transaction.create', 'Edit transfer tersedia di web.');

      const data: Prisma.AssistantFinancialDraftUpdateInput = {
        revision: { increment: 1 }, channelEditField: null, channelEditConnectionId: null,
      };
      const walletWhere: Prisma.WalletWhereInput = {
        userId: scope.userId, isArchived: false,
        type: draft.transactionType === 'INCOME' ? { in: [...ASSET_WALLET_TYPES] } : { not: 'LOAN' },
      };
      const walletSelect = { id: true, name: true, type: true } as const;
      let changed: 'AMOUNT' | 'WALLET' | undefined;
      if (action.kind === 'start') {
        if (await pending(scope, tx, now)) {
          throw AssistantError.invalidInput('transaction.create', 'Selesaikan atau batalkan koreksi yang sedang terbuka dulu.');
        }
        data.channelEditField = action.field;
        data.channelEditConnectionId = scope.connectionId;
      } else {
        if (draft.channelEditConnectionId !== scope.connectionId || !draft.channelEditField) {
          throw AssistantError.draftConflict('STALE_REVISION');
        }
        if (action.kind === 'amount') {
          if (draft.channelEditField !== 'AMOUNT') throw AssistantError.draftConflict('STALE_REVISION');
          transactionCreate.validateInput({ type: draft.transactionType, amount: action.amount, walletId: draft.walletId });
          data.amount = new Prisma.Decimal(action.amount);
          if (!draft.amount.equals(action.amount)) changed = 'AMOUNT';
        } else if (action.kind === 'wallet' || action.kind === 'walletName') {
          if (draft.channelEditField !== 'WALLET') throw AssistantError.draftConflict('STALE_REVISION');
          const match = action.kind === 'wallet' ? { id: action.walletId } : { name: { equals: action.name, mode: 'insensitive' as const } };
          const wallets = await tx.wallet.findMany({
            where: { ...walletWhere, ...match }, select: walletSelect, take: 2,
          });
          if (wallets.length !== 1) throw AssistantError.invalidInput('transaction.create', 'Pilih dompet aktif yang sesuai atau ketik nama lengkapnya.');
          data.walletId = wallets[0].id;
          if (draft.walletId !== wallets[0].id) changed = 'WALLET';
        }
      }

      const updated = await tx.assistantFinancialDraft.update({ where: { id: draft.id }, data });
      const base = { draftId: updated.id, revision: updated.revision, field: updated.channelEditField };
      if (updated.channelEditField === 'AMOUNT') {
        return { ...base, text: 'Ketik nominal baru, misalnya 32 ribu. Untuk membatalkan koreksi, pilih Batal ubah.', changed };
      }
      if (updated.channelEditField === 'WALLET') {
        const wallets = await tx.wallet.findMany({
          where: walletWhere, select: walletSelect, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 24,
        });
        return { ...base, text: 'Pilih dompet baru atau ketik /dompet diikuti nama lengkap dompet.', wallets, changed };
      }
      const wallet = await tx.wallet.findFirst({
        where: { userId: scope.userId, id: updated.walletId }, select: { name: true },
      });
      const category = updated.categoryId ? await tx.category.findFirst({
        where: { userId: scope.userId, id: updated.categoryId }, select: { name: true },
      }) : null;
      const text = renderTransactionDraftPreview({
        type: draft.transactionType, amount: updated.amount.toFixed(2), walletId: updated.walletId,
        date: formatReportingDate(updated.transactionDate, reportingConfig.timezone),
        description: updated.description ?? undefined,
      }, wallet?.name ?? 'Dompet tidak tersedia', category?.name ?? 'Kategori tidak tersedia');
      return { ...base, text, changed };
    }, { maxWait: 5000, timeout: 15000 });
    const { changed, ...view } = result;
    if (changed) await emit({ type: 'DRAFT_EDITED', entityId: draftId, fields: [changed] });
    return view;
  }

  return { pending, edit };
}
