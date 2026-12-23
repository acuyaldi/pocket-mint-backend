import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '../src/generated/prisma/client';

vi.mock('../src/lib/prisma', () => ({ default: {} }));

import { createInstallmentPaymentService } from '../src/services/installment-payment.service';
import { computeFinalMonthlyAmount } from '../src/domain/installment';
import type { InstallmentPaymentPrismaClient } from '../src/services/installment-payment.types';

const D = (n: number | string) => new Prisma.Decimal(n);

function makeInstallment(over: Record<string, unknown> = {}) {
  const installmentMonths = (over.installmentMonths as number) ?? 3;
  const monthlyAmount = (over.monthlyAmount as Prisma.Decimal) ?? D(2500000);
  return {
    id: 'inst-1',
    userId: 'user-1',
    walletId: 'debt-1',
    wallet: { id: 'debt-1', userId: 'user-1', name: 'Kartu Kredit BCA', type: 'CREDIT_CARD' },
    monthlyAmount,
    // Default: divides evenly, so grandTotal = monthlyAmount × months unless overridden.
    grandTotal: monthlyAmount.times(installmentMonths),
    currentTerm: 1,
    paidTerms: 0,
    installmentMonths,
    kind: 'INSTALLMENT',
    nextDueDate: new Date('2026-08-04T17:00:00.000Z'),
    status: 'ACTIVE',
    description: 'Tagihan Kartu Kredit',
    startDate: new Date('2026-07-01T00:00:00.000Z'),
    ...over,
  };
}

function makeSource(over: Record<string, unknown> = {}) {
  return {
    id: 'asset-1',
    userId: 'user-1',
    name: 'BCA Debit',
    type: 'BANK',
    balance: D(7000000),
    ...over,
  };
}

function makeDb(options: {
  installmentClaimCount?: number;
  installmentMissingAfterClaim?: boolean;
  walletDebitCount?: number;
  walletDebitError?: Error;
} = {}) {
  const committed: { id: string; delta: number }[] = [];
  const installmentFindFirst = vi.fn();
  const walletFindFirst = vi.fn();
  const transactionCreate = vi.fn(async ({ data }: any) => ({ id: 'tx-pay', ...data }));
  let claimedData: Record<string, unknown> = {};
  const installmentUpdateMany = vi.fn(async ({ data }: any) => {
    claimedData = data;
    return { count: options.installmentClaimCount ?? 1 };
  });
  const installmentFindUnique = vi.fn(async () => (
    options.installmentMissingAfterClaim ? null : { userId: 'user-1' }
  ));
  const installmentFindUniqueOrThrow = vi.fn(async () => makeInstallment(claimedData));
  const walletUpdateMany = vi.fn(async () => {
    if (options.walletDebitError) throw options.walletDebitError;
    return { count: options.walletDebitCount ?? 1 };
  });

  const txClient = (buffer: { id: string; delta: number }[]) => ({
    transaction: { create: transactionCreate },
    installment: {
      updateMany: installmentUpdateMany,
      findUnique: installmentFindUnique,
      findUniqueOrThrow: installmentFindUniqueOrThrow,
    },
    wallet: {
      updateMany: vi.fn(async ({ where, data }: any) => {
        const result = await walletUpdateMany();
        if (result.count === 0) return result;
        buffer.push({ id: where.id, delta: -Number(data.balance.decrement.toString()) });
        return result;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        buffer.push({ id: where.id, delta: Number(data.balance.increment.toString()) });
      }),
    },
  });

  const db = {
    installment: { findFirst: installmentFindFirst },
    wallet: { findFirst: walletFindFirst },
    transaction: {},
    $transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => {
      const buffer: { id: string; delta: number }[] = [];
      const result = await cb(txClient(buffer));
      committed.push(...buffer);
      return result;
    }),
  } as unknown as InstallmentPaymentPrismaClient;

  const net = (id: string) =>
    committed.filter((item) => item.id === id).reduce((sum, item) => sum + item.delta, 0);

  return {
    db,
    installmentFindFirst,
    walletFindFirst,
    transactionCreate,
    installmentUpdateMany,
    installmentFindUniqueOrThrow,
    walletUpdateMany,
    net,
  };
}

