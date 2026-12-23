// ============================================================
// Financial balance-effect domain
// ------------------------------------------------------------
// Single source of truth for how a transaction moves money between
// wallets. Create, update, delete, and reconciliation all derive their
// deltas from here so the create-time effect and its reversal can never
// disagree (Invariant 2 — exact reversal; Invariant 4 — transfer symmetry).
//
// This module is pure domain logic:
//   - no HTTP, no Express, no auth
//   - no Prisma client instantiation; `applyBalanceDeltas` operates on an
//     already-open transaction client passed in by the caller (Invariant 1).
// ============================================================

import { Prisma } from '../generated/prisma/client';

export type FinancialTxType = 'INCOME' | 'EXPENSE' | 'TRANSFER';

/**
 * A signed balance change for a single wallet. `amount` is signed:
 * positive credits the wallet, negative debits it. Applying a delta is
 * always `balance += amount`, so reversal is simply negation.
 */
export interface WalletDelta {
  walletId: string;
  amount: Prisma.Decimal;
}

/**
 * Persistence-independent view of a transaction's money movement. Built
 * from a stored Transaction row (for reversal) or from validated request
 * data (for a new effect) — never from a mix of the two.
 */
export interface BalanceEffectInput {
  type: FinancialTxType;
  /** The transaction's stored `amount` (monthly portion for installments). */
  amount: Prisma.Decimal;
  /** Source wallet: credited by INCOME, debited by EXPENSE/TRANSFER. */
  walletId: string;
  /** Destination wallet — required for TRANSFER, ignored otherwise. */
  toWalletId?: string | null;
  /** True when this expense is backed by an Installment row. */
  isInstallment?: boolean;
  /**
   * The linked installment's `grandTotal` (principal + interest). An
   * installment locks the wallet for the FULL debt at create time even
   * though the transaction row only stores the monthly amount, so its
   * balance effect must use grandTotal, not `amount` (fixes C2).
   */
  installmentGrandTotal?: Prisma.Decimal | null;
}

const ZERO = new Prisma.Decimal(0);

/**
 * Core delta calculator. In `strict` mode a TRANSFER without a destination
 * throws (controllers must never half-apply a transfer). In non-strict mode
 * (reconciliation over historical data) a destination-less transfer applies
 * only the source side so legacy rows don't abort a whole audit.
 */
function balanceDeltas(input: BalanceEffectInput, strict: boolean): WalletDelta[] {
  const { type, walletId } = input;

  // Installments short-circuit the type switch: the wallet was debited by the
  // full grandTotal regardless of the stored monthly `amount`.
  if (input.isInstallment) {
    const grand = input.installmentGrandTotal ?? null;
    if (grand === null) {
      if (strict) throw new Error('installment balance effect requires installmentGrandTotal');
      // Fall back to the stored amount so reconciliation still produces a value.
      return [{ walletId, amount: input.amount.negated() }];
    }
    return [{ walletId, amount: grand.negated() }];
  }

  switch (type) {
    case 'INCOME':
      return [{ walletId, amount: input.amount }];
    case 'EXPENSE':
      return [{ walletId, amount: input.amount.negated() }];
    case 'TRANSFER': {
      const deltas: WalletDelta[] = [{ walletId, amount: input.amount.negated() }];
      if (input.toWalletId) {
        deltas.push({ walletId: input.toWalletId, amount: input.amount });
      } else if (strict) {
        throw new Error('TRANSFER balance effect requires toWalletId');
      }
      return deltas;
    }
    default: {
      // Exhaustiveness guard: adding a TransactionType without handling it here
      // is a compile error, and an unexpected runtime value throws.
      const never: never = type;
      throw new Error(`Unsupported transaction type: ${String(never)}`);
    }
  }
}

/** Deltas to apply when a transaction is created. Strict: transfers need a destination. */
export function computeBalanceEffect(input: BalanceEffectInput): WalletDelta[] {
  return balanceDeltas(input, true);
}

/** Deltas to undo a persisted transaction's effect — the exact negation of create. */
export function reverseBalanceEffect(input: BalanceEffectInput): WalletDelta[] {
  return computeBalanceEffect(input).map((d) => ({ walletId: d.walletId, amount: d.amount.negated() }));
}

