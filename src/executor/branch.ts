import type {
  BranchProgress,
  LoopProgress,
} from "./progress.js";
import {
  addUniqueStepResultId,
  loadCompositionalProgressOrThrow,
  loadRecordedStepResultsOrThrow,
  writeCompositionalProgress,
} from "./progress.js";
import type {
  BranchStep,
  LeafStep,
  LoopStep,
  RunContext,
  StepDefinition,
  StepResult,
} from "../types.js";
import {
  isBranchStep,
  isForEachStep,
  isLeafStep,
  isLoopStep,
  isParallelGroupStep,
} from "../types.js";
import { interpolate } from "../parser/interpolate.js";
import type { InterpolationContext } from "../parser/interpolate.js";
import { executeForEach } from "./for-each.js";
import { executeLeafWithControls } from "./leaf.js";
import type { ExecutionDisambiguators } from "./leaf.js";
import { executeParallel } from "./parallel.js";
import { evaluateCondition } from "./condition.js";
import { loadStructuredSource } from "./source.js";

interface StepCallbacks {
  onStepStart?: (stepId: string) => void;
  onStepComplete?: (result: StepResult) => void;
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void;
}

export interface CompositionalExecutionOptions {
  progressStepId?: string;
  resumeFromProgress?: boolean;
}

/**
 * Execute a branch step: evaluate the condition against structured data,
 * then run the `then` or `else` steps.
 */
export async function executeBranch(
  step: BranchStep,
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
  options?: CompositionalExecutionOptions,
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  const callbacks: StepCallbacks = {
    onStepStart,
    onStepComplete,
    onStepRetrying,
  };

  if (!options?.progressStepId) {
    return executeBranchWithoutProgress(
      step,
      ctx,
      interpolationCtx,
      callbacks,
      executionContext
    );
  }

  let progress: BranchProgress;
  let historicalResults: StepResult[] = [];

  if (options.resumeFromProgress) {
    progress = await loadCompositionalProgressOrThrow(
      ctx.workspacePath,
      options.progressStepId,
      "branch"
    );
    historicalResults = await loadRecordedStepResultsOrThrow(
      ctx.workspacePath,
      step.id,
      progress.result_step_ids
    );
  } else {
    const chosenBranch = await evaluateBranchChoice(step, ctx, interpolationCtx);
    progress = {
      version: 1,
      stepType: "branch",
      stepId: options.progressStepId,
      updatedAt: new Date().toISOString(),
      chosen_branch: chosenBranch,
      next_step_index: 0,
      result_step_ids: [],
      status: "running",
    };
    await writeCompositionalProgress(ctx.workspacePath, progress);
  }

  const combined = await executeBranchWithProgress(
    step,
    ctx,
    interpolationCtx,
    callbacks,
    progress,
    historicalResults,
    executionContext
  );
  progress.status = combined.some((result) => result.status === "failed")
    ? "failed"
    : "completed";
  await writeCompositionalProgress(ctx.workspacePath, progress);
  return combined;
}

export async function executeLoop(
  step: LoopStep,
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
  options?: CompositionalExecutionOptions,
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  const callbacks: StepCallbacks = {
    onStepStart,
    onStepComplete,
    onStepRetrying,
  };

  if (!options?.progressStepId) {
    return executeLoopWithoutProgress(
      step,
      ctx,
      interpolationCtx,
      callbacks,
      executionContext
    );
  }

  let progress: LoopProgress;
  let historicalResults: StepResult[] = [];

  if (options.resumeFromProgress) {
    progress = await loadCompositionalProgressOrThrow(
      ctx.workspacePath,
      options.progressStepId,
      "loop"
    );
    if (progress.max_iterations !== step.loop.max_iterations) {
      throw new Error(
        `Resume recoverability error: loop progress metadata for step "${step.id}" is incompatible with current max_iterations`
      );
    }
    historicalResults = await loadRecordedStepResultsOrThrow(
      ctx.workspacePath,
      step.id,
      progress.result_step_ids
    );
  } else {
    progress = {
      version: 1,
      stepType: "loop",
      stepId: options.progressStepId,
      updatedAt: new Date().toISOString(),
      max_iterations: step.loop.max_iterations,
      next_iteration: 1,
      next_body_index: 0,
      result_step_ids: [],
      status: "running",
    };
    await writeCompositionalProgress(ctx.workspacePath, progress);
  }

  const combined = await executeLoopWithProgress(
    step,
    ctx,
    interpolationCtx,
    callbacks,
    progress,
    historicalResults,
    executionContext
  );
  progress.status = combined.some((result) => result.status === "failed")
    ? "failed"
    : "completed";
  await writeCompositionalProgress(ctx.workspacePath, progress);
  return combined;
}

