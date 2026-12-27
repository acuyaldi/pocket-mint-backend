import { Prisma, WalletType } from '../generated/prisma/client';

export function classifyWalletForNetWorth(type: string): 'ASSET' | 'DEBT' {
  switch (type) {
    case 'CASH':
    case 'BANK':
    case 'E_WALLET':
      return 'ASSET';
    case 'CREDIT_CARD':
    case 'PAYLATER':
    case 'LOAN':
      return 'DEBT';
    default:
      throw new Error(`Unsupported wallet type: ${type}`);
  }
}

export const ASSET_WALLET_TYPES = Object.freeze(
  Object.values(WalletType).filter(type => classifyWalletForNetWorth(type) === 'ASSET'),
);

export interface WalletInput {
  type: string;
  balance: Prisma.Decimal;
}

/**
 * Menghitung net worth, total aset, dan total utang dari array wallet.
 * Menggunakan Prisma.Decimal untuk presisi finansial.
 *
 * PD-001 (Approved): Net Worth = Total Assets − Total Outstanding Debt,
 * evaluated over the same wallet snapshot (one Reporting Cutoff). May be
 * negative; never clamped. Installment debt is already locked into the debt
 * wallet's outstanding balance at creation, so it is counted exactly once
 * here — no separate installment term may be subtracted again.
 */
export function calculateNetWorth(wallets: WalletInput[]) {
  let totalAset = new Prisma.Decimal(0);
  let totalUtang = new Prisma.Decimal(0);

  for (const w of wallets) {
    if (classifyWalletForNetWorth(w.type) === 'ASSET') {
      totalAset = totalAset.plus(w.balance);
    } else {
      // Outstanding debt = absolute value of the negative balance
      totalUtang = totalUtang.plus(w.balance.abs());
    }
  }

  const netWorth = totalAset.minus(totalUtang);

  return {
    totalAset,
    totalUtang,
    netWorth,
  };
}