/** Minimal shape of a Prisma transaction client needed to apply deltas. */
export interface WalletBalanceClient {
  wallet: {
    update(args: {
      where: { id: string };
      data: { balance: { increment: Prisma.Decimal } };
    }): Promise<unknown>;
  };
}

export interface ConditionalTransferClient extends WalletBalanceClient {
  wallet: WalletBalanceClient['wallet'] & {
    updateMany(args: {
      where: { id: string; balance: { gte: Prisma.Decimal } };
      data: { balance: { decrement: Prisma.Decimal } };
    }): Promise<{ count: number }>;
  };
}

/**
 * Atomically debit a transfer source only while it still has enough balance,
 * then credit the destination. The caller must run this inside a transaction;
 * `false` means another writer consumed the available balance first.
 */
export async function applyTransferWithSufficientFunds(
  txClient: ConditionalTransferClient,
  input: { walletId: string; toWalletId: string; amount: Prisma.Decimal },
): Promise<boolean> {
  const debited = await txClient.wallet.updateMany({
    where: { id: input.walletId, balance: { gte: input.amount } },
    data: { balance: { decrement: input.amount } },
  });
  if (debited.count !== 1) return false;

  await txClient.wallet.update({
    where: { id: input.toWalletId },
    data: { balance: { increment: input.amount } },
  });
  return true;
}

/**
 * Apply signed deltas to wallet balances using atomic DB increments
 * (Invariant 6 — no read-modify-write race). MUST be called inside an
 * existing `$transaction` so all wallet writes commit or roll back together.
 */
export async function applyBalanceDeltas(
  txClient: WalletBalanceClient,
  deltas: WalletDelta[]
): Promise<void> {
  for (const delta of deltas) {
    if (delta.amount.isZero()) continue;
    await txClient.wallet.update({
      where: { id: delta.walletId },
      data: { balance: { increment: delta.amount } },
    });
  }
}

// ------------------------------------------------------------
// Reconciliation (read-only, for tests and the audit script)
// ------------------------------------------------------------

/** A ledger row as needed to recompute an expected balance. */
export interface LedgerTransaction {
  type: FinancialTxType;
  amount: Prisma.Decimal;
  walletId: string;
  toWalletId?: string | null;
  isInstallment?: boolean;
  installmentId?: string | null;
}

export interface WalletSnapshot {
  id: string;
  initialBalance: Prisma.Decimal;
  balance: Prisma.Decimal;
}

export interface WalletReconciliation {
  walletId: string;
  stored: Prisma.Decimal;
  expected: Prisma.Decimal;
  drift: Prisma.Decimal; // stored - expected; zero when consistent
}

/**
 * Recompute each wallet's expected balance from its opening balance plus the
 * signed effect of every transaction, then report the drift versus the stored
 * running total. Pure and deterministic; never mutates anything.
 *
 * `grandTotalByInstallment` supplies the full debt for installment expenses.
 */
export function reconcileWalletBalances(
  wallets: WalletSnapshot[],
  transactions: LedgerTransaction[],
  grandTotalByInstallment: Map<string, Prisma.Decimal> = new Map()
): WalletReconciliation[] {
  const expected = new Map<string, Prisma.Decimal>();
  for (const w of wallets) expected.set(w.id, w.initialBalance);

  const add = (walletId: string, amount: Prisma.Decimal) => {
    if (!expected.has(walletId)) return; // ignore effects on unknown wallets
    expected.set(walletId, expected.get(walletId)!.plus(amount));
  };

  for (const tx of transactions) {
    const grand = tx.isInstallment && tx.installmentId
      ? grandTotalByInstallment.get(tx.installmentId) ?? null
      : null;
    const deltas = balanceDeltas(
      {
        type: tx.type,
        amount: tx.amount,
        walletId: tx.walletId,
        toWalletId: tx.toWalletId,
        isInstallment: tx.isInstallment,
        installmentGrandTotal: grand,
      },
      false
    );
    for (const d of deltas) add(d.walletId, d.amount);
  }

  return wallets.map((w) => {
    const exp = expected.get(w.id) ?? ZERO;
    return { walletId: w.id, stored: w.balance, expected: exp, drift: w.balance.minus(exp) };
  });
}
