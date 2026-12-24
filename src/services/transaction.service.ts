// ============================================================
// Transaction service
// ------------------------------------------------------------
// Owns transaction business rules, ownership checks, the Prisma $transaction
// boundary, and balance-effect orchestration. It has no Express dependency and
// writes no HTTP responses: it returns typed domain records or throws typed
// TransactionErrors. Domain helpers (balance effects, installment plan, reporting
// time) do the calculation; this service orchestrates them.
//
// Dependency injection: the client is a narrow TransactionPrismaClient passed to
// the factory, so tests can supply a fake. The default `transactionService`
// binds the shared singleton for production.
// ============================================================

import prisma from '../lib/prisma';
import { Prisma, type Transaction } from '../generated/prisma/client';
import { reportingConfig } from '../config';
import { classifyWalletForNetWorth } from '../utils/financial';
import { formatReportingDate, parseBusinessDate } from '../domain/reportingTime';
import { computeInstallmentPlan, toMoney } from '../domain/installment';
import { calculateFirstDueDate } from '../domain/billingCycle';
import {
  applyBalanceDeltas,
  applyTransferWithSufficientFunds,
  computeBalanceEffect,
  reverseBalanceEffect,
  type FinancialTxType,
} from '../domain/transactionBalance';
import { TransactionError, TransactionConcurrencyError } from './transaction.errors';
import {
  TRANSACTION_INCLUDE,
  type CreateTransactionInput,
  type UpdateTransactionInput,
  type DeleteTransactionInput,
  type DeleteTransactionResult,
  type TransactionPrismaClient,
  type CreateTransactionOptions,
  type TransactionWithRelations,
} from './transaction.types';

const VALID_TYPES = ['INCOME', 'EXPENSE', 'TRANSFER'];
const CREDIT_WALLET_TYPES = ['CREDIT_CARD', 'PAYLATER'];
export const TRANSFER_SOURCE_TYPES = ['CASH', 'BANK', 'E_WALLET'];

function positiveMoney(
  input: Prisma.Decimal | number | string,
  message: string,
  code: string,
): Prisma.Decimal {
  try {
    const value = toMoney(new Prisma.Decimal(input));
    if (!value.isFinite() || value.lessThanOrEqualTo(0)) throw new Error('invalid money');
    return value;
  } catch {
    throw new TransactionError(message, 400, code);
  }
}

/**
 * Map a Prisma FK violation to the same 400 the controller used to return.
 *
 * Phase 37.4: a concurrent wallet delete racing applyBalanceDeltas's
 * wallet.update inside the same $transaction can also throw P2025 here —
 * the same TOCTOU bug class fixed everywhere else in this sweep. Phase 37.2
 * deliberately left it untranslated (raw, untyped error) because
 * financial-draft.service.ts's confirm() treats *any* `instanceof
 * TransactionError` as a terminal failure, permanently marking the draft
 * FAILED (a state with no recovery path — docs/assistant-stuck-states.md).
 * Now translated into `TransactionConcurrencyError` instead — a deliberate
 * SIBLING class, not a TransactionError subclass, so confirm()'s check does
 * NOT match it: the draft stays PENDING_CONFIRMATION, and the caller can
 * edit the draft (Phase 34) and retry. This also fixes the direct
 * `POST /transactions` REST path (no `options.transaction`), which had the
 * exact same raw-500 gap and has no FAILED-marking concern to protect.
 */
function rethrowCreate(err: unknown): never {
  if (err instanceof TransactionError || err instanceof TransactionConcurrencyError) throw err;
  if ((err as { code?: string }).code === 'P2003') {
    throw new TransactionError(
      'Invalid userId, walletId, toWalletId, or categoryId (related record not found)',
      400,
      'BAD_REQUEST'
    );
  }
  if ((err as { code?: string }).code === 'P2025') {
    throw new TransactionConcurrencyError(
      'Wallet atau kategori telah diubah oleh proses lain. Periksa kembali draft dan coba lagi.',
      409,
      'WALLET_CONCURRENTLY_MODIFIED'
    );
  }
  throw err;
}

