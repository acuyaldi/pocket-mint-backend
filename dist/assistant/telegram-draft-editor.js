"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createTelegramDraftEditor = createTelegramDraftEditor;
const client_1 = require("../generated/prisma/client");
const config_1 = require("../config");
const reportingTime_1 = require("../domain/reportingTime");
const financial_1 = require("../utils/financial");
const conversation_service_1 = require("./conversation.service");
const errors_1 = require("./errors");
const financial_draft_1 = require("./financial-draft");
const tools_1 = require("./tools");
function createTelegramDraftEditor(db, clock, emit) {
    function pending(scope, client = db, now = clock()) {
        return client.assistantFinancialDraft.findFirst({
            where: {
                userId: scope.userId, conversationId: scope.conversationId,
                channelEditConnectionId: scope.connectionId, channelEditField: { not: null },
                status: 'PENDING_CONFIRMATION', expiresAt: { gt: now },
            },
            select: { id: true, revision: true, channelEditField: true },
        });
    }
    async function edit(scope, draftId, revision, action) {
        const result = await db.$transaction(async (tx) => {
            // Share the confirmation/cancellation lock. Each old keyboard is bound
            // to the exact revision it showed, even if Telegram retries its callback.
            await tx.$queryRaw(client_1.Prisma.sql `SELECT pg_advisory_xact_lock(hashtextextended(${draftId}, 0))::text AS "lock"`);
            const draft = await tx.assistantFinancialDraft.findFirst({
                where: { id: draftId, userId: scope.userId, conversationId: scope.conversationId },
            });
            if (!draft)
                throw errors_1.AssistantError.draftNotFound();
            if (await (0, conversation_service_1.lockConversation)(tx, scope.conversationId) !== 'ACTIVE')
                throw errors_1.AssistantError.conversationArchived();
            const connection = await tx.channelConnection.findFirst({
                where: { id: scope.connectionId, userId: scope.userId, conversationId: scope.conversationId, status: 'ACTIVE' },
                select: { id: true },
            });
            if (!connection)
                throw errors_1.AssistantError.draftNotFound();
            const now = clock();
            if (draft.status !== 'PENDING_CONFIRMATION')
                throw errors_1.AssistantError.draftConflict(draft.status);
            if (draft.expiresAt <= now)
                throw errors_1.AssistantError.draftConflict('EXPIRED');
            if (draft.revision !== revision)
                throw errors_1.AssistantError.draftConflict('STALE_REVISION');
            if (draft.transactionType === 'TRANSFER')
                throw errors_1.AssistantError.invalidInput('transaction.create', 'Edit transfer tersedia di web.');
            const data = {
                revision: { increment: 1 }, channelEditField: null, channelEditConnectionId: null,
            };
            const walletWhere = {
                userId: scope.userId, isArchived: false,
                type: draft.transactionType === 'INCOME' ? { in: [...financial_1.ASSET_WALLET_TYPES] } : { not: 'LOAN' },
            };
            const walletSelect = { id: true, name: true, type: true };
            let changed;
            if (action.kind === 'start') {
                if (await pending(scope, tx, now)) {
                    throw errors_1.AssistantError.invalidInput('transaction.create', 'Selesaikan atau batalkan koreksi yang sedang terbuka dulu.');
                }
                data.channelEditField = action.field;
                data.channelEditConnectionId = scope.connectionId;
            }
            else {
                if (draft.channelEditConnectionId !== scope.connectionId || !draft.channelEditField) {
                    throw errors_1.AssistantError.draftConflict('STALE_REVISION');
                }
                if (action.kind === 'amount') {
                    if (draft.channelEditField !== 'AMOUNT')
                        throw errors_1.AssistantError.draftConflict('STALE_REVISION');
                    tools_1.transactionCreate.validateInput({ type: draft.transactionType, amount: action.amount, walletId: draft.walletId });
                    data.amount = new client_1.Prisma.Decimal(action.amount);
                    if (!draft.amount.equals(action.amount))
                        changed = 'AMOUNT';
                }
                else if (action.kind === 'wallet' || action.kind === 'walletName') {
                    if (draft.channelEditField !== 'WALLET')
                        throw errors_1.AssistantError.draftConflict('STALE_REVISION');
                    const match = action.kind === 'wallet' ? { id: action.walletId } : { name: { equals: action.name, mode: 'insensitive' } };
                    const wallets = await tx.wallet.findMany({
                        where: { ...walletWhere, ...match }, select: walletSelect, take: 2,
                    });
                    if (wallets.length !== 1)
                        throw errors_1.AssistantError.invalidInput('transaction.create', 'Pilih dompet aktif yang sesuai atau ketik nama lengkapnya.');
                    data.walletId = wallets[0].id;
                    if (draft.walletId !== wallets[0].id)
                        changed = 'WALLET';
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
            const text = (0, financial_draft_1.renderTransactionDraftPreview)({
                type: draft.transactionType, amount: updated.amount.toFixed(2), walletId: updated.walletId,
                date: (0, reportingTime_1.formatReportingDate)(updated.transactionDate, config_1.reportingConfig.timezone),
                description: updated.description ?? undefined,
            }, wallet?.name ?? 'Dompet tidak tersedia', category?.name ?? 'Kategori tidak tersedia');
            return { ...base, text, changed };
        }, { maxWait: 5000, timeout: 15000 });
        const { changed, ...view } = result;
        if (changed)
            await emit({ type: 'DRAFT_EDITED', entityId: draftId, fields: [changed] });
        return view;
    }
    return { pending, edit };
}
//# sourceMappingURL=telegram-draft-editor.js.map