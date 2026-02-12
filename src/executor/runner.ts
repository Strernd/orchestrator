import type {
  RunContext,
  StepDefinition,
  StepResult,
  StepStatus,
  WorkflowDefinition,
} from "../types.js";
import {
  isBranchStep,
  isForEachStep,
  isLeafStep,
  isLoopStep,
  isParallelGroupStep,
  isRunStep,
} from "../types.js";
import type { InterpolationContext } from "../parser/interpolate.js";
import { buildDAG } from "../dag/build.js";
import { getSkippedSteps, getStepsToSkip } from "../dag/resolve.js";
import { executeParallel } from "./parallel.js";
import { executeForEach } from "./for-each.js";
import { executeBranch, executeLoop } from "./branch.js";
import { executeLeafWithControls } from "./leaf.js";
import { RunAbortedError } from "./errors.js";
import {
  loadCompositionalProgressOrThrow,
  loadRecordedStepResultsOrThrow,
} from "./progress.js";
import {
  updateRunMetadata,
  writeStepMetadata,
} from "../workspace/metadata.js";
import { BudgetTracker } from "../budget/tracker.js";
import type { Reporter } from "../output/reporter.js";
import { structuredOutputPath, workspaceFileExists } from "../workspace/files.js";

export interface RunnerOptions {
  workflow: WorkflowDefinition;
  ctx: RunContext;
  reporter: Reporter;
}

interface ExecuteStepOptions {
  resumeFromProgress: boolean;
}

/**
 * Execute an entire workflow, step by step.
 */
