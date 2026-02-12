import type { LeafStep, RunContext, StepResult } from "../types.js";
import type { InterpolationContext } from "../parser/interpolate.js";
import { executeLeafWithControls } from "./leaf.js";
import type { ExecutionDisambiguators } from "./leaf.js";
import type { ParallelProgress, TerminalStepStatus } from "./progress.js";
import {
  addUniqueStepResultId,
  loadCompositionalProgressOrThrow,
  loadRecordedStepResultsOrThrow,
  writeCompositionalProgress,
} from "./progress.js";

export interface ParallelExecutionOptions {
  progressStepId?: string;
  resumeFromProgress?: boolean;
  executionContext?: ExecutionDisambiguators;
}

/**
 * Execute a group of steps in parallel.
 * Returns results for all steps, including failures.
 */
export async function executeParallel(
  steps: LeafStep[],
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  onStepStart?: (stepId: string) => void,
  onStepComplete?: (result: StepResult) => void,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  options?: ParallelExecutionOptions
): Promise<StepResult[]> {
  let progress: ParallelProgress | undefined;
  let historicalResults: StepResult[] = [];

  if (options?.progressStepId) {
    if (options.resumeFromProgress) {
      progress = await loadCompositionalProgressOrThrow(
        ctx.workspacePath,
        options.progressStepId,
        "parallel"
      );
      validateParallelProgress(progress, steps);
      historicalResults = await loadRecordedStepResultsOrThrow(
        ctx.workspacePath,
        progress.stepId,
        progress.result_step_ids
      );
    } else {
      progress = {
        version: 1,
        stepType: "parallel",
        stepId: options.progressStepId,
        updatedAt: new Date().toISOString(),
        members: steps.map((step) => step.id),
        member_status: {},
        result_step_ids: [],
        status: "running",
      };
      await writeCompositionalProgress(ctx.workspacePath, progress);
    }
  }

  const stepsToRun = progress
    ? steps.filter((step) => progress.member_status[step.id] === undefined)
    : steps;

  if (stepsToRun.length === 0) {
    if (progress) {
      progress.status = deriveParallelStatus(progress);
      await writeCompositionalProgress(ctx.workspacePath, progress);
    }
    return historicalResults;
  }

  const promises = stepsToRun.map(async (step) => {
    onStepStart?.(step.id);
    const result = await executeLeafWithControls(step, ctx, interpolationCtx, {
      onRetry: onStepRetrying,
      executionContext: options?.executionContext,
    });
    if (progress) {
      progress.member_status[step.id] = asTerminalStatus(result.status);
      addUniqueStepResultId(progress.result_step_ids, result.stepId);
      progress.status = deriveParallelStatus(progress);
      await writeCompositionalProgress(ctx.workspacePath, progress);
    }
    onStepComplete?.(result);
    return result;
  });

  const newResults = await Promise.all(promises);

  if (progress) {
    progress.status = deriveParallelStatus(progress);
    await writeCompositionalProgress(ctx.workspacePath, progress);
  }

  return [...historicalResults, ...newResults];
}

/**
 * Execute steps with a concurrency limit.
 */
export async function executeParallelWithLimit(
  steps: LeafStep[],
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  concurrency: number,
  onStepStart?: (stepId: string) => void,
  onStepComplete?: (result: StepResult) => void,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const queue = [...steps];

  async function worker() {
    while (queue.length > 0) {
      const step = queue.shift()!;
      onStepStart?.(step.id);
      const result = await executeLeafWithControls(step, ctx, interpolationCtx, {
        onRetry: onStepRetrying,
        executionContext,
      });
      onStepComplete?.(result);
      results.push(result);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, steps.length) },
    () => worker()
  );

  await Promise.all(workers);

  return results;
}

function validateParallelProgress(progress: ParallelProgress, steps: LeafStep[]): void {
  const expectedMembers = new Set(steps.map((step) => step.id));
  const recordedMembers = new Set(progress.members);

  for (const member of expectedMembers) {
    if (!recordedMembers.has(member)) {
      throw new Error(
        `Resume recoverability error: progress metadata for step "${progress.stepId}" is incompatible with current parallel members`
      );
    }
  }
  for (const member of recordedMembers) {
    if (!expectedMembers.has(member)) {
      throw new Error(
        `Resume recoverability error: progress metadata for step "${progress.stepId}" is incompatible with current parallel members`
      );
    }
  }

  for (const member of Object.keys(progress.member_status)) {
    if (!expectedMembers.has(member)) {
      throw new Error(
        `Resume recoverability error: progress metadata for step "${progress.stepId}" contains unknown member "${member}"`
      );
    }
  }

  for (const resultStepId of progress.result_step_ids) {
    if (!expectedMembers.has(resultStepId)) {
      throw new Error(
        `Resume recoverability error: progress metadata for step "${progress.stepId}" contains unknown result step "${resultStepId}"`
      );
    }
  }
}

function deriveParallelStatus(progress: ParallelProgress): ParallelProgress["status"] {
  const statuses = Object.values(progress.member_status);
  if (statuses.includes("failed")) {
    return "failed";
  }
  if (statuses.length === progress.members.length) {
    return "completed";
  }
  return "running";
}

function asTerminalStatus(status: StepResult["status"]): TerminalStepStatus {
  if (
    status === "completed" ||
    status === "failed" ||
    status === "failed-continued" ||
    status === "skipped"
  ) {
    return status;
  }
  throw new Error(`Internal error: non-terminal step status "${status}" cannot be persisted`);
}
