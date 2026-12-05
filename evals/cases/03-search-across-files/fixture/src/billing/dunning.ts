import { addDays } from '../util/dates.js';

/**
 * How long an overdue account stays active before suspension, in days.
 * Enterprise plans get a longer window than self-serve.
 */
export function computeGraceWindow(plan: string, isDelinquent: boolean): number {
    if (!isDelinquent) return 0;
    return plan === 'enterprise' ? 30 : 7;
}

export function suspensionDate(from: Date, plan: string): Date {
    return addDays(from, computeGraceWindow(plan, true));
}