async function executeBranchWithoutProgress(
  step: BranchStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  callbacks: StepCallbacks,
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  const chosenBranch = await evaluateBranchChoice(step, ctx, interpolationCtx);
  const chosen = chosenBranch === "then" ? step.branch.then ?? [] : step.branch.else ?? [];
  const skipped = chosenBranch === "then" ? step.branch.else ?? [] : step.branch.then ?? [];

  const results = await executeStepListSequential(
    chosen,
    ctx,
    interpolationCtx,
    callbacks,
    executionContext
  );

  for (const skippedLeaf of collectSkippableSteps(skipped)) {
    results.push({
      stepId: skippedLeaf.id,
      templateStepId: skippedLeaf.id,
      status: "skipped",
      outputPath: skippedLeaf.output,
      durationMs: 0,
    });
  }

  return results;
}

async function executeBranchWithProgress(
  step: BranchStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  callbacks: StepCallbacks,
  progress: BranchProgress,
  historicalResults: StepResult[],
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  const chosen = progress.chosen_branch === "then"
    ? step.branch.then ?? []
    : step.branch.else ?? [];
  const skipped = progress.chosen_branch === "then"
    ? step.branch.else ?? []
    : step.branch.then ?? [];

  if (progress.next_step_index > chosen.length) {
    throw new Error(
      `Resume recoverability error: progress metadata for step "${step.id}" contains out-of-range branch cursor`
    );
  }

  const results = [...historicalResults];
  const seenStepIds = new Set(results.map((result) => result.stepId));

  for (let i = progress.next_step_index; i < chosen.length; i++) {
    const chosenStep = chosen[i];
    const stepResults = await executeStepDefinition(
      chosenStep,
      ctx,
      interpolationCtx,
      callbacks,
      executionContext
    );
    updateInterpolationFromResults(interpolationCtx, stepResults);

    for (const result of stepResults) {
      if (!seenStepIds.has(result.stepId)) {
        results.push(result);
        seenStepIds.add(result.stepId);
      }
      addUniqueStepResultId(progress.result_step_ids, result.stepId);
    }

    progress.next_step_index = i + 1;
    progress.status = stepResults.some((result) => result.status === "failed")
      ? "failed"
      : "running";
    await writeCompositionalProgress(ctx.workspacePath, progress);

    const hasHardFailure = stepResults.some((result) => result.status === "failed");
    if (hasHardFailure) {
      for (const skippedStep of collectSkippableSteps(chosen.slice(i + 1))) {
        if (seenStepIds.has(skippedStep.id)) continue;

        const skippedResult: StepResult = {
          stepId: skippedStep.id,
          templateStepId: skippedStep.id,
          status: "skipped",
          outputPath: skippedStep.output,
          durationMs: 0,
        };
        results.push(skippedResult);
        seenStepIds.add(skippedResult.stepId);
        addUniqueStepResultId(progress.result_step_ids, skippedResult.stepId);
      }

      progress.next_step_index = chosen.length;
      progress.status = "failed";
      await writeCompositionalProgress(ctx.workspacePath, progress);
      break;
    }
  }

  for (const skippedLeaf of collectSkippableSteps(skipped)) {
    if (seenStepIds.has(skippedLeaf.id)) continue;

    const skippedResult: StepResult = {
      stepId: skippedLeaf.id,
      templateStepId: skippedLeaf.id,
      status: "skipped",
      outputPath: skippedLeaf.output,
      durationMs: 0,
    };
    results.push(skippedResult);
    seenStepIds.add(skippedResult.stepId);
    addUniqueStepResultId(progress.result_step_ids, skippedResult.stepId);
  }

  progress.next_step_index = chosen.length;
  await writeCompositionalProgress(ctx.workspacePath, progress);
  return results;
}