describe('installment payment service', () => {
  it('rejects a stale concurrent payment before creating another transfer', async () => {
    const h = makeDb({ installmentClaimCount: 0 });
    h.installmentFindFirst.mockResolvedValue(makeInstallment());
    h.walletFindFirst.mockResolvedValue(makeSource());

    await expect(createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1', installmentId: 'inst-1', sourceWalletId: 'asset-1', date: '2026-07-15',
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });
    expect(h.transactionCreate).not.toHaveBeenCalled();
  });

  it('rejects a payment when the atomic source debit loses a balance race', async () => {
    const h = makeDb({ walletDebitCount: 0 });
    h.installmentFindFirst.mockResolvedValue(makeInstallment());
    h.walletFindFirst.mockResolvedValue(makeSource());

    await expect(createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1', installmentId: 'inst-1', sourceWalletId: 'asset-1', date: '2026-07-15',
    })).rejects.toMatchObject({ statusCode: 400, code: 'INSUFFICIENT_FUNDS' });
  });

  it('creates a repayment transfer, credits the debt wallet, and advances the term', async () => {
    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(makeInstallment({ paidTerms: 0, currentTerm: 1, installmentMonths: 3 }));
    h.walletFindFirst.mockResolvedValue(makeSource());

    const result = await createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1',
      installmentId: 'inst-1',
      sourceWalletId: 'asset-1',
      amount: D(2500000),
      date: '2026-07-15',
    });

    expect(result.transaction.type).toBe('TRANSFER');
    expect(result.installment.currentTerm).toBe(2);
    expect(result.installment.paidTerms).toBe(1);
    expect(result.installment.status).toBe('ACTIVE');
    expect(result.installment.nextDueDate.toISOString()).toBe('2026-09-04T17:00:00.000Z');
    expect(h.net('asset-1')).toBe(-2500000);
    expect(h.net('debt-1')).toBe(2500000);
  });

  it('marks the installment settled when paying the final term', async () => {
    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(makeInstallment({ paidTerms: 2, currentTerm: 3, installmentMonths: 3 }));
    h.walletFindFirst.mockResolvedValue(makeSource());

    const result = await createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1',
      installmentId: 'inst-1',
      sourceWalletId: 'asset-1',
      amount: D(2500000),
      date: '2026-07-15',
    });

    expect(result.installment.currentTerm).toBe(3);
    expect(result.installment.paidTerms).toBe(3);
    expect(result.installment.status).toBe('SETTLED');
  });

  it('accepts payment from an e-wallet source', async () => {
    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(makeInstallment());
    h.walletFindFirst.mockResolvedValue(makeSource({ type: 'E_WALLET' }));

    await createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1',
      installmentId: 'inst-1',
      sourceWalletId: 'asset-1',
      amount: D(2500000),
      date: '2026-07-15',
    });

    expect(h.net('asset-1')).toBe(-2500000);
    expect(h.net('debt-1')).toBe(2500000);
  });

  it('settles a FULL bill when amount is omitted', async () => {
    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(makeInstallment({
      kind: 'FULL',
      paidTerms: 0,
      installmentMonths: 1,
      monthlyAmount: D(400000),
    }));
    h.walletFindFirst.mockResolvedValue(makeSource());

    const result = await createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1',
      installmentId: 'inst-1',
      sourceWalletId: 'asset-1',
      date: '2026-07-15',
    });

    expect(result.installment.paidTerms).toBe(1);
    expect(result.installment.status).toBe('SETTLED');
    expect(h.net('asset-1')).toBe(-400000);
  });

  it('rejects payments larger than the monthly amount', async () => {
    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(makeInstallment());
    h.walletFindFirst.mockResolvedValue(makeSource());

    await expect(
      createInstallmentPaymentService(h.db).payInstallment({
        userId: 'user-1',
        installmentId: 'inst-1',
        sourceWalletId: 'asset-1',
        amount: D(3000000),
        date: '2026-07-15',
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_AMOUNT' });
  });

  it('PM-STAB-006: evenly divisible grandTotal — final term equals the regular monthly amount', async () => {
    // 7500000 / 3 = 2500000 exactly, so finalMonthlyAmount === monthlyAmount here.
    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(
      makeInstallment({ paidTerms: 2, currentTerm: 3, installmentMonths: 3, monthlyAmount: D(2500000) }),
    );
    h.walletFindFirst.mockResolvedValue(makeSource());

    const result = await createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1',
      installmentId: 'inst-1',
      sourceWalletId: 'asset-1',
      date: '2026-07-15',
    });

    expect(result.transaction.amount.toString()).toBe('2500000');
    expect(result.installment.status).toBe('SETTLED');
  });

  it('PM-STAB-006: grandTotal not evenly divisible — final term absorbs the rounding remainder to exactly zero out the debt', async () => {
    // principal 100000, 2.6%/mo, 3 months → grandTotal 107800, monthlyAmount round(107800/3) = 35933.33,
    // finalMonthlyAmount = 107800 - 35933.33*2 = 35933.34 (one cent above the regular term).
    const grandTotal = D('107800');
    const monthlyAmount = D('35933.33');
    const installmentMonths = 3;
    const finalMonthlyAmount = computeFinalMonthlyAmount(grandTotal, monthlyAmount, installmentMonths);
    expect(finalMonthlyAmount.toString()).toBe('35933.34');

    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(
      makeInstallment({ paidTerms: 2, currentTerm: 3, installmentMonths, monthlyAmount, grandTotal }),
    );
    h.walletFindFirst.mockResolvedValue(makeSource({ balance: D(1000000) }));

    // Paying the regular monthlyAmount on the final term must be rejected —
    // it would leave a 0.01 remainder on the debt wallet forever.
    await expect(
      createInstallmentPaymentService(h.db).payInstallment({
        userId: 'user-1',
        installmentId: 'inst-1',
        sourceWalletId: 'asset-1',
        amount: monthlyAmount,
        date: '2026-07-15',
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_AMOUNT' });

    // Omitting amount (or passing the exact final amount) settles the debt to zero.
    const result = await createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1',
      installmentId: 'inst-1',
      sourceWalletId: 'asset-1',
      date: '2026-07-15',
    });

    expect(result.transaction.amount.toString()).toBe('35933.34');
    expect(result.installment.status).toBe('SETTLED');
    // Two regular terms (already paid, outside this test) + this final term must sum to grandTotal exactly.
    const scheduleSum = monthlyAmount.times(installmentMonths - 1).plus(D(result.transaction.amount.toString()));
    expect(scheduleSum.toString()).toBe(grandTotal.toString());
    expect(h.net('debt-1')).toBe(35933.34);
  });

  it('PM-STAB-006: rejects a payment attempt on an already-settled installment (no double deduction)', async () => {
    const h = makeDb();
    h.installmentFindFirst.mockResolvedValue(
      makeInstallment({ paidTerms: 3, currentTerm: 3, installmentMonths: 3, status: 'SETTLED' }),
    );
    h.walletFindFirst.mockResolvedValue(makeSource());

    await expect(
      createInstallmentPaymentService(h.db).payInstallment({
        userId: 'user-1',
        installmentId: 'inst-1',
        sourceWalletId: 'asset-1',
        date: '2026-07-15',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });

    expect(h.transactionCreate).not.toHaveBeenCalled();
    expect(h.installmentUpdateMany).not.toHaveBeenCalled();
  });

  it('PM-STAB-006: rolls back the transaction record when the balance deduction fails', async () => {
    const h = makeDb({ walletDebitError: new Error('balance update failed') });
    h.installmentFindFirst.mockResolvedValue(makeInstallment());
    h.walletFindFirst.mockResolvedValue(makeSource());

    await expect(
      createInstallmentPaymentService(h.db).payInstallment({
        userId: 'user-1',
        installmentId: 'inst-1',
        sourceWalletId: 'asset-1',
        amount: D(2500000),
        date: '2026-07-15',
      }),
    ).rejects.toThrow('balance update failed');

    // The transfer row and installment claim live in the same database
    // transaction, so the thrown debit rolls both changes back in Prisma.
    expect(h.transactionCreate).toHaveBeenCalledOnce();
    expect(h.installmentFindUniqueOrThrow).not.toHaveBeenCalled();
  });

  // Phase 37.2 — same TOCTOU bug class as the Phase 37.1 wallet-alias-delete
  // race: a concurrent deleteTransaction on this installment (which deletes
  // the Installment row too) can race tx.installment.update inside this same
  // payment's transaction, surfacing as a raw Prisma P2025 without this fix.
  it('a concurrent delete racing the installment update never surfaces as a raw error', async () => {
    const h = makeDb({ installmentClaimCount: 0, installmentMissingAfterClaim: true });
    h.installmentFindFirst.mockResolvedValue(makeInstallment({ paidTerms: 0, currentTerm: 1, installmentMonths: 3 }));
    h.walletFindFirst.mockResolvedValue(makeSource());
    await expect(createInstallmentPaymentService(h.db).payInstallment({
      userId: 'user-1', installmentId: 'inst-1', sourceWalletId: 'asset-1',
      amount: D(2500000), date: '2026-07-15',
    })).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND', isOperational: true });
    expect(h.transactionCreate).not.toHaveBeenCalled();
  });
});
