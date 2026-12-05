import { computeGraceWindow } from './dunning.js';

export function isPastGrace(daysOverdue: number, plan: string): boolean {
    return daysOverdue > computeGraceWindow(plan, true);
}
