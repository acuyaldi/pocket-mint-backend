import type { MonthlySpendingSummaryOutput } from './handlers/monthly-spending-summary.handler';
export declare function renderCommittedTransaction(amount: number, wallet: string | undefined, description: string | null): string;
export declare function renderMonthlySpendingSummary(data: MonthlySpendingSummaryOutput): string;
