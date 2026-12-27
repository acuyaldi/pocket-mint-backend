import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createPrismaResources } from '../../src/lib/prismaFactory';
import { assertTestDatabaseUrl } from '../../src/lib/assertTestDatabaseUrl';
import { createChannelLinkTokenService } from '../../src/channels/linkToken.service';
import { createChannelConnectionService } from '../../src/channels/connection.service';
import { createAssistantConversationService } from '../../src/assistant/conversation.service';
import { createAssistantContextService } from '../../src/assistant/context.service';
import { createAssistantApplicationService } from '../../src/assistant/application.service';
import { createAssistantFinancialDraftService } from '../../src/assistant/financial-draft.service';
import { createClarificationService } from '../../src/assistant/clarification.service';
import { createTransactionService } from '../../src/services/transaction.service';
import { createAssistantProviderRuntime } from '../../src/assistant/provider-runtime';
import type { AssistantModelProvider } from '../../src/assistant/provider-types';
import { ToolRegistry } from '../../src/assistant/registry';
import { monthlySpendingSummary, transactionCreate } from '../../src/assistant/tools';
import { handleMonthlySpendingSummary } from '../../src/assistant/handlers/monthly-spending-summary.handler';
import {
  EntityResolverRegistry,
  createEntityResolutionService,
  createWalletResolver,
  createMerchantResolver,
  createCategoryResolver,
} from '../../src/assistant/entity-resolution';
import { createTelegramService } from '../../src/telegram/telegram.service';
import { createCallbackToken } from '../../src/channels/callbackToken.service';
import { processCallback } from '../../src/channels/interaction.service';
import { processJob, type InboundWorkerDeps } from '../../src/channels/workers/inbound.worker';
import { claimInboundJobs } from '../../src/channels/workers/claim';
import { processDelivery } from '../../src/channels/workers/outbound.worker';
import type { ChannelWorkerConfig } from '../../src/channels/workerConfig';

const url = process.env.TEST_DATABASE_URL;
if (url) assertTestDatabaseUrl(url);
const resources = url ? createPrismaResources(url, { max: 12 }) : undefined;
const users: string[] = [];
afterAll(() => resources?.close());
afterEach(async () => { if (resources && users.length) await resources.prisma.user.deleteMany({ where: { id: { in: users.splice(0) } } }); });

