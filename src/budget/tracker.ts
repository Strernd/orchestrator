import type { BudgetConfig } from "../types.js";

export class BudgetTracker {
  private totalSpent = 0;
  private stepSpend = new Map<string, number>();
  private config: BudgetConfig;
  private warned = false;

  constructor(config?: BudgetConfig) {
    this.config = config ?? {};
  }

  /**
   * Record spend for a step. Returns whether the budget is exceeded.
   */
  record(stepId: string, costUsd: number): { exceeded: boolean; warning: boolean } {
    this.totalSpent += costUsd;
    this.stepSpend.set(
      stepId,
      (this.stepSpend.get(stepId) ?? 0) + costUsd
    );

    let warning = false;
    if (
      this.config.warn_at_usd &&
      !this.warned &&
      this.totalSpent > this.config.warn_at_usd
    ) {
      this.warned = true;
      warning = true;
    }

    const exceeded =
      this.config.max_total_usd !== undefined &&
      this.totalSpent > this.config.max_total_usd;

    return { exceeded, warning };
  }

  getTotalSpent(): number {
    return this.totalSpent;
  }

  getStepSpend(stepId: string): number {
    return this.stepSpend.get(stepId) ?? 0;
  }

  getRemainingBudget(): number | undefined {
    if (this.config.max_total_usd === undefined) return undefined;
    return Math.max(0, this.config.max_total_usd - this.totalSpent);
  }

  getSummary(): { totalSpent: number; maxBudget?: number; stepBreakdown: Record<string, number> } {
    return {
      totalSpent: this.totalSpent,
      maxBudget: this.config.max_total_usd,
      stepBreakdown: Object.fromEntries(this.stepSpend),
    };
  }
}