async function executeLoopWithoutProgress(
  step: LoopStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  callbacks: StepCallbacks,
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const maxIterations = step.loop.max_iterations;
  let iteration = 1;
  while (true) {
    const conditionExpr = interpolate(step.loop.condition, {
      ...interpolationCtx,
      loop: {
        iteration,
        max_iterations: maxIterations,
      },
    });

    const loopSource = step.loop.source
      ? await loadStructuredSource(
          ctx.workspacePath,
          interpolate(step.loop.source, interpolationCtx),
          interpolationCtx
        )
      : undefined;

    const conditionContext = buildLoopConditionContext(loopSource, iteration, maxIterations);
    const shouldContinue = evaluateCondition(conditionExpr, conditionContext);

    if (!shouldContinue) {
      return results;
    }

    if (iteration > maxIterations) {
      results.push({
        stepId: step.id,
        templateStepId: step.id,
        stepType: "loop",
        status: "failed",
        error: `loop reached max_iterations (${step.loop.max_iterations}) while condition stayed true`,
        durationMs: 0,
      });
      return results;
    }

    const iterationCtx: InterpolationContext = {
      ...interpolationCtx,
      loop: {
        iteration,
        max_iterations: maxIterations,
      },
    };
    const iterationResults = await executeStepListSequential(
      step.loop.body,
      ctx,
      iterationCtx,
      callbacks,
      {
        ...executionContext,
        loopIteration: iteration,
      }
    );

    for (const result of iterationResults) {
      results.push(toLoopConcreteResult(result, iteration));
    }

    const hasHardFailure = iterationResults.some(
      (result) => result.status === "failed"
    );
    if (hasHardFailure) {
      return results;
    }
    iteration += 1;
  }
}

async function executeLoopWithProgress(
  step: LoopStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  callbacks: StepCallbacks,
  progress: LoopProgress,
  historicalResults: StepResult[],
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  if (progress.next_body_index > step.loop.body.length) {
    throw new Error(
      `Resume recoverability error: progress metadata for step "${step.id}" contains out-of-range loop cursor`
    );
  }

  const results = [...historicalResults];
  const seenStepIds = new Set(results.map((result) => result.stepId));
  const maxIterations = step.loop.max_iterations;
  let iteration = progress.next_iteration;
  let bodyIndex = progress.next_body_index;

  while (true) {
    if (bodyIndex === 0) {
      const conditionExpr = interpolate(step.loop.condition, {
        ...interpolationCtx,
        loop: {
          iteration,
          max_iterations: maxIterations,
        },
      });

      const loopSource = step.loop.source
        ? await loadStructuredSource(
            ctx.workspacePath,
            interpolate(step.loop.source, interpolationCtx),
            interpolationCtx
          )
        : undefined;

      const conditionContext = buildLoopConditionContext(loopSource, iteration, maxIterations);
      const shouldContinue = evaluateCondition(conditionExpr, conditionContext);

      if (!shouldContinue) {
        progress.next_iteration = iteration;
        progress.next_body_index = 0;
        await writeCompositionalProgress(ctx.workspacePath, progress);
        return results;
      }

      if (iteration > maxIterations) {
        const failedResult: StepResult = {
          stepId: step.id,
          templateStepId: step.id,
          stepType: "loop",
          status: "failed",
          error: `loop reached max_iterations (${step.loop.max_iterations}) while condition stayed true`,
          durationMs: 0,
        };
        if (!seenStepIds.has(failedResult.stepId)) {
          results.push(failedResult);
          seenStepIds.add(failedResult.stepId);
          addUniqueStepResultId(progress.result_step_ids, failedResult.stepId);
        }
        progress.status = "failed";
        progress.next_iteration = iteration;
        progress.next_body_index = 0;
        await writeCompositionalProgress(ctx.workspacePath, progress);
        return results;
      }
    }

    const iterationCtx: InterpolationContext = {
      ...interpolationCtx,
      loop: {
        iteration,
        max_iterations: maxIterations,
      },
    };

    for (let i = bodyIndex; i < step.loop.body.length; i++) {
      const bodyStep = step.loop.body[i];
      const stepResults = await executeStepDefinition(
        bodyStep,
        ctx,
        iterationCtx,
        callbacks,
        {
          ...executionContext,
          loopIteration: iteration,
        }
      );
      updateInterpolationFromResults(interpolationCtx, stepResults);

      const concreteResults = stepResults.map((result) =>
        toLoopConcreteResult(result, iteration)
      );

      for (const result of concreteResults) {
        if (seenStepIds.has(result.stepId)) {
          throw new Error(
            `Resume recoverability error: duplicate loop concrete step "${result.stepId}" while resuming step "${step.id}"`
          );
        }
        results.push(result);
        seenStepIds.add(result.stepId);
        addUniqueStepResultId(progress.result_step_ids, result.stepId);
      }

      progress.next_iteration = iteration;
      progress.next_body_index = i + 1;
      progress.status = concreteResults.some((result) => result.status === "failed")
        ? "failed"
        : "running";
      await writeCompositionalProgress(ctx.workspacePath, progress);

      const hasHardFailure = concreteResults.some((result) => result.status === "failed");
      if (hasHardFailure) {
        for (const skippedStep of collectSkippableSteps(step.loop.body.slice(i + 1))) {
          const skippedResult = toLoopConcreteResult({
            stepId: skippedStep.id,
            templateStepId: skippedStep.id,
            status: "skipped",
            outputPath: skippedStep.output,
            durationMs: 0,
          }, iteration);
          if (seenStepIds.has(skippedResult.stepId)) continue;
          results.push(skippedResult);
          seenStepIds.add(skippedResult.stepId);
          addUniqueStepResultId(progress.result_step_ids, skippedResult.stepId);
        }

        progress.status = "failed";
        progress.next_iteration = iteration;
        progress.next_body_index = 0;
        await writeCompositionalProgress(ctx.workspacePath, progress);
        return results;
      }
    }

    iteration += 1;
    bodyIndex = 0;
    progress.next_iteration = iteration;
    progress.next_body_index = 0;
    progress.status = "running";
    await writeCompositionalProgress(ctx.workspacePath, progress);
  }
}