export async function runWorkflow(options: RunnerOptions): Promise<void> {
  const { workflow, ctx, reporter } = options;
  const budget = new BudgetTracker(ctx.budget);
  try {
    const dag = buildDAG(workflow.steps);
    const statuses = new Map<string, StepStatus>();
    const leafStepIds = collectLeafStepIds(workflow.steps);
    const allStepIds = collectAllStepIds(workflow.steps);
    const stepTypesById = collectStepTypesById(workflow.steps);

    for (const [id] of dag.nodes) {
      statuses.set(id, "pending");
    }

    const interpolationCtx: InterpolationContext = {
      inputs: ctx.inputs,
      run_id: ctx.runId,
      timestamp: new Date().toISOString(),
      steps: {},
      aliases: {},
      leaf_step_ids: leafStepIds,
      all_step_ids: allStepIds,
    };

    if (ctx.resumeFrom) {
      const targetNode = dag.nodes.get(ctx.resumeFrom);
      if (!targetNode) {
        throw new Error(`Unknown --resume-from step ID: "${ctx.resumeFrom}"`);
      }
      if (isParallelGroupStep(targetNode.step)) {
        await loadCompositionalProgressOrThrow(
          ctx.workspacePath,
          targetNode.step.id,
          "parallel"
        );
      } else if (isForEachStep(targetNode.step)) {
        await loadCompositionalProgressOrThrow(
          ctx.workspacePath,
          targetNode.step.id,
          "for_each"
        );
      } else if (isBranchStep(targetNode.step)) {
        await loadCompositionalProgressOrThrow(
          ctx.workspacePath,
          targetNode.step.id,
          "branch"
        );
      } else if (isLoopStep(targetNode.step)) {
        await loadCompositionalProgressOrThrow(
          ctx.workspacePath,
          targetNode.step.id,
          "loop"
        );
      }

      const toSkip = getStepsToSkip(dag, ctx.resumeFrom);
      for (const id of toSkip) {
        statuses.set(id, "completed");
        reporter.stepSkipped(id, "resume");
        const resumedStep = dag.nodes.get(id)?.step;
        if (resumedStep) {
          await ensureResumeArtifacts(resumedStep, ctx.workspacePath);
          await recordResumeStepOutput(resumedStep, interpolationCtx, ctx.workspacePath);
        }
      }
    }

    for (const level of dag.executionLevels) {
      for (const stepId of level) {
        if (statuses.get(stepId) !== "pending") continue;

        const node = dag.nodes.get(stepId);
        if (!node) continue;
        const step = node.step;

        const hasFailedDependency = node.dependencies.some(
          (dep) => statuses.get(dep) === "failed"
        );
        if (hasFailedDependency) {
          statuses.set(stepId, "skipped");
          reporter.stepSkipped(stepId, "dependency-failed");
          recordSkippedStepOutput(step, interpolationCtx);
          continue;
        }

        const topLevelStartTime = Date.now();
        try {
          const stepResults = await executeStepByType(
            step,
            ctx,
            interpolationCtx,
            reporter,
            {
              resumeFromProgress: ctx.resumeFrom === step.id,
            }
          );
          const topLevelDurationMs = Date.now() - topLevelStartTime;

          let anyHardFailure = false;
          let anyContinuedFailure = false;
          let totalCost = 0;
          let maxDuration = 0;
          let topLevelSkipped = false;

          for (const result of stepResults) {
            const { exceeded, warning } = budget.record(result.stepId, result.costUsd ?? 0);
            totalCost += result.costUsd ?? 0;
            maxDuration = Math.max(maxDuration, result.durationMs);

            const normalizedResult = normalizeStepResultForMetadata(result, stepTypesById);
            await writeStepMetadata(
              ctx.workspacePath,
              normalizedResult.stepId,
              normalizedResult
            );
            updateInterpolationStepOutput(interpolationCtx, normalizedResult);

            if (normalizedResult.status === "failed") {
              anyHardFailure = true;
            }
            if (normalizedResult.status === "failed-continued") {
              anyContinuedFailure = true;
            }

            if (
              normalizedResult.status === "skipped" &&
              normalizedResult.stepId === step.id &&
              stepResults.length === 1
            ) {
              topLevelSkipped = true;
            }

            if (warning && ctx.budget?.warn_at_usd !== undefined) {
              reporter.budgetWarning(budget.getTotalSpent(), ctx.budget.warn_at_usd);
            }

            if (exceeded && ctx.budget?.max_total_usd !== undefined) {
              reporter.budgetExceeded(budget.getTotalSpent(), ctx.budget.max_total_usd);
              await finalizeRun(ctx, "aborted", budget);
              reporter.runCompleted("aborted", budget.getSummary());
              return;
            }
          }

          if (anyHardFailure) {
            statuses.set(stepId, "failed");
            reporter.stepFailed(stepId, getTopLevelFailureMessage(stepResults));
            if (isCompositionalStep(step)) {
              await writeStepMetadata(
                ctx.workspacePath,
                step.id,
                buildTopLevelCompositionalMetadataRecord(
                  step,
                  "failed",
                  topLevelDurationMs,
                  totalCost,
                  getTopLevelFailureMessage(stepResults)
                )
              );
            }

            const skipped = getSkippedSteps(dag, stepId);
            for (const skippedId of skipped) {
              statuses.set(skippedId, "skipped");
              reporter.stepSkipped(skippedId, "dependency-failed");
              const skippedStep = dag.nodes.get(skippedId)?.step;
              if (skippedStep) {
                recordSkippedStepOutput(skippedStep, interpolationCtx);
              }
            }
            continue;
          }

          if (topLevelSkipped) {
            statuses.set(stepId, "skipped");
            reporter.stepSkipped(stepId, "approval");
            recordSkippedStepOutput(step, interpolationCtx);
            continue;
          }

          const stepStatus: StepStatus =
            isLeafStep(step) && anyContinuedFailure ? "failed-continued" : "completed";
          statuses.set(stepId, stepStatus);
          if (isCompositionalStep(step)) {
            await writeStepMetadata(
              ctx.workspacePath,
              step.id,
              buildTopLevelCompositionalMetadataRecord(
                step,
                stepStatus,
                topLevelDurationMs,
                totalCost
              )
            );
          }
          reporter.stepCompleted({
            stepId,
            templateStepId: step.id,
            stepType: getTopLevelStepType(step),
            status: stepStatus,
            durationMs: maxDuration,
            costUsd: totalCost,
          });
        } catch (err) {
          if (err instanceof RunAbortedError) {
            await finalizeRun(ctx, "aborted", budget);
            reporter.runCompleted("aborted", budget.getSummary());
            return;
          }

          statuses.set(stepId, "failed");
          reporter.stepFailed(stepId, (err as Error).message);
          if (isCompositionalStep(step)) {
            const totalCost = budget.getSummary().stepBreakdown[step.id] ?? 0;
            await writeStepMetadata(
              ctx.workspacePath,
              step.id,
              buildTopLevelCompositionalMetadataRecord(
                step,
                "failed",
                Date.now() - topLevelStartTime,
                totalCost,
                (err as Error).message
              )
            );
          }
          recordSkippedStepOutput(step, interpolationCtx);

          const skipped = getSkippedSteps(dag, stepId);
          for (const skippedId of skipped) {
            statuses.set(skippedId, "skipped");
            reporter.stepSkipped(skippedId, "dependency-failed");
            const skippedStep = dag.nodes.get(skippedId)?.step;
            if (skippedStep) {
              recordSkippedStepOutput(skippedStep, interpolationCtx);
            }
          }
        }
      }
    }

    const allStatuses = [...statuses.values()];
    const hasFailures = allStatuses.some((status) => status === "failed");
    const finalStatus = hasFailures ? "partial" : "completed";

    await finalizeRun(ctx, finalStatus, budget);
    reporter.runCompleted(finalStatus, budget.getSummary());
  } catch (err) {
    await finalizeRunIfMetadataExists(ctx, "failed", budget);
    throw err;
  }
}