export function createTransactionService(db: TransactionPrismaClient) {
  /**
   * Create a regular or installment transaction. Preserves the original order:
   * resolve wallet → validate type/amount/transfer → parse date → verify wallet,
   * destination, and category ownership → (installment branch or) atomic write.
   */
  function createTransaction(input: CreateTransactionInput, options?: CreateTransactionOptions & { relations?: undefined }): Promise<TransactionWithRelations>;
  function createTransaction(input: CreateTransactionInput, options: CreateTransactionOptions & { relations: false; includeWalletNames: true }): Promise<Transaction & { walletName: string; toWalletName: string | null }>;
  function createTransaction(input: CreateTransactionInput, options: CreateTransactionOptions & { relations: false }): Promise<Transaction>;
  async function createTransaction(input: CreateTransactionInput, options: CreateTransactionOptions = {}): Promise<TransactionWithRelations | Transaction | (Transaction & { walletName: string; toWalletName: string | null })> {
    const client = options.transaction ?? db;
    const include = options.relations === false ? undefined : TRANSACTION_INCLUDE;
    const inTransaction = <T>(work: (tx: typeof client) => Promise<T>): Promise<T> =>
      options.transaction ? work(client) : db.$transaction((tx) => work(tx));
    const { userId, type, toWalletId, categoryId } = input;

    // Resolve walletId: explicit, else the user's first wallet (unchanged default).
    let walletId = input.walletId;
    if (!walletId) {
      const defaultWallet = await client.wallet.findFirst({ where: { userId } });
      if (!defaultWallet) {
        throw new TransactionError('No wallet found for this user. Create a wallet first.', 400, 'BAD_REQUEST');
      }
      walletId = defaultWallet.id;
    }
    const resolvedWalletId = walletId;

    if (!type || !VALID_TYPES.includes(type)) {
      throw new TransactionError(`type is required and must be one of: ${VALID_TYPES.join(', ')}`, 400, 'BAD_REQUEST');
    }
    const { amount } = input;
    if (amount === undefined || amount === null) {
      throw new TransactionError('amount is required and must be a positive number', 400, 'BAD_REQUEST');
    }
    const amountDecimal = positiveMoney(amount, 'amount is required and must be a positive number', 'BAD_REQUEST');
    if (type === 'TRANSFER' && !toWalletId) {
      throw new TransactionError('toWalletId is required for TRANSFER transactions', 400, 'BAD_REQUEST');
    }
    if (type === 'TRANSFER' && toWalletId === resolvedWalletId) {
      throw new TransactionError('Wallet asal dan tujuan tidak boleh sama', 400, 'INVALID_TRANSFER');
    }

    let parsedDate: Date;
    try {
      parsedDate = parseBusinessDate(input.date, reportingConfig.timezone);
    } catch (error) {
      throw new TransactionError(error instanceof Error ? error.message : 'date must be a valid date', 400, 'BAD_REQUEST');
    }

    const wallet = await client.wallet.findFirst({ where: { id: resolvedWalletId, userId } });
    if (!wallet) {
      throw new TransactionError('Wallet tidak ditemukan', 404, 'NOT_FOUND');
    }

    if (type === 'TRANSFER') {
      if (!TRANSFER_SOURCE_TYPES.includes(wallet.type)) {
        throw new TransactionError('Sumber transfer harus Kas, Bank, atau E-Wallet', 400, 'INVALID_TRANSFER');
      }
      const sourceBalance = new Prisma.Decimal(wallet.balance ?? 0);
      if (sourceBalance.lessThan(amountDecimal)) {
        throw new TransactionError('Saldo sumber tidak mencukupi', 400, 'INSUFFICIENT_FUNDS');
      }
    }

    let toWalletName: string | null = null;
    if (type === 'TRANSFER' && toWalletId) {
      const toWallet = await client.wallet.findFirst({ where: { id: toWalletId, userId }, select: { id: true, type: true, name: true } });
      if (!toWallet) {
        throw new TransactionError('Wallet tujuan tidak ditemukan', 404, 'NOT_FOUND');
      }
      if (!TRANSFER_SOURCE_TYPES.includes(toWallet.type)) {
        throw new TransactionError(
          'Transfer ke wallet utang harus melalui pembayaran tagihan',
          400,
          'INVALID_TRANSFER',
        );
      }
      toWalletName = toWallet.name;
    }

    const withWalletNames = <T extends Transaction>(transaction: T) => options.includeWalletNames
      ? { ...transaction, walletName: wallet.name, toWalletName }
      : transaction;

    if (type === 'TRANSFER' && categoryId) {
      throw new TransactionError('Transfer tidak menggunakan kategori', 400, 'BAD_REQUEST');
    }
    if (type !== 'TRANSFER' && !categoryId) {
      throw new TransactionError('categoryId wajib diisi untuk pemasukan dan pengeluaran', 400, 'BAD_REQUEST');
    }
    if (categoryId) {
      const category = await client.category.findFirst({ where: { id: categoryId, userId } });
      if (!category) {
        throw new TransactionError('Kategori tidak ditemukan', 404, 'NOT_FOUND');
      }
      if (category.type !== type) {
        throw new TransactionError('Tipe kategori tidak sesuai dengan tipe transaksi', 400, 'BAD_REQUEST');
      }
    }

    const isCreditExpense = type === 'EXPENSE' && CREDIT_WALLET_TYPES.includes(wallet.type);
    if (type === 'EXPENSE' && wallet.type === 'LOAN') {
      throw new TransactionError('Pinjaman tidak dapat digunakan sebagai sumber pengeluaran', 400, 'BAD_REQUEST');
    }
    if (type === 'INCOME' && classifyWalletForNetWorth(wallet.type) === 'DEBT') {
      throw new TransactionError('Pemasukan tidak bisa dicatat ke wallet utang (kartu kredit, paylater, atau pinjaman)', 400, 'BAD_REQUEST');
    }
    if (input.billingMode !== undefined && !isCreditExpense) {
      throw new TransactionError('Mode tagihan hanya tersedia untuk kartu kredit dan paylater', 400, 'BAD_REQUEST');
    }

    try {
      // ─── Installment (Model A: one Installment ↔ one Transaction) ──────────
      if (isCreditExpense) {
        const billingMode = input.billingMode ?? (input.isInstallment ? 'INSTALLMENT' : 'FULL');
        const installmentMonths = billingMode === 'FULL' ? 1 : input.installmentMonths;
        if (!installmentMonths || !Number.isInteger(installmentMonths) || installmentMonths < 1 || installmentMonths > 120) {
          throw new TransactionError('Tenor tagihan tidak valid', 400, 'BAD_REQUEST');
        }
        if (billingMode === 'INSTALLMENT' && installmentMonths < 2) {
          throw new TransactionError('Cicilan harus memiliki minimal 2 termin', 400, 'BAD_REQUEST');
        }
        const parsedInterestRate =
          billingMode === 'INSTALLMENT' && input.interestRate !== undefined && input.interestRate !== null
            ? Number(input.interestRate)
            : 0;
        if (parsedInterestRate < 0) throw new TransactionError('Bunga tidak boleh negatif', 400, 'BAD_REQUEST');
        if (parsedInterestRate > 100) throw new TransactionError('Bunga tidak valid', 400, 'BAD_REQUEST');

        const interestRateDecimal = new Prisma.Decimal(parsedInterestRate);
        const { totalAmount, totalInterest, grandTotal, monthlyAmount } = computeInstallmentPlan({
          principal: amountDecimal,
          interestRatePctPerMonth: interestRateDecimal,
          months: installmentMonths,
        });

        let firstDueDate: string;
        if (wallet.cutoffDay && wallet.paymentDueDay) {
          firstDueDate = calculateFirstDueDate({
            transactionDate: formatReportingDate(parsedDate, reportingConfig.timezone),
            cutoffDay: wallet.cutoffDay,
            paymentDueDay: wallet.paymentDueDay,
            timeZone: 'Asia/Jakarta',
          });
        } else if (input.firstDueDate) {
          firstDueDate = input.firstDueDate;
        } else {
          throw new TransactionError(
            'firstDueDate wajib diisi jika cutoff atau tanggal jatuh tempo belum diatur',
            400,
            'BAD_REQUEST',
          );
        }

        let nextDueDate: Date;
        try {
          nextDueDate = parseBusinessDate(firstDueDate, reportingConfig.timezone);
        } catch (error) {
          throw new TransactionError(
            error instanceof Error ? error.message : 'firstDueDate tidak valid',
            400,
            'BAD_REQUEST',
          );
        }

        const balance = new Prisma.Decimal(wallet.balance ?? 0);
        const limit = new Prisma.Decimal(wallet.creditLimit ?? 0);
        const outstanding = balance.isNegative() ? balance.abs() : new Prisma.Decimal(0);
        const remainingCredit = Prisma.Decimal.max(limit.minus(outstanding), 0);
        if (grandTotal.greaterThan(remainingCredit)) {
          throw new TransactionError('Limit kredit tidak mencukupi', 400, 'INSUFFICIENT_CREDIT');
        }

        return await inTransaction(async (tx) => {
          const installment = await tx.installment.create({
            data: {
              userId,
              walletId: resolvedWalletId,
              totalAmount,
              interestRate: interestRateDecimal,
              totalInterest,
              grandTotal,
              installmentMonths,
              currentTerm: 1,
              monthlyAmount,
              kind: billingMode,
              paidTerms: 0,
              nextDueDate,
              status: 'ACTIVE',
              startDate: parsedDate,
              description: input.description ?? null,
              balanceDeducted: false,
            },
          });
          const created = await tx.transaction.create({
            data: {
              userId,
              walletId: resolvedWalletId,
              categoryId: categoryId ?? null,
              type: 'EXPENSE',
              amount: monthlyAmount,
              description: input.description ?? null,
              date: parsedDate,
              isInstallment: true,
              installmentId: installment.id,
            },
            include,
          });
          // Deduct the full debt (grandTotal), locked on the wallet at create.
          await tx.wallet.update({ where: { id: resolvedWalletId }, data: { balance: { decrement: grandTotal } } });
          await tx.installment.update({ where: { id: installment.id }, data: { balanceDeducted: true } });
          return withWalletNames(created);
        });
      }

      // ─── Regular transaction ──────────────────────────────────────────────
      const destWalletId = type === 'TRANSFER' ? toWalletId! : null;

      return await inTransaction(async (tx) => {
        const created = await tx.transaction.create({
          data: {
            userId,
            walletId: resolvedWalletId,
            toWalletId: destWalletId,
            categoryId: categoryId ?? null,
            type,
            amount: amountDecimal,
            description: input.description ?? null,
            date: parsedDate,
            isInstallment: false,
          },
          include,
        });
        // One source of truth for the balance effect → reversible on update/delete.
        if (type === 'TRANSFER') {
          const transferred = await applyTransferWithSufficientFunds(tx, {
            walletId: resolvedWalletId,
            toWalletId: destWalletId!,
            amount: amountDecimal,
          });
          if (!transferred) {
            throw new TransactionError('Saldo sumber tidak mencukupi', 400, 'INSUFFICIENT_FUNDS');
          }
        } else {
          await applyBalanceDeltas(
            tx,
            computeBalanceEffect({
              type: type as FinancialTxType,
              amount: amountDecimal,
              walletId: resolvedWalletId,
              toWalletId: destWalletId,
            })
          );
        }
        return withWalletNames(created);
      });
    } catch (err) {
      rethrowCreate(err);
    }
  }

  /**
   * Update a transaction with reverse-then-apply semantics: reverse the persisted
   * original effect, update the row, apply the new effect — atomically. Reversal
   * derives from the stored row, never from request data. Installment rows and
   * legacy (destination-less) transfers are refused rather than re-balanced.
   */
  async function updateTransaction(input: UpdateTransactionInput): Promise<TransactionWithRelations> {
    const { userId, id, type, amount, description, date, categoryId, walletId, toWalletId } = input;

    if (type && !VALID_TYPES.includes(type)) {
      throw new TransactionError(`Invalid type. Allowed: ${VALID_TYPES.join(', ')}`, 400, 'BAD_REQUEST');
    }
    const parsedAmount = amount !== undefined
      ? positiveMoney(amount, 'amount must be a positive number', 'INVALID_AMOUNT')
      : undefined;

    let parsedDate: Date | undefined;
    if (date) {
      try {
        parsedDate = parseBusinessDate(date, reportingConfig.timezone);
      } catch (error) {
        throw new TransactionError(error instanceof Error ? error.message : 'date must be a valid date', 400, 'BAD_REQUEST');
      }
    }

    const existing = await db.transaction.findFirst({ where: { id, userId } });
    if (!existing) {
      throw new TransactionError(`Transaction with id ${id} not found`, 404, 'TRANSACTION_NOT_FOUND');
    }
    // Installments are managed as a unit; editing the generated row would desync
    // grandTotal vs. the stored monthly amount.
    if (existing.isInstallment) {
      throw new TransactionError('Transaksi cicilan tidak bisa diubah langsung', 409, 'CONFLICT');
    }
    if (input.isInstallment === true) {
      throw new TransactionError('Tidak bisa mengubah transaksi biasa menjadi cicilan', 400, 'BAD_REQUEST');
    }
    // A legacy transfer has no destination to re-balance — refuse rather than drift.
    if (existing.type === 'TRANSFER' && !existing.toWalletId) {
      throw new TransactionError('Transfer lama tidak bisa diubah; hapus lalu buat ulang', 409, 'CONFLICT');
    }

    const newType = (type ?? existing.type) as FinancialTxType;
    const newAmount = parsedAmount ?? existing.amount;
    const newWalletId = walletId ?? existing.walletId;
    const newToWalletId = newType === 'TRANSFER' ? (toWalletId ?? existing.toWalletId ?? null) : null;

    // Fetch the target wallet whenever it might change (explicit walletId) or its
    // type needs checking (type flips to INCOME, even onto the unchanged wallet).
    if (newType !== 'TRANSFER' && (walletId || newType === 'INCOME')) {
      const targetWallet = await db.wallet.findFirst({ where: { id: newWalletId, userId }, select: { id: true, type: true } });
      if (!targetWallet) {
        throw new TransactionError('Wallet tidak ditemukan', 404, 'WALLET_NOT_FOUND');
      }
      if (newType === 'INCOME' && classifyWalletForNetWorth(targetWallet.type) === 'DEBT') {
        throw new TransactionError('Pemasukan tidak bisa dicatat ke wallet utang (kartu kredit, paylater, atau pinjaman)', 400, 'BAD_REQUEST');
      }
    }

    if (newType === 'TRANSFER') {
      if (!newToWalletId) {
        throw new TransactionError('toWalletId is required for TRANSFER transactions', 400, 'INVALID_TRANSFER');
      }
      if (newToWalletId === newWalletId) {
        throw new TransactionError('Wallet asal dan tujuan tidak boleh sama', 400, 'INVALID_TRANSFER');
      }
      const sourceWallet = await db.wallet.findFirst({
        where: { id: newWalletId, userId },
        select: { id: true, type: true, balance: true },
      });
      if (!sourceWallet) {
        throw new TransactionError('Wallet tidak ditemukan', 404, 'WALLET_NOT_FOUND');
      }
      if (!TRANSFER_SOURCE_TYPES.includes(sourceWallet.type)) {
        throw new TransactionError('Sumber transfer harus Kas, Bank, atau E-Wallet', 400, 'INVALID_TRANSFER');
      }
      if (sourceWallet.balance.lessThan(newAmount)) {
        throw new TransactionError('Saldo sumber tidak mencukupi', 400, 'INSUFFICIENT_FUNDS');
      }
      const destWallet = await db.wallet.findFirst({ where: { id: newToWalletId, userId }, select: { id: true, type: true } });
      if (!destWallet) {
        throw new TransactionError('Wallet tujuan tidak ditemukan', 404, 'WALLET_NOT_FOUND');
      }
      if (!TRANSFER_SOURCE_TYPES.includes(destWallet.type)) {
        throw new TransactionError(
          'Transfer ke wallet utang harus melalui pembayaran tagihan',
          400,
          'INVALID_TRANSFER',
        );
      }
    }

    if (newType === 'TRANSFER' && categoryId) {
      throw new TransactionError('Transfer tidak menggunakan kategori', 400, 'BAD_REQUEST');
    }
    if (newType !== 'TRANSFER' && categoryId !== undefined && !categoryId) {
      throw new TransactionError('categoryId wajib diisi untuk pemasukan dan pengeluaran', 400, 'BAD_REQUEST');
    }

    // Same ownership and type invariant as create.
    if (categoryId) {
      const category = await db.category.findFirst({ where: { id: categoryId, userId } });
      if (!category) {
        throw new TransactionError('Kategori tidak ditemukan', 404, 'NOT_FOUND');
      }
      if (category.type !== newType) {
        throw new TransactionError('Tipe kategori tidak sesuai dengan tipe transaksi', 400, 'BAD_REQUEST');
      }
    }

    try {
      return await db.$transaction(async (tx) => {
        // 1. Reverse the ORIGINAL effect from the persisted row.
        await applyBalanceDeltas(
          tx,
          reverseBalanceEffect({
            type: existing.type as FinancialTxType,
            amount: existing.amount,
            walletId: existing.walletId,
            toWalletId: existing.toWalletId,
          })
        );
        // 2. Update the row.
        const updated = await tx.transaction.update({
          where: { id },
          data: {
            ...(type !== undefined && { type }),
            ...(amount !== undefined && { amount: newAmount }),
            ...(description !== undefined && { description }),
            ...(parsedDate && { date: parsedDate }),
            ...(newType === 'TRANSFER'
              ? { categoryId: null }
              : categoryId !== undefined && { categoryId }),
            ...(walletId !== undefined && { walletId }),
            toWalletId: newToWalletId,
          },
          include: TRANSACTION_INCLUDE,
        });
        // 3. Apply the NEW effect.
        if (newType === 'TRANSFER') {
          const transferred = await applyTransferWithSufficientFunds(tx, {
            walletId: newWalletId,
            toWalletId: newToWalletId!,
            amount: newAmount,
          });
          if (!transferred) {
            throw new TransactionError('Saldo sumber tidak mencukupi', 400, 'INSUFFICIENT_FUNDS');
          }
        } else {
          await applyBalanceDeltas(
            tx,
            computeBalanceEffect({
              type: newType,
              amount: newAmount,
              walletId: newWalletId,
              toWalletId: newToWalletId,
            })
          );
        }
        return updated;
      });
    } catch (err) {
      if (err instanceof TransactionError) throw err;
      if ((err as { code?: string }).code === 'P2025') {
        throw new TransactionError(`Transaction with id ${id} not found`, 404, 'TRANSACTION_NOT_FOUND');
      }
      throw err;
    }
  }

  /**
   * Delete a transaction, reversing its EXACT persisted effect (both transfer
   * sides; an installment's full grandTotal, not the monthly amount) and removing
   * the linked installment row. Reversal never trusts request data. Legacy
   * transfers are refused.
   */
  async function deleteTransaction(input: DeleteTransactionInput): Promise<DeleteTransactionResult> {
    const { userId, id } = input;

    const existing = await db.transaction.findFirst({
      where: { id, userId },
      include: { installment: { select: { id: true, grandTotal: true } } },
    });
    if (!existing) {
      throw new TransactionError(`Transaction with id ${id} not found`, 404, 'TRANSACTION_NOT_FOUND');
    }
    if (existing.type === 'TRANSFER' && !existing.toWalletId) {
      throw new TransactionError('Transfer lama tidak bisa dihapus otomatis; sesuaikan saldo manual', 409, 'CONFLICT');
    }

    try {
      await db.$transaction(async (tx) => {
        if (existing.isInstallment) {
          await applyBalanceDeltas(
            tx,
            reverseBalanceEffect({
              type: 'EXPENSE',
              amount: existing.amount,
              walletId: existing.walletId,
              isInstallment: true,
              installmentGrandTotal: existing.installment?.grandTotal ?? existing.amount,
            })
          );
          await tx.transaction.delete({ where: { id } });
          if (existing.installmentId) {
            await tx.installment.delete({ where: { id: existing.installmentId } });
          }
        } else {
          await applyBalanceDeltas(
            tx,
            reverseBalanceEffect({
              type: existing.type as FinancialTxType,
              amount: existing.amount,
              walletId: existing.walletId,
              toWalletId: existing.toWalletId,
            })
          );
          await tx.transaction.delete({ where: { id } });
        }
      });
      return { id };
    } catch (err) {
      if (err instanceof TransactionError) throw err;
      if ((err as { code?: string }).code === 'P2025') {
        throw new TransactionError(`Transaction with id ${id} not found`, 404, 'TRANSACTION_NOT_FOUND');
      }
      throw err;
    }
  }

  return { createTransaction, updateTransaction, deleteTransaction };
}

/** Production instance bound to the shared Prisma singleton. */
export const transactionService = createTransactionService(prisma);
export type TransactionService = ReturnType<typeof createTransactionService>;