async function executeStepListSequential(
  steps: StepDefinition[],
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  callbacks: StepCallbacks,
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  const results: StepResult[] = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepResults = await executeStepDefinition(
      step,
      ctx,
      interpolationCtx,
      callbacks,
      executionContext
    );
    results.push(...stepResults);
    updateInterpolationFromResults(interpolationCtx, stepResults);

    const hasHardFailure = stepResults.some((result) => result.status === "failed");
    if (hasHardFailure) {
      for (const skippedStep of collectSkippableSteps(steps.slice(i + 1))) {
        results.push({
          stepId: skippedStep.id,
          templateStepId: skippedStep.id,
          status: "skipped",
          outputPath: skippedStep.output,
          durationMs: 0,
        });
      }
      break;
    }
  }

  return results;
}

async function executeStepDefinition(
  step: StepDefinition,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  callbacks: StepCallbacks,
  executionContext?: ExecutionDisambiguators
): Promise<StepResult[]> {
  if (isLeafStep(step)) {
    callbacks.onStepStart?.(step.id);
    const result = await executeLeafWithControls(step, ctx, interpolationCtx, {
      onRetry: callbacks.onStepRetrying,
      executionContext,
    });
    callbacks.onStepComplete?.(result);
    return [result];
  }

  if (isParallelGroupStep(step)) {
    return executeParallel(
      step.parallel as LeafStep[],
      ctx,
      interpolationCtx,
      callbacks.onStepStart,
      callbacks.onStepComplete,
      callbacks.onStepRetrying,
      {
        executionContext,
      }
    );
  }

  if (isForEachStep(step)) {
    return executeForEach(
      step,
      ctx,
      interpolationCtx,
      undefined,
      callbacks.onStepStart,
      callbacks.onStepComplete,
      callbacks.onStepRetrying,
      {
        loopIteration: executionContext?.loopIteration,
      }
    );
  }

  if (isBranchStep(step)) {
    return executeBranch(
      step,
      ctx,
      interpolationCtx,
      callbacks.onStepStart,
      callbacks.onStepComplete,
      callbacks.onStepRetrying,
      undefined,
      executionContext
    );
  }

  if (isLoopStep(step)) {
    return executeLoop(
      step,
      ctx,
      interpolationCtx,
      callbacks.onStepStart,
      callbacks.onStepComplete,
      callbacks.onStepRetrying,
      undefined,
      executionContext
    );
  }

  return [{
    stepId: (step as { id: string }).id,
    templateStepId: (step as { id: string }).id,
    status: "failed",
    error: `Unsupported nested step type: ${(step as { id: string }).id}`,
    durationMs: 0,
  }];
}

