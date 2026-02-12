import chalk from "chalk";
import ora, { type Ora } from "ora";
import type { StepResult } from "../types.js";

export interface Reporter {
  workflowStarted(name: string, runId: string, workspacePath: string): void;
  stepStarted(
    stepId: string,
    type: "simple" | "parallel" | "for-each" | "branch" | "loop",
    count?: number
  ): void;
  subStepStarted(parentId: string, subStepId: string): void;
  subStepCompleted(parentId: string, result: StepResult): void;
  stepCompleted(result: StepResult): void;
  stepFailed(stepId: string, error: string): void;
  stepSkipped(stepId: string, reason: string): void;
  stepRetrying(
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ): void;
  budgetWarning(totalSpent: number, warnAt: number): void;
  budgetExceeded(totalSpent: number, maxBudget: number): void;
  runCompleted(
    status: string,
    budget: { totalSpent: number; maxBudget?: number; stepBreakdown: Record<string, number> }
  ): void;
}

interface ActiveGroup {
  parentId: string;
  running: Set<string>;
  completed: number;
  failed: number;
  total: number;
}

/**
 * Interactive terminal reporter with spinners and colors.
 */
export class TerminalReporter implements Reporter {
  private spinner: Ora | null = null;
  private startTime = 0;
  private completedSteps = 0;
  private totalSteps: number;
  private activeGroup: ActiveGroup | null = null;

  constructor(totalSteps?: number) {
    this.totalSteps = totalSteps ?? 0;
  }

  workflowStarted(name: string, runId: string, workspacePath: string): void {
    console.log();
    console.log(chalk.bold(`  ${name}`));
    console.log(chalk.dim(`  Run: ${runId}`));
    console.log(chalk.dim(`  Workspace: ${workspacePath}`));
    console.log();
    this.startTime = Date.now();
  }

  stepStarted(
    stepId: string,
    type: "simple" | "parallel" | "for-each" | "branch" | "loop",
    count?: number
  ): void {
    this.stopSpinner();

    if (type === "simple") {
      this.spinner = ora({
        text: stepId,
        prefixText: "  ",
      }).start();
    } else {
      // Group step — print header, track sub-steps
      const typeLabel = chalk.dim(`[${type} x${count ?? "?"}]`);
      console.log(`  ${chalk.cyan("↳")} ${stepId} ${typeLabel}`);

      this.activeGroup = {
        parentId: stepId,
        running: new Set(),
        completed: 0,
        failed: 0,
        total: count ?? 0,
      };
    }
  }

  subStepStarted(parentId: string, subStepId: string): void {
    if (this.activeGroup) {
      this.activeGroup.running.add(subStepId);
      this.updateGroupSpinner();
    }
  }

  subStepCompleted(parentId: string, result: StepResult): void {
    if (!this.activeGroup) return;

    this.stopSpinner();
    this.activeGroup.running.delete(result.stepId);

    if (result.status === "completed") {
      this.activeGroup.completed++;
      const cost = result.costUsd ? chalk.dim(` $${result.costUsd.toFixed(4)}`) : "";
      const dur = chalk.dim(` ${formatDuration(result.durationMs)}`);
      console.log(`    ${chalk.green("✓")} ${shortId(result.stepId)}${dur}${cost}`);
    } else {
      this.activeGroup.failed++;
      console.log(`    ${chalk.red("✗")} ${shortId(result.stepId)}`);
      if (result.error) {
        console.log(chalk.red(`      ${result.error}`));
      }
    }

    // Restart spinner if more sub-steps running
    if (this.activeGroup.running.size > 0) {
      this.updateGroupSpinner();
    }
  }

