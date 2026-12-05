import { computeGraceWindow } from '../billing/dunning.js';

export function canStillLogIn(daysOverdue: number, plan: string): boolean {
    return daysOverdue <= computeGraceWindow(plan, true);
}