function collectSkippableSteps(
  steps: StepDefinition[]
): Array<{ id: string; output?: string }> {
  const collected: Array<{ id: string; output?: string }> = [];

  for (const step of steps) {
    if (isLeafStep(step)) {
      collected.push({ id: step.id, output: step.output });
      continue;
    }

    if (isParallelGroupStep(step)) {
      for (const subStep of step.parallel) {
        collected.push({ id: subStep.id, output: subStep.output });
      }
      continue;
    }

    if (isForEachStep(step)) {
      collected.push({ id: step.id, output: step.output });
      continue;
    }

    if (isBranchStep(step)) {
      collected.push({ id: step.id });
      if (step.branch.then) collected.push(...collectSkippableSteps(step.branch.then));
      if (step.branch.else) collected.push(...collectSkippableSteps(step.branch.else));
      continue;
    }

    if (isLoopStep(step)) {
      collected.push({ id: step.id });
      collected.push(...collectSkippableSteps(step.loop.body));
    }
  }

  return collected;
}

async function evaluateBranchChoice(
  step: BranchStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext
): Promise<"then" | "else"> {
  const sourcePath = interpolate(step.branch.source, interpolationCtx);
  const conditionExpr = interpolate(step.branch.condition, interpolationCtx);
  const sourceData = await loadStructuredSource(
    ctx.workspacePath,
    sourcePath,
    interpolationCtx
  );

  const conditionContext = buildBranchConditionContext(sourceData);
  const conditionResult = evaluateCondition(conditionExpr, conditionContext);
  return conditionResult ? "then" : "else";
}

function toLoopConcreteResult(result: StepResult, iteration: number): StepResult {
  return {
    ...result,
    stepId: `${result.stepId}--loop-${String(iteration).padStart(3, "0")}`,
    templateStepId: result.templateStepId ?? result.stepId,
    loop: {
      iteration,
    },
  };
}

function buildBranchConditionContext(sourceData: unknown): Record<string, unknown> {
  if (sourceData && typeof sourceData === "object" && !Array.isArray(sourceData)) {
    return sourceData as Record<string, unknown>;
  }
  return {};
}

function buildLoopConditionContext(
  sourceData: unknown,
  iteration: number,
  maxIterations: number
): Record<string, unknown> {
  const context: Record<string, unknown> = {
    loop: {
      iteration,
      max_iterations: maxIterations,
    },
  };

  if (sourceData !== undefined) {
    context.source = sourceData;
  }

  if (sourceData && typeof sourceData === "object" && !Array.isArray(sourceData)) {
    for (const [key, value] of Object.entries(sourceData as Record<string, unknown>)) {
      if (key === "loop") continue;
      context[key] = value;
    }
  }

  return context;
}

function updateInterpolationFromResults(
  interpolationCtx: InterpolationContext,
  results: StepResult[]
): void {
  if (!interpolationCtx.steps) {
    interpolationCtx.steps = {};
  }

  for (const result of results) {
    const candidateIds = [
      result.templateStepId,
      result.stepId,
    ].filter((id): id is string => typeof id === "string");

    for (const id of candidateIds) {
      if (!interpolationCtx.leaf_step_ids?.has(id)) continue;
      interpolationCtx.steps[id] = {
        output: result.status === "skipped" ? "" : (result.outputPath ?? ""),
        structured_output:
          result.status === "skipped" ? undefined : result.structuredOutputPath,
      };
    }
  }
}