async function executeStepByType(
  step: StepDefinition,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  reporter: Reporter,
  options: ExecuteStepOptions
): Promise<StepResult[]> {
  if (isParallelGroupStep(step)) {
    reporter.stepStarted(step.id, "parallel", step.parallel.length);
    return executeParallel(
      step.parallel,
      ctx,
      interpolationCtx,
      (id) => reporter.subStepStarted(step.id, id),
      (result) => reporter.subStepCompleted(step.id, result),
      (id, attempt, maxAttempts, delayMs) =>
        reporter.stepRetrying(id, attempt, maxAttempts, delayMs),
      {
        progressStepId: step.id,
        resumeFromProgress: options.resumeFromProgress,
      }
    );
  }

  if (isForEachStep(step)) {
    return executeForEach(
      step,
      ctx,
      interpolationCtx,
      (count) => reporter.stepStarted(step.id, "for-each", count),
      (id) => reporter.subStepStarted(step.id, id),
      (result) => reporter.subStepCompleted(step.id, result),
      (id, attempt, maxAttempts, delayMs) =>
        reporter.stepRetrying(id, attempt, maxAttempts, delayMs),
      {
        progressStepId: step.id,
        resumeFromProgress: options.resumeFromProgress,
      }
    );
  }

  if (isBranchStep(step)) {
    reporter.stepStarted(step.id, "branch");
    return executeBranch(
      step,
      ctx,
      interpolationCtx,
      (id) => reporter.subStepStarted(step.id, id),
      (result) => reporter.subStepCompleted(step.id, result),
      (id, attempt, maxAttempts, delayMs) =>
        reporter.stepRetrying(id, attempt, maxAttempts, delayMs),
      {
        progressStepId: step.id,
        resumeFromProgress: options.resumeFromProgress,
      }
    );
  }

  if (isLoopStep(step)) {
    reporter.stepStarted(step.id, "loop");
    return executeLoop(
      step,
      ctx,
      interpolationCtx,
      (id) => reporter.subStepStarted(step.id, id),
      (result) => reporter.subStepCompleted(step.id, result),
      (id, attempt, maxAttempts, delayMs) =>
        reporter.stepRetrying(id, attempt, maxAttempts, delayMs),
      {
        progressStepId: step.id,
        resumeFromProgress: options.resumeFromProgress,
      }
    );
  }

  if (isLeafStep(step)) {
    reporter.stepStarted(step.id, "simple");
    const result = await executeLeafWithControls(step, ctx, interpolationCtx, {
      onRetry: (id, attempt, maxAttempts, delayMs) =>
        reporter.stepRetrying(id, attempt, maxAttempts, delayMs),
    });
    return [result];
  }

  throw new Error(`Unknown step type for "${(step as { id: string }).id}"`);
}