describe.skipIf(!url)('Telegram interactive callbacks (disposable PostgreSQL)', () => {
  const db = () => resources!.prisma;

  async function fixture(label: string) {
    const user = await db().user.create({ data: { email: `${label}-${Date.now()}-${Math.random()}@test.local`, name: label } });
    users.push(user.id);
    const wallet = await db().wallet.create({ data: { userId: user.id, name: 'Cash', type: 'CASH', balance: 100000 } });
    const category = await db().category.create({ data: { userId: user.id, name: 'Food', type: 'EXPENSE', icon: 'food', color: '#000000' } });
    return { user, wallet, category };
  }

  /** Links a fresh Telegram identity for the user via the real linking flow, and binds a real AssistantConversation to it (FK-satisfying, mirrors what the inbound worker does on the first turn). */
  async function linkedConnection(userId: string, externalUserId: string) {
    const linkTokens = createChannelLinkTokenService(db());
    const connections = createChannelConnectionService(db());
    const { token } = await linkTokens.createLinkToken(userId, 'TELEGRAM');
    await linkTokens.consumeLinkToken(token, 'TELEGRAM', externalUserId, `chat-${externalUserId}`);
    const connection = (await connections.getActiveConnection('TELEGRAM', externalUserId))!;
    const conversation = await db().assistantConversation.create({ data: { userId } });
    await connections.setCurrentConversation(connection.id, conversation.id);
    return { ...connection, conversationId: conversation.id };
  }

  function buildServices(generateStructuredResponse: AssistantModelProvider['generateStructuredResponse'] = async () => { throw new Error('not used'); }) {
    const conversations = createAssistantConversationService(db());
    const drafts = createAssistantFinancialDraftService(db(), createTransactionService(db()));
    const clarification = createClarificationService(db());
    const registry = new ToolRegistry();
    registry.register(monthlySpendingSummary);
    registry.register(transactionCreate);

    const entityResolverRegistry = new EntityResolverRegistry();
    entityResolverRegistry.register(createWalletResolver(db()));
    entityResolverRegistry.register(createMerchantResolver(db()));
    entityResolverRegistry.register(createCategoryResolver(db()));
    entityResolverRegistry.finalize();
    const entityResolution = createEntityResolutionService(entityResolverRegistry);

    const application = createAssistantApplicationService({
      conversations, contexts: createAssistantContextService(db()), toolRegistry: registry,
      handlerRegistry: new Map([[monthlySpendingSummary.id, handleMonthlySpendingSummary as never]]),
      financialDrafts: drafts, entityResolution, clarification,
    });

    const providerRuntime = createAssistantProviderRuntime({
      application, conversations, financialDrafts: drafts,
      provider: { kind: 'gemini', model: 'test', generateStructuredResponse },
      audit: { begin: async () => 'audit-1', finalize: async () => undefined },
      toolRegistry: registry, timeoutMs: 5000,
    });

    return { conversations, drafts, clarification, application, providerRuntime };
  }

  /** Creates a real turn+execution row so the draft's FK columns (originatingTurnId, originatingExecutionId) are satisfiable, then prepares the draft. */
  async function prepareDraft(
    services: ReturnType<typeof buildServices>,
    input: { userId: string; conversationId: string; walletId: string; categoryId: string; amount: string; description?: string },
  ) {
    const turn = await services.conversations.beginTurn({
      userId: input.userId, conversationId: input.conversationId, correlationId: 'corr-fixture',
      intent: 'transaction.create', locale: 'id-ID', content: 'fixture', source: 'USER_PROVIDED',
    });
    const executionId = await services.conversations.beginToolExecution({
      conversationId: turn.conversationId, turnId: turn.turnId, correlationId: 'corr-fixture',
      toolId: 'transaction.create', capability: 'transaction.create', riskLevel: 'HIGH', policyDecision: 'EXPLICIT',
    });
    return services.drafts.prepare({
      type: 'EXPENSE', amount: input.amount, walletId: input.walletId, categoryId: input.categoryId, date: '2026-07-24',
      description: input.description,
      userId: input.userId, conversationId: input.conversationId, turnId: turn.turnId, executionId,
    });
  }

  function workerConfig(): ChannelWorkerConfig {
    return { workersEnabled: true, inboundPollMs: 1, outboundPollMs: 1, batchSize: 10, leaseMs: 5000, maxAttemptsInbound: 5, maxAttemptsOutbound: 5, retentionDays: 7 };
  }

  function fakeTelegramClient() {
    return { answerCallbackQuery: async () => ({ ok: true as const }), sendMessage: async () => ({ ok: true as const }), sendTyping: async () => ({ ok: true as const }), editMessageText: async () => ({ ok: true as const }), editMessageReplyMarkup: async () => ({ ok: true as const }), setWebhook: async () => ({ ok: true as const }), deleteWebhook: async () => ({ ok: true as const }) };
  }

  let updateIdCounter = 0;
  const processSalt = Math.floor(Math.random() * 1_000_000_000);
  const uniqueUpdateId = () => `${Date.now()}${processSalt}${updateIdCounter++}`;
  const callbackUpdate = (id: number, data: string, senderId: string, chatId: string, messageId = 900) => ({
    update_id: id,
    callback_query: { id: `cbq-${id}`, data, from: { id: senderId }, message: { message_id: messageId, chat: { id: chatId, type: 'private' } } },
  });

  async function ingestCallback(externalUserId: string, chatId: string, data: string) {
    const connections = createChannelConnectionService(db());
    const service = createTelegramService({ db: db(), connections, client: fakeTelegramClient() as never });
    await service.handleUpdate(callbackUpdate(uniqueUpdateId(), data, externalUserId, chatId), 'corr-cb');
    return db().channelInboundJob.findFirstOrThrow({ where: { provider: 'TELEGRAM', externalSenderId: externalUserId, kind: 'CALLBACK' }, orderBy: { createdAt: 'desc' } });
  }

  async function runInboundWorker(providerRuntime: ReturnType<typeof buildServices>['providerRuntime'], owner = 'worker-1', telegramClient?: InboundWorkerDeps['telegramClient']) {
    const connections = createChannelConnectionService(db());
    const linkTokens = createChannelLinkTokenService(db());
    const deps: InboundWorkerDeps = { db: db(), connections, linkTokens, assistantProviderRuntime: providerRuntime as never, telegramClient, config: workerConfig(), owner };
    const jobs = await claimInboundJobs(db(), { batchSize: 10, leaseMs: workerConfig().leaseMs, owner });
    for (const job of jobs) await processJob(deps, job, `corr-${job.id}`);
    return jobs;
  }

  it('reviews the corrected amount and wallet, rejects old confirmation, then commits once', async () => {
    const { user, wallet, category } = await fixture('telegram-edit');
    const destination = await db().wallet.create({ data: { userId: user.id, name: 'BCA Debit', type: 'BANK', balance: 100000 } });
    const senderId = `tg-${user.id}`;
    const chatId = `chat-${senderId}`;
    const connection = await linkedConnection(user.id, senderId);
    const output = {
      kind: 'intent', intent: transactionCreate.id,
      arguments: { type: 'EXPENSE', amount: '25000', walletReference: wallet.name, categoryReference: category.name, description: 'Kopi' },
      clarification: null, userMessage: '',
    };
    const model = vi.fn(async () => ({
      output, outputBytes: Buffer.byteLength(JSON.stringify(output), 'utf8'), finishClassification: 'STOP' as const,
    }));
    const { providerRuntime } = buildServices(model);
    const client = fakeTelegramClient();
    const service = createTelegramService({ db: db(), connections: createChannelConnectionService(db()), client });
    const replyFor = (id: string) => db().channelOutboundDelivery.findFirstOrThrow({ where: { inboundJobId: id, kind: 'SEND_MESSAGE' } });
    async function sendText(text: string) {
      const updateId = uniqueUpdateId();
      await service.handleUpdate({
        update_id: updateId,
        message: { message_id: 900, from: { id: senderId }, chat: { id: chatId, type: 'private' }, text },
      }, 'corr-edit-message');
      await runInboundWorker(providerRuntime);
      const job = await db().channelInboundJob.findFirstOrThrow({ where: { provider: 'TELEGRAM', externalUpdateId: updateId } });
      return replyFor(job.id);
    }
    async function press(data: string) {
      const job = await ingestCallback(senderId, chatId, data);
      await runInboundWorker(providerRuntime);
      return replyFor(job.id);
    }
    function button(reply: Awaited<ReturnType<typeof replyFor>>, label: string) {
      const keyboard = reply.replyMarkup as { inline_keyboard: { text: string; callback_data: string }[][] };
      return keyboard.inline_keyboard.flat().find(item => item.text.startsWith(label))!.callback_data;
    }

    const original = await sendText('Beli kopi 25 ribu dari Cash');
    expect(original.renderedText).toContain('25000');
    const obsoleteConfirm = button(original, 'Konfirmasi');
    const amountPrompt = await press(button(original, 'Ubah nominal'));
    expect(amountPrompt.renderedText).toContain('Ketik nominal baru');
    expect((await press(obsoleteConfirm)).renderedText).toContain('draft terbaru');

    const amountReview = await sendText('32 ribu');
    expect(amountReview.renderedText).toContain('32000');
    expect(amountReview.renderedText).toContain('Cash');

    const walletPicker = await press(button(amountReview, 'Ubah dompet'));
    const corrected = await press(button(walletPicker, 'BCA Debit'));
    expect(corrected.renderedText).toContain('32000');
    expect(corrected.renderedText).toContain('BCA Debit');
    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(0);

    const confirm = button(corrected, 'Konfirmasi');
    expect((await press(confirm)).renderedText).toContain('Rp32.000');
    expect((await press(confirm)).renderedText).toMatch(/already handled/);
    const records = await db().transaction.findMany({ where: { userId: user.id } });
    expect(records).toHaveLength(1);
    expect(records[0].walletId).toBe(destination.id);
    expect(records[0].amount.toString()).toBe('32000');
    expect((await db().assistantFinancialDraft.findFirstOrThrow({ where: { conversationId: connection.conversationId! } })).status).toBe('COMMITTED');
    expect(model).toHaveBeenCalledOnce();
  });

  it('offers only asset wallets for salary in Telegram even when debt wallets share the same alias', async () => {
    const { user } = await fixture('income-wallets');
    const senderId = `tg-${user.id}`;
    const chatId = `chat-${senderId}`;
    await linkedConnection(user.id, senderId);
    await db().wallet.createMany({ data: [
      { userId: user.id, name: 'BCA Payroll', type: 'BANK' },
      { userId: user.id, name: 'BCA Debit', type: 'BANK' },
      { userId: user.id, name: 'BCA Platinum', type: 'CREDIT_CARD' },
      { userId: user.id, name: 'BCA PayLater', type: 'PAYLATER' },
      { userId: user.id, name: 'BCA Pinjaman', type: 'LOAN' },
    ] });
    const output = {
      kind: 'intent', intent: transactionCreate.id,
      arguments: { type: 'INCOME', amount: '10000000', walletReference: 'bca', description: 'Gaji' },
      clarification: null, userMessage: '',
    };
    const { providerRuntime } = buildServices(async () => ({
      output, outputBytes: Buffer.byteLength(JSON.stringify(output), 'utf8'), finishClassification: 'STOP',
    }));
    const service = createTelegramService({
      db: db(), connections: createChannelConnectionService(db()), client: fakeTelegramClient(),
    });
    await service.handleUpdate({
      update_id: uniqueUpdateId(),
      message: { message_id: 901, from: { id: senderId }, chat: { id: chatId, type: 'private' }, text: 'gajian sebesar 10jt masuk ke bca' },
    }, 'corr-income-wallets');
    const job = await db().channelInboundJob.findFirstOrThrow({
      where: { externalSenderId: senderId, kind: 'MESSAGE' },
    });
    await runInboundWorker(providerRuntime);
    const reply = await db().channelOutboundDelivery.findFirstOrThrow({ where: { inboundJobId: job.id, kind: 'SEND_MESSAGE' } });
    expect(reply.renderedText).toContain('BCA Payroll (BANK)');
    expect(reply.renderedText).toContain('BCA Debit (BANK)');
    expect(reply.renderedText).not.toMatch(/Platinum|PayLater|Pinjaman/);
    const keyboard = reply.replyMarkup as { inline_keyboard: { text: string }[][] };
    expect(keyboard.inline_keyboard.flat().map(button => button.text).sort()).toEqual([
      'BCA Debit (BANK)', 'BCA Payroll (BANK)', 'Cancel',
    ]);
  });

  it('sends the saved receipt to Telegram and includes the transaction in a follow-up in the same conversation', async () => {
    const { user, wallet, category } = await fixture('draft-confirm');
    const senderId = `tg-${user.id}`;
    const chatId = `chat-${senderId}`;
    const connection = await linkedConnection(user.id, senderId);
    const output = {
      kind: 'intent', intent: monthlySpendingSummary.id, arguments: { month: '2026-07' },
      clarification: null, userMessage: 'Ringkasan Juli',
    };
    const model = vi.fn(async () => ({
      output, outputBytes: Buffer.byteLength(JSON.stringify(output), 'utf8'), finishClassification: 'STOP' as const,
      usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
    }));
    const services = buildServices(model);
    const { providerRuntime } = services;

    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '25000',
      description: 'Kopi Telegram',
    });
    const { token } = await createCallbackToken(db(), {
      connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId,
    });

    const job = await ingestCallback(senderId, chatId, token);
    expect(job.status).toBe('PENDING');

    const client = {
      ...fakeTelegramClient(),
      sendMessage: vi.fn(async () => ({ ok: true as const, messageId: '902' })),
      editMessageReplyMarkup: vi.fn(async () => ({ ok: true as const })),
      editMessageText: vi.fn(async () => ({ ok: true as const })),
    };
    await runInboundWorker(providerRuntime, 'receipt-inbound', client);
    expect(client.sendMessage).toHaveBeenCalledExactlyOnceWith(
      chatId, 'Tunggu sebentar, permintaan kamu sedang diproses…', undefined, expect.any(AbortSignal),
    );
    expect(client.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(chatId, '900', undefined, expect.any(AbortSignal));

    const committedDraft = await db().assistantFinancialDraft.findUniqueOrThrow({ where: { id: draft.draftId } });
    expect(committedDraft.status).toBe('COMMITTED');
    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(1);
    expect(model).not.toHaveBeenCalled();

    const deliveries = await db().channelOutboundDelivery.findMany({ where: { inboundJobId: job.id } });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ kind: 'SEND_MESSAGE', targetMessageId: '902' });
    const receiptText = 'Transaksi tersimpan · Rp25.000 · Cash · Kopi Telegram';
    const receipt = await db().assistantMessage.findFirstOrThrow({
      where: { conversationId: connection.conversationId!, role: 'ASSISTANT', content: receiptText },
      include: { turn: true },
    });
    expect(receipt.turn).toMatchObject({ channel: 'TELEGRAM' });

    const consumedToken = await db().channelCallbackToken.findFirstOrThrow({ where: { financialDraftId: draft.draftId } });
    expect(consumedToken.status).toBe('CONSUMED');
    expect(consumedToken.actionSecret).toBeNull();

    const owner = 'receipt-sender';
    const config = workerConfig();
    // This test only sends the receipt and keyboard cleanup enqueued by its own callback.
    for (const delivery of deliveries) {
      await processDelivery({ db: db(), owner, config, client }, { ...delivery, attempt: delivery.attempt + 1 });
    }
    expect(client.editMessageText).toHaveBeenCalledExactlyOnceWith(chatId, '902', receiptText, undefined);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);

    const connections = createChannelConnectionService(db());
    const service = createTelegramService({ db: db(), connections, client });
    await service.handleUpdate({
      update_id: uniqueUpdateId(),
      message: { message_id: 901, from: { id: senderId }, chat: { id: chatId, type: 'private' }, text: 'Berapa pengeluaran saya bulan Juli 2026?' },
    }, 'corr-follow-up');
    const followUp = await db().channelInboundJob.findFirstOrThrow({
      where: { provider: 'TELEGRAM', externalSenderId: senderId, kind: 'MESSAGE' },
    });
    await runInboundWorker(providerRuntime);
    const followUpResult = await db().channelInboundJob.findUniqueOrThrow({ where: { id: followUp.id } });
    expect(followUpResult.status).toBe('SUCCEEDED');
    expect(followUpResult.assistantTurnId).toBeTruthy();
    const followUpTurn = await db().assistantTurn.findUniqueOrThrow({ where: { id: followUpResult.assistantTurnId! } });
    expect(followUpTurn.conversationId).toBe(connection.conversationId);
    const summary = await db().channelOutboundDelivery.findFirstOrThrow({ where: { inboundJobId: followUp.id } });
    expect(summary.renderedText).toContain('Rp25.000');
  });

  it('duplicate callback delivery (retried webhook update_id) never repeats the financial mutation', async () => {
    const { user, wallet, category } = await fixture('draft-dedupe');
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '10000',
    });
    const { token } = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });

    const connections = createChannelConnectionService(db());
    const client = fakeTelegramClient();
    const service = createTelegramService({ db: db(), connections, client: client as never });
    const update = callbackUpdate(uniqueUpdateId(), token, `tg-${user.id}`, `chat-tg-${user.id}`);
    await Promise.all([service.handleUpdate(update, 'c1'), service.handleUpdate(update, 'c2')]);
    expect(await db().channelInboundJob.count({ where: { provider: 'TELEGRAM', externalUpdateId: String(update.update_id) } })).toBe(1);

    await runInboundWorker(providerRuntime);
    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(1);
  });

  it('two independent button presses on the same DRAFT_CONFIRM token race safely to exactly one transaction', async () => {
    const { user, wallet, category } = await fixture('draft-race');
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '15000',
    });
    const { token } = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });

    // Two distinct callback_query update_ids pressing the same button (Telegram may fire this if a user double-taps quickly).
    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, token);
    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, token);

    const jobs = await db().channelInboundJob.findMany({ where: { provider: 'TELEGRAM', externalSenderId: `tg-${user.id}`, kind: 'CALLBACK' } });
    expect(jobs).toHaveLength(2);

    await Promise.all(jobs.map(async (j) => {
      const connections = createChannelConnectionService(db());
      const linkTokens = createChannelLinkTokenService(db());
      const deps: InboundWorkerDeps = { db: db(), connections, linkTokens, assistantProviderRuntime: providerRuntime as never, config: workerConfig(), owner: `w-${j.id}` };
      await processJob(deps, { ...j, callbackQueryId: j.callbackQueryId, callbackMessageId: j.callbackMessageId } as never, `corr-${j.id}`);
    }));

    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(1);
    const finalDraft = await db().assistantFinancialDraft.findUniqueOrThrow({ where: { id: draft.draftId } });
    expect(finalDraft.status).toBe('COMMITTED');
  });

  it('confirm-vs-cancel race on the same draft has exactly one authoritative winner', async () => {
    const { user, wallet, category } = await fixture('draft-confirm-cancel-race');
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '20000',
    });
    const confirmToken = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });
    const cancelToken = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CANCEL', financialDraftId: draft.draftId });

    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, confirmToken.token);
    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, cancelToken.token);
    await runInboundWorker(providerRuntime);

    const finalDraft = await db().assistantFinancialDraft.findUniqueOrThrow({ where: { id: draft.draftId } });
    expect(['COMMITTED', 'CANCELLED']).toContain(finalDraft.status);
    const txnCount = await db().transaction.count({ where: { userId: user.id } });
    expect(finalDraft.status === 'COMMITTED' ? txnCount : 0).toBe(finalDraft.status === 'COMMITTED' ? 1 : 0);
  });

  it('revoked connection rejects the callback action — no financial mutation', async () => {
    const { user, wallet, category } = await fixture('draft-revoked');
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const connections = createChannelConnectionService(db());
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '10000',
    });
    const { token } = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });
    await connections.revoke(user.id, 'TELEGRAM');

    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, token);
    await runInboundWorker(providerRuntime);

    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(0);
    const finalDraft = await db().assistantFinancialDraft.findUniqueOrThrow({ where: { id: draft.draftId } });
    expect(finalDraft.status).toBe('PENDING_CONFIRMATION');
  });

  it('a cross-user token (belonging to a different connection) cannot be actioned by another user\'s Telegram identity', async () => {
    const a = await fixture('cross-a');
    const b = await fixture('cross-b');
    const connA = await linkedConnection(a.user.id, `tg-${a.user.id}`);
    await linkedConnection(b.user.id, `tg-${b.user.id}`);
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: a.user.id, conversationId: connA.conversationId!, walletId: a.wallet.id, categoryId: a.category.id, amount: '10000',
    });
    const { token } = await createCallbackToken(db(), { connectionId: connA.id, conversationId: connA.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });

    // b's Telegram identity presses a's button (token digest matches, but the sender id doesn't match connA's externalUserId).
    await ingestCallback(`tg-${b.user.id}`, `chat-tg-${b.user.id}`, token);
    await runInboundWorker(providerRuntime);

    expect(await db().transaction.count({ where: { userId: a.user.id } })).toBe(0);
    const finalDraft = await db().assistantFinancialDraft.findUniqueOrThrow({ where: { id: draft.draftId } });
    expect(finalDraft.status).toBe('PENDING_CONFIRMATION');
  });

  it('an expired callback token is rejected and never triggers the action', async () => {
    const { user, wallet, category } = await fixture('draft-expired');
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '10000',
    });
    const { id, token } = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });
    await db().channelCallbackToken.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });

    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, token);
    await runInboundWorker(providerRuntime);

    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(0);
    expect((await db().channelCallbackToken.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');
  });

  it('an already-consumed token cannot be actioned twice even via processCallback called directly (reclaimed-job simulation)', async () => {
    const { user, wallet, category } = await fixture('draft-already-consumed');
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '10000',
    });
    const { token } = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });
    const job = await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, token);
    const claimedJob = { ...job } as never;
    await processCallback({ db: db(), providerRuntime }, claimedJob, 'corr-1');
    const second = await processCallback({ db: db(), providerRuntime }, claimedJob, 'corr-2');

    expect(second.terminalStatus).toBe('consumed');
    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(1);
  });

  it('clarification select via callback: chooses a wallet option, advances to a draft, and consumes the wrapped clarification token', async () => {
    const user = await db().user.create({ data: { email: `wallet-cb-${Date.now()}@test.local`, name: 'wallet-cb' } });
    users.push(user.id);
    const walletA = await db().wallet.create({ data: { userId: user.id, name: 'BCA Debit', type: 'BANK', balance: 500000 } });
    const walletB = await db().wallet.create({ data: { userId: user.id, name: 'BCA Payroll', type: 'BANK', balance: 1000000 } });
    const category = await db().category.create({ data: { userId: user.id, name: 'Food', type: 'EXPENSE', icon: 'food', color: '#000000' } });
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const { application, providerRuntime } = buildServices();

    const created = await application.execute(user.id, 'corr-w1', {
      intent: 'transaction.create',
      message: 'Beli makan 50000 pakai BCA',
      arguments: { type: 'EXPENSE', amount: '50000', walletReference: 'BCA', categoryId: category.id, date: '2026-07-24' },
      conversationId: connection.conversationId ?? undefined,
    });
    expect(created.response.status).toBe('clarification_required');
    const clarificationData = (created.response as { data: { clarification: { clarificationId: string; options: { token: string; label: string }[] } } }).data.clarification;
    const chosen = clarificationData.options.find((o) => o.label === 'BCA Debit')!;

    const { token: callbackToken } = await createCallbackToken(db(), {
      connectionId: connection.id, conversationId: (created.response as { conversationId: string }).conversationId,
      interactionType: 'CLARIFICATION_SELECT', clarificationRequestId: clarificationData.clarificationId, actionSecret: chosen.token,
    });

    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, callbackToken);
    await runInboundWorker(providerRuntime);

    const request = await db().clarificationRequest.findUniqueOrThrow({ where: { id: clarificationData.clarificationId } });
    expect(request.status).toBe('CONSUMED');
    const draftCount = await db().assistantFinancialDraft.count({ where: { userId: user.id } });
    expect(draftCount).toBe(1); // no merchant/category ambiguity for this fixture -> goes straight to draft
    expect(await db().transaction.count({ where: { userId: user.id } })).toBe(0); // still requires explicit confirm
  });

  it('stale keyboard: a callback token for a clarification already consumed via the web path is rejected without reactivating it', async () => {
    const user = await db().user.create({ data: { email: `stale-${Date.now()}@test.local`, name: 'stale' } });
    users.push(user.id);
    const walletA = await db().wallet.create({ data: { userId: user.id, name: 'BCA Debit', type: 'BANK', balance: 500000 } });
    const walletB = await db().wallet.create({ data: { userId: user.id, name: 'BCA Payroll', type: 'BANK', balance: 1000000 } });
    const category = await db().category.create({ data: { userId: user.id, name: 'Food', type: 'EXPENSE', icon: 'food', color: '#000000' } });
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const { application, providerRuntime } = buildServices();

    const created = await application.execute(user.id, 'corr-w1', {
      intent: 'transaction.create',
      message: 'Beli makan 50000 pakai BCA',
      arguments: { type: 'EXPENSE', amount: '50000', walletReference: 'BCA', categoryId: category.id, date: '2026-07-24' },
      conversationId: connection.conversationId ?? undefined,
    });
    const clarificationData = (created.response as { data: { clarification: { clarificationId: string; options: { token: string; label: string }[] } } }).data.clarification;
    const conversationId = (created.response as { conversationId: string }).conversationId;
    const optionA = clarificationData.options.find((o) => o.label === 'BCA Debit')!;
    const optionB = clarificationData.options.find((o) => o.label === 'BCA Payroll')!;

    // Web path selects option A first (full continuation, same as the HTTP controller) — the clarification is now CONSUMED and a draft exists.
    await application.selectClarification(user.id, 'corr-web', optionA.token, conversationId, clarificationData.clarificationId);

    // A stale Telegram keyboard button for option B is pressed afterwards.
    const { token: callbackToken } = await createCallbackToken(db(), {
      connectionId: connection.id, conversationId, interactionType: 'CLARIFICATION_SELECT',
      clarificationRequestId: clarificationData.clarificationId, actionSecret: optionB.token,
    });
    await ingestCallback(`tg-${user.id}`, `chat-tg-${user.id}`, callbackToken);
    await runInboundWorker(providerRuntime);

    const request = await db().clarificationRequest.findUniqueOrThrow({ where: { id: clarificationData.clarificationId } });
    expect(request.status).toBe('CONSUMED'); // unchanged — still whatever the web path left it as, not reactivated
    expect(await db().assistantFinancialDraft.count({ where: { userId: user.id } })).toBe(1); // only from the web-path selection
  });

  it('provider message ID from the callback payload is used directly as the keyboard-cleanup target (no separate lookup)', async () => {
    const { user, wallet, category } = await fixture('draft-msgid');
    const connection = await linkedConnection(user.id, `tg-${user.id}`);
    const services = buildServices();
    const { drafts, providerRuntime } = services;
    const draft = await prepareDraft(services, {
      userId: user.id, conversationId: connection.conversationId!, walletId: wallet.id, categoryId: category.id, amount: '10000',
    });
    const { token } = await createCallbackToken(db(), { connectionId: connection.id, conversationId: connection.conversationId!, interactionType: 'DRAFT_CONFIRM', financialDraftId: draft.draftId });

    const connections = createChannelConnectionService(db());
    const client = fakeTelegramClient();
    const service = createTelegramService({ db: db(), connections, client: client as never });
    await service.handleUpdate(callbackUpdate(uniqueUpdateId(), token, `tg-${user.id}`, `chat-tg-${user.id}`, 12345), 'corr-mid');
    const job = await db().channelInboundJob.findFirstOrThrow({ where: { provider: 'TELEGRAM', externalSenderId: `tg-${user.id}`, kind: 'CALLBACK' } });
    expect(job.callbackMessageId).toBe('12345');

    await runInboundWorker(providerRuntime);
    const cleanup = await db().channelOutboundDelivery.findFirstOrThrow({ where: { inboundJobId: job.id, kind: 'EDIT_REPLY_MARKUP' } });
    expect(cleanup.targetMessageId).toBe('12345');
  });
});