  stepCompleted(result: StepResult): void {
    this.stopSpinner();

    this.completedSteps++;
    if (this.activeGroup) {
      // Group step done — sub-steps already printed
      this.activeGroup = null;
    } else {
      // Simple step
      const cost = result.costUsd ? chalk.dim(` $${result.costUsd.toFixed(4)}`) : "";
      const dur = chalk.dim(` ${formatDuration(result.durationMs)}`);
      const progress = this.totalSteps > 0
        ? chalk.dim(` [${this.completedSteps}/${this.totalSteps}]`)
        : "";
      if (result.status === "failed-continued") {
        console.log(`  ${chalk.yellow("!")} ${result.stepId}${dur}${cost}${progress} ${chalk.dim("(continued)")}`);
      } else {
        console.log(`  ${chalk.green("✓")} ${result.stepId}${dur}${cost}${progress}`);
      }
    }
  }

  stepFailed(stepId: string, error: string): void {
    this.stopSpinner();
    this.completedSteps++;

    if (this.activeGroup) {
      // Group failure — sub-steps already printed
      this.activeGroup = null;
    }

    console.log(`  ${chalk.red("✗")} ${stepId}`);
    console.log(chalk.red(`    ${error}`));
  }

  stepSkipped(stepId: string, reason: string): void {
    this.completedSteps++;
    console.log(`  ${chalk.dim("○")} ${chalk.dim(stepId)} ${chalk.dim(`(${reason})`)}`);
  }

  stepRetrying(
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ): void {
    console.log(
      `  ${chalk.yellow("↻")} ${stepId} ${chalk.dim(`retry ${attempt}/${maxAttempts} in ${formatDuration(delayMs)}`)}`
    );
  }

  budgetWarning(totalSpent: number, warnAt: number): void {
    console.log();
    console.log(
      chalk.yellow(
        `  ⚠ Budget warning: $${totalSpent.toFixed(2)} spent (warning threshold: $${warnAt.toFixed(2)})`
      )
    );
    console.log();
  }

  budgetExceeded(totalSpent: number, maxBudget: number): void {
    console.log();
    console.log(
      chalk.red(
        `  ✗ Budget exceeded: $${totalSpent.toFixed(2)} spent (limit: $${maxBudget.toFixed(2)}). Aborting.`
      )
    );
    console.log();
  }

  runCompleted(
    status: string,
    budget: { totalSpent: number; maxBudget?: number; stepBreakdown: Record<string, number> }
  ): void {
    console.log();
    const elapsed = formatDuration(Date.now() - this.startTime);
    const statusColor =
      status === "completed" ? chalk.green : status === "partial" ? chalk.yellow : chalk.red;

    console.log(chalk.bold("  ─── Summary ───────────────────────────────────"));
    console.log(`  Status:   ${statusColor(status)}`);
    console.log(`  Duration: ${elapsed}`);
    console.log(`  Cost:     $${budget.totalSpent.toFixed(4)}`);
    if (budget.maxBudget) {
      console.log(
        `  Budget:   $${budget.totalSpent.toFixed(2)} / $${budget.maxBudget.toFixed(2)}`
      );
    }
    console.log();
  }

  private updateGroupSpinner(): void {
    if (!this.activeGroup || this.activeGroup.running.size === 0) return;

    this.stopSpinner();
    const { running, completed, failed, total } = this.activeGroup;
    const done = completed + failed;
    const ids = [...running].map(shortId);
    const progress = total > 0 ? chalk.dim(` [${done}/${total}]`) : "";
    this.spinner = ora({
      text: `${chalk.dim(ids.join(", "))}${progress}`,
      prefixText: "   ",
    }).start();
  }

  private stopSpinner(): void {
    if (this.spinner) {
      this.spinner.stop();
      this.spinner = null;
    }
  }
}

/**
 * Shorten a sub-step ID: "write-usecases-001" → "001"
 */
function shortId(id: string): string {
  const match = id.match(/-(\d{3})$/);
  return match ? match[1] : id;
}

/**
 * Silent reporter for programmatic use.
 */
export class SilentReporter implements Reporter {
  workflowStarted(): void {}
  stepStarted(): void {}
  subStepStarted(): void {}
  subStepCompleted(): void {}
  stepCompleted(): void {}
  stepFailed(): void {}
  stepSkipped(): void {}
  stepRetrying(): void {}
  budgetWarning(): void {}
  budgetExceeded(): void {}
  runCompleted(): void {}
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}