function updateInterpolationStepOutput(
  interpolationCtx: InterpolationContext,
  result: StepResult
): void {
  if (!interpolationCtx.steps) {
    interpolationCtx.steps = {};
  }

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

function recordSkippedStepOutput(
  step: StepDefinition,
  interpolationCtx: InterpolationContext
): void {
  if (!interpolationCtx.steps) interpolationCtx.steps = {};

  if (isLeafStep(step)) {
    interpolationCtx.steps[step.id] = { output: "" };
    return;
  }

  if (isParallelGroupStep(step)) {
    for (const subStep of step.parallel) {
      interpolationCtx.steps[subStep.id] = { output: "" };
    }
    return;
  }

  if (isBranchStep(step)) {
    if (step.branch.then) {
      for (const subStep of step.branch.then) {
        recordSkippedStepOutput(subStep, interpolationCtx);
      }
    }
    if (step.branch.else) {
      for (const subStep of step.branch.else) {
        recordSkippedStepOutput(subStep, interpolationCtx);
      }
    }
    return;
  }

  if (isLoopStep(step)) {
    for (const subStep of step.loop.body) {
      recordSkippedStepOutput(subStep, interpolationCtx);
    }
  }
}

async function recordResumeStepOutput(
  step: StepDefinition,
  interpolationCtx: InterpolationContext,
  workspacePath: string
): Promise<void> {
  if (!interpolationCtx.steps) interpolationCtx.steps = {};

  if (isLeafStep(step)) {
    const hasPrimary = await workspaceFileExists(workspacePath, step.output);
    const primaryOutput = hasPrimary ? step.output : "";
    const structuredPath = step.output_schema ? structuredOutputPath(step.output) : undefined;
    const hasStructured =
      structuredPath && (await workspaceFileExists(workspacePath, structuredPath));
    interpolationCtx.steps[step.id] = {
      output: primaryOutput,
      structured_output: hasStructured ? structuredPath : undefined,
    };
    return;
  }

  if (isParallelGroupStep(step)) {
    for (const subStep of step.parallel) {
      await recordResumeStepOutput(subStep, interpolationCtx, workspacePath);
    }
    return;
  }

  if (isBranchStep(step)) {
    if (step.branch.then) {
      for (const subStep of step.branch.then) {
        await recordResumeStepOutput(subStep, interpolationCtx, workspacePath);
      }
    }
    if (step.branch.else) {
      for (const subStep of step.branch.else) {
        await recordResumeStepOutput(subStep, interpolationCtx, workspacePath);
      }
    }
    return;
  }

  if (isLoopStep(step)) {
    for (const subStep of step.loop.body) {
      await recordResumeStepOutput(subStep, interpolationCtx, workspacePath);
    }
  }
}

function getTopLevelFailureMessage(results: StepResult[]): string {
  const firstFailure = results.find((result) => result.status === "failed");
  return firstFailure?.error ?? "Unknown error";
}

function getTopLevelStepType(step: StepDefinition): StepResult["stepType"] {
  if (isParallelGroupStep(step)) return "parallel";
  if (isForEachStep(step)) return "for_each";
  if (isBranchStep(step)) return "branch";
  if (isLoopStep(step)) return "loop";
  if (isLeafStep(step)) return isRunStep(step) ? "run" : "agent";
  return undefined;
}

function normalizeStepResultForMetadata(
  result: StepResult,
  stepTypesById: Map<string, NonNullable<StepResult["stepType"]>>
): StepResult {
  const templateStepId = result.templateStepId ?? result.stepId;
  const stepType =
    result.stepType ??
    stepTypesById.get(result.stepId) ??
    stepTypesById.get(templateStepId);

  const normalized: StepResult = {
    ...result,
    templateStepId,
    durationMs: typeof result.durationMs === "number" ? result.durationMs : 0,
  };

  if (stepType) {
    normalized.stepType = stepType;
  }

  return normalized;
}

function buildTopLevelCompositionalMetadataRecord(
  step: StepDefinition,
  status: StepStatus,
  durationMs: number,
  costUsd: number,
  error?: string
): StepResult {
  const result: StepResult = {
    stepId: step.id,
    templateStepId: step.id,
    stepType: getTopLevelStepType(step),
    status,
    durationMs,
  };

  if (costUsd > 0) {
    result.costUsd = costUsd;
  }

  if (error) {
    result.error = error;
  }

  return result;
}

function collectLeafStepIds(steps: StepDefinition[]): Set<string> {
  const ids = new Set<string>();
  for (const step of steps) {
    if (isLeafStep(step)) {
      ids.add(step.id);
      continue;
    }
    if (isParallelGroupStep(step)) {
      for (const sub of step.parallel) {
        ids.add(sub.id);
      }
      continue;
    }
    if (isBranchStep(step)) {
      if (step.branch.then) {
        for (const id of collectLeafStepIds(step.branch.then)) ids.add(id);
      }
      if (step.branch.else) {
        for (const id of collectLeafStepIds(step.branch.else)) ids.add(id);
      }
      continue;
    }
    if (isLoopStep(step)) {
      for (const id of collectLeafStepIds(step.loop.body)) ids.add(id);
    }
  }
  return ids;
}

function collectAllStepIds(steps: StepDefinition[]): Set<string> {
  const ids = new Set<string>();
  for (const step of steps) {
    ids.add(step.id);
    if (isParallelGroupStep(step)) {
      for (const sub of step.parallel) ids.add(sub.id);
      continue;
    }
    if (isBranchStep(step)) {
      if (step.branch.then) {
        for (const id of collectAllStepIds(step.branch.then)) ids.add(id);
      }
      if (step.branch.else) {
        for (const id of collectAllStepIds(step.branch.else)) ids.add(id);
      }
      continue;
    }
    if (isLoopStep(step)) {
      for (const id of collectAllStepIds(step.loop.body)) ids.add(id);
    }
  }
  return ids;
}

function collectStepTypesById(
  steps: StepDefinition[]
): Map<string, NonNullable<StepResult["stepType"]>> {
  const stepTypesById = new Map<string, NonNullable<StepResult["stepType"]>>();

  for (const step of steps) {
    const stepType = getTopLevelStepType(step);
    if (stepType) {
      stepTypesById.set(step.id, stepType);
    }

    if (isParallelGroupStep(step)) {
      for (const subStep of step.parallel) {
        const subType = getTopLevelStepType(subStep);
        if (subType) {
          stepTypesById.set(subStep.id, subType);
        }
      }
      continue;
    }

    if (isBranchStep(step)) {
      if (step.branch.then) {
        for (const [id, type] of collectStepTypesById(step.branch.then)) {
          stepTypesById.set(id, type);
        }
      }
      if (step.branch.else) {
        for (const [id, type] of collectStepTypesById(step.branch.else)) {
          stepTypesById.set(id, type);
        }
      }
      continue;
    }

    if (isLoopStep(step)) {
      for (const [id, type] of collectStepTypesById(step.loop.body)) {
        stepTypesById.set(id, type);
      }
    }
  }

  return stepTypesById;
}

function isCompositionalStep(step: StepDefinition): boolean {
  return (
    isParallelGroupStep(step) ||
    isForEachStep(step) ||
    isBranchStep(step) ||
    isLoopStep(step)
  );
}

async function ensureResumeArtifacts(
  step: StepDefinition,
  workspacePath: string
): Promise<void> {
  if (isLeafStep(step)) {
    if (!(await workspaceFileExists(workspacePath, step.output))) {
      throw new Error(
        `Resume recoverability error: missing output artifact "${step.output}" for step "${step.id}"`
      );
    }
    if (step.output_schema) {
      const structuredPath = structuredOutputPath(step.output);
      if (
        structuredPath !== step.output &&
        !(await workspaceFileExists(workspacePath, structuredPath))
      ) {
        throw new Error(
          `Resume recoverability error: missing structured output artifact "${structuredPath}" for step "${step.id}"`
        );
      }
    }
    return;
  }

  if (isParallelGroupStep(step)) {
    for (const subStep of step.parallel) {
      await ensureResumeArtifacts(subStep, workspacePath);
    }
    return;
  }

  if (isForEachStep(step)) {
    const progress = await loadCompositionalProgressOrThrow(
      workspacePath,
      step.id,
      "for_each"
    );
    await ensureRecordedResultArtifacts(
      step.id,
      workspacePath,
      progress.result_step_ids
    );
    return;
  }

  if (isBranchStep(step)) {
    const progress = await loadCompositionalProgressOrThrow(
      workspacePath,
      step.id,
      "branch"
    );
    await ensureRecordedResultArtifacts(
      step.id,
      workspacePath,
      progress.result_step_ids
    );
    return;
  }

  if (isLoopStep(step)) {
    const progress = await loadCompositionalProgressOrThrow(
      workspacePath,
      step.id,
      "loop"
    );
    await ensureRecordedResultArtifacts(
      step.id,
      workspacePath,
      progress.result_step_ids
    );
  }
}

async function ensureRecordedResultArtifacts(
  parentStepId: string,
  workspacePath: string,
  resultStepIds: string[]
): Promise<void> {
  const recordedResults = await loadRecordedStepResultsOrThrow(
    workspacePath,
    parentStepId,
    resultStepIds
  );

  for (const result of recordedResults) {
    if (result.status === "skipped") continue;

    if (result.outputPath) {
      if (!(await workspaceFileExists(workspacePath, result.outputPath))) {
        throw new Error(
          `Resume recoverability error: missing output artifact "${result.outputPath}" for recorded step "${result.stepId}" required by compositional step "${parentStepId}"`
        );
      }
    }

    if (result.structuredOutputPath) {
      if (!(await workspaceFileExists(workspacePath, result.structuredOutputPath))) {
        throw new Error(
          `Resume recoverability error: missing structured output artifact "${result.structuredOutputPath}" for recorded step "${result.stepId}" required by compositional step "${parentStepId}"`
        );
      }
    }
  }
}

async function finalizeRun(
  ctx: RunContext,
  status: "completed" | "partial" | "failed" | "aborted",
  budget: BudgetTracker
): Promise<void> {
  await updateRunMetadata(ctx.workspacePath, {
    completedAt: new Date().toISOString(),
    status,
    totalCostUsd: budget.getTotalSpent(),
  });
}

async function finalizeRunIfMetadataExists(
  ctx: RunContext,
  status: "failed" | "aborted",
  budget: BudgetTracker
): Promise<void> {
  const hasRunMetadata = await workspaceFileExists(ctx.workspacePath, "_meta/run.json");
  if (!hasRunMetadata) return;

  try {
    await finalizeRun(ctx, status, budget);
  } catch {
    // Best-effort safeguard for fatal paths.
  }
}
