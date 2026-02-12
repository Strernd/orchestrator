import type {
  AgentStep,
  ForEachStep,
  LeafStep,
  RunContext,
  RunStep,
  StepResult,
} from "../types.js";
import { isAgentStep, isRunStep } from "../types.js";
import { interpolate } from "../parser/interpolate.js";
import type { InterpolationContext } from "../parser/interpolate.js";
import { ensureWorkspaceDir } from "../workspace/files.js";
import { executeLeafWithControls } from "./leaf.js";
import type { ForEachProgress, TerminalStepStatus } from "./progress.js";
import {
  addUniqueStepResultId,
  loadCompositionalProgressOrThrow,
  loadRecordedStepResultsOrThrow,
  writeCompositionalProgress,
} from "./progress.js";
import { loadStructuredSource } from "./source.js";

export interface ForEachExecutionOptions {
  progressStepId?: string;
  resumeFromProgress?: boolean;
  loopIteration?: number;
}

interface ForEachConcreteStep {
  index: number;
  step: LeafStep;
  itemCtx: InterpolationContext;
}

interface ForEachExecutionState {
  items: unknown[];
  pendingIndices: number[];
  historicalResults: StepResult[];
  progress?: ForEachProgress;
}

/**
 * Execute a for-each step: read structured output, fan out over items,
 * and run each item as an independent leaf execution.
 */
export async function executeForEach(
  step: ForEachStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  onGroupStart?: (count: number) => void,
  onStepStart?: (stepId: string) => void,
  onStepComplete?: (result: StepResult) => void,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  options?: ForEachExecutionOptions
): Promise<StepResult[]> {
  const isDirectory = step.output.endsWith("/");
  if (isDirectory) {
    const outputPrefix = interpolate(step.output, interpolationCtx);
    await ensureWorkspaceDir(ctx.workspacePath, outputPrefix);
  }

  const state = await prepareForEachState(
    step,
    ctx,
    interpolationCtx,
    options
  );

  onGroupStart?.(state.items.length);

  if (state.items.length === 0) {
    if (state.progress) {
      state.progress.status = "completed";
      state.progress.pending_indices = [];
      state.progress.in_flight_indices = [];
      await writeCompositionalProgress(ctx.workspacePath, state.progress);
    }
    return state.historicalResults;
  }

  const concreteSteps = buildConcreteSteps(
    step,
    interpolationCtx,
    state.items,
    isDirectory
  );
  validateNonDirectoryOutputs(step, concreteSteps, isDirectory);

  const pendingEntries = resolvePendingEntries(
    concreteSteps,
    state.pendingIndices,
    step.id
  );
  if (pendingEntries.length === 0) {
    if (state.progress) {
      state.progress.status = deriveForEachStatus(state.progress);
      await writeCompositionalProgress(ctx.workspacePath, state.progress);
    }
    return state.historicalResults;
  }

  let newResults: StepResult[] = [];
  if (step.parallel === false) {
    newResults = await executeSequential(
      step,
      pendingEntries,
      ctx,
      onStepStart,
      onStepComplete,
      onStepRetrying,
      state.progress,
      options?.loopIteration
    );
  } else if (typeof step.parallel === "number") {
    newResults = await executeWithLimit(
      step,
      pendingEntries,
      ctx,
      step.parallel,
      onStepStart,
      onStepComplete,
      onStepRetrying,
      state.progress,
      options?.loopIteration
    );
  } else {
    newResults = await executeAllParallel(
      step,
      pendingEntries,
      ctx,
      onStepStart,
      onStepComplete,
      onStepRetrying,
      state.progress,
      options?.loopIteration
    );
  }

  if (state.progress) {
    state.progress.status = deriveForEachStatus(state.progress);
    await writeCompositionalProgress(ctx.workspacePath, state.progress);
  }

  return [...state.historicalResults, ...newResults];
}

async function prepareForEachState(
  step: ForEachStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  options?: ForEachExecutionOptions
): Promise<ForEachExecutionState> {
  if (!options?.progressStepId) {
    const items = await resolveForEachItems(step, ctx, interpolationCtx);
    return {
      items,
      pendingIndices: items.map((_, index) => index + 1),
      historicalResults: [],
    };
  }

  if (options.resumeFromProgress) {
    const progress = await loadCompositionalProgressOrThrow(
      ctx.workspacePath,
      options.progressStepId,
      "for_each"
    );
    validateForEachProgress(progress, step.id);

    const historicalResults = await loadRecordedStepResultsOrThrow(
      ctx.workspacePath,
      step.id,
      progress.result_step_ids
    );

    return {
      items: progress.items,
      pendingIndices: mergePendingIndices(progress),
      historicalResults,
      progress,
    };
  }

  const items = await resolveForEachItems(step, ctx, interpolationCtx);
  const progress: ForEachProgress = {
    version: 1,
    stepType: "for_each",
    stepId: options.progressStepId,
    updatedAt: new Date().toISOString(),
    items,
    pending_indices: items.map((_, index) => index + 1),
    in_flight_indices: [],
    completed_indices: [],
    failed_indices: [],
    result_step_ids: [],
    status: "running",
  };
  await writeCompositionalProgress(ctx.workspacePath, progress);

  return {
    items,
    pendingIndices: [...progress.pending_indices],
    historicalResults: [],
    progress,
  };
}

async function resolveForEachItems(
  step: ForEachStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext
): Promise<unknown[]> {
  const sourcePath = interpolate(step.for_each.source, interpolationCtx);
  const data = (await loadStructuredSource(
    ctx.workspacePath,
    sourcePath,
    interpolationCtx
  )) as Record<string, unknown>;

  const items = resolveJsonPath(data, step.for_each.items);
  if (!Array.isArray(items)) {
    throw new Error(
      `for_each source "${step.for_each.source}" path "${step.for_each.items}" did not resolve to an array`
    );
  }

  return items;
}

async function executeAllParallel(
  parent: ForEachStep,
  concreteSteps: ForEachConcreteStep[],
  ctx: RunContext,
  onStepStart?: (stepId: string) => void,
  onStepComplete?: (result: StepResult) => void,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  progress?: ForEachProgress,
  loopIteration?: number
): Promise<StepResult[]> {
  const promises = concreteSteps.map(async (entry) => {
    return executeConcreteWithProgress(
      parent,
      entry,
      ctx,
      onStepStart,
      onStepComplete,
      onStepRetrying,
      progress,
      loopIteration
    );
  });
  return Promise.all(promises);
}

async function executeWithLimit(
  parent: ForEachStep,
  concreteSteps: ForEachConcreteStep[],
  ctx: RunContext,
  concurrency: number,
  onStepStart?: (stepId: string) => void,
  onStepComplete?: (result: StepResult) => void,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  progress?: ForEachProgress,
  loopIteration?: number
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const queue = [...concreteSteps];
  let stopScheduling = false;

  async function worker(): Promise<void> {
    while (queue.length > 0 && !stopScheduling) {
      const next = queue.shift();
      if (!next) return;

      const result = await executeConcreteWithProgress(
        parent,
        next,
        ctx,
        onStepStart,
        onStepComplete,
        onStepRetrying,
        progress,
        loopIteration
      );
      results.push(result);

      if (result.status === "failed" && parent.on_failure !== "continue") {
        stopScheduling = true;
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, concreteSteps.length) },
    () => worker()
  );
  await Promise.all(workers);

  return results;
}

async function executeSequential(
  parent: ForEachStep,
  concreteSteps: ForEachConcreteStep[],
  ctx: RunContext,
  onStepStart?: (stepId: string) => void,
  onStepComplete?: (result: StepResult) => void,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  progress?: ForEachProgress,
  loopIteration?: number
): Promise<StepResult[]> {
  const results: StepResult[] = [];

  for (const entry of concreteSteps) {
    const result = await executeConcreteWithProgress(
      parent,
      entry,
      ctx,
      onStepStart,
      onStepComplete,
      onStepRetrying,
      progress,
      loopIteration
    );
    results.push(result);

    if (result.status === "failed" && parent.on_failure !== "continue") {
      break;
    }
  }

  return results;
}

async function executeConcreteWithProgress(
  parent: ForEachStep,
  entry: ForEachConcreteStep,
  ctx: RunContext,
  onStepStart?: (stepId: string) => void,
  onStepComplete?: (result: StepResult) => void,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  progress?: ForEachProgress,
  loopIteration?: number
): Promise<StepResult> {
  if (progress) {
    markForEachIndexStarted(progress, entry.index);
    await writeCompositionalProgress(ctx.workspacePath, progress);
  }

  onStepStart?.(entry.step.id);
  const result = await executeConcreteForEachStep(
    parent,
    entry,
    ctx,
    onStepRetrying,
    loopIteration
  );

  if (progress) {
    markForEachIndexFinished(progress, entry.index, result);
    progress.status = deriveForEachStatus(progress);
    await writeCompositionalProgress(ctx.workspacePath, progress);
  }

  onStepComplete?.(result);
  return result;
}

async function executeConcreteForEachStep(
  parent: ForEachStep,
  entry: ForEachConcreteStep,
  ctx: RunContext,
  onStepRetrying?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void,
  loopIteration?: number
): Promise<StepResult> {
  const result = await executeLeafWithControls(entry.step, ctx, entry.itemCtx, {
    onRetry: onStepRetrying,
    executionContext: {
      templateStepId: parent.id,
      forEachIndex: entry.index,
      loopIteration,
    },
  });

  return {
    ...result,
    templateStepId: parent.id,
    for_each: {
      index: entry.index,
    },
  };
}

function buildConcreteSteps(
  step: ForEachStep,
  interpolationCtx: InterpolationContext,
  items: unknown[],
  isDirectory: boolean
): ForEachConcreteStep[] {
  const alias = step.for_each.as ?? "item";

  return items.map((item, index) => {
    const ordinal = index + 1;
    const paddedIndex = String(ordinal).padStart(3, "0");
    const itemRecord = asRecord(item);

    const itemCtx: InterpolationContext = {
      ...interpolationCtx,
      item: itemRecord,
      aliases: {
        ...(interpolationCtx.aliases ?? {}),
        item: itemRecord,
        [alias]: itemRecord,
      },
    };

    const outputPath = isDirectory
      ? buildForEachDirectoryOutput(
          step,
          interpolate(step.output, interpolationCtx),
          paddedIndex
        )
      : interpolate(step.output, itemCtx);

    return {
      index: ordinal,
      step: buildLeafSubStep(step, `${step.id}-${paddedIndex}`, outputPath),
      itemCtx,
    };
  });
}

function validateNonDirectoryOutputs(
  step: ForEachStep,
  concreteSteps: ForEachConcreteStep[],
  isDirectory: boolean
): void {
  if (isDirectory) return;

  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const entry of concreteSteps) {
    const outputPath = entry.step.output;
    if (seen.has(outputPath)) {
      duplicates.add(outputPath);
    }
    seen.add(outputPath);
  }

  if (duplicates.size > 0) {
    throw new Error(
      `for_each step "${step.id}" resolved duplicate output paths: ${[...duplicates].join(", ")}`
    );
  }
}

function buildLeafSubStep(
  step: ForEachStep,
  id: string,
  output: string
): LeafStep {
  if (isAgentStep(step)) {
    const agent: AgentStep = {
      id,
      template_id: step.id,
      prompt: step.prompt,
      input: step.input,
      output,
      output_schema: step.output_schema,
      env: step.env,
      timeout: step.timeout,
      model: step.model,
      max_turns: step.max_turns,
      max_budget_usd: step.max_budget_usd,
      allowed_tools: step.allowed_tools,
      system_prompt: step.system_prompt,
      approve: step.approve,
      retry: step.retry,
      on_failure: step.on_failure,
    };
    return agent;
  }

  if (!isRunStep(step)) {
    throw new Error(`for_each step "${step.id}" must define exactly one of run or prompt`);
  }

  const run: RunStep = {
    id,
    template_id: step.id,
    run: step.run,
    input: step.input,
    output,
    output_schema: step.output_schema,
    env: step.env,
    timeout: step.timeout,
    approve: step.approve,
    retry: step.retry,
    on_failure: step.on_failure,
  };
  return run;
}

function buildForEachDirectoryOutput(
  step: ForEachStep,
  outputPrefix: string,
  paddedIndex: string
): string {
  if (isAgentStep(step)) {
    return `${outputPrefix}${paddedIndex}.md`;
  }

  if (isRunStep(step)) {
    if (step.output_schema) {
      return `${outputPrefix}${paddedIndex}.json`;
    }
    return `${outputPrefix}${paddedIndex}.txt`;
  }

  throw new Error(`for_each step "${step.id}" must define exactly one of run or prompt`);
}

function resolvePendingEntries(
  concreteSteps: ForEachConcreteStep[],
  pendingIndices: number[],
  stepId: string
): ForEachConcreteStep[] {
  return pendingIndices.map((index) => {
    const entry = concreteSteps[index - 1];
    if (!entry) {
      throw new Error(
        `Resume recoverability error: progress metadata for step "${stepId}" references out-of-range for_each index ${index}`
      );
    }
    return entry;
  });
}

function mergePendingIndices(progress: ForEachProgress): number[] {
  const merged: number[] = [];
  for (const index of [...progress.pending_indices, ...progress.in_flight_indices]) {
    if (!merged.includes(index)) {
      merged.push(index);
    }
  }
  return merged;
}

function validateForEachProgress(progress: ForEachProgress, stepId: string): void {
  const maxIndex = progress.items.length;
  const allIndices = [
    ...progress.pending_indices,
    ...progress.in_flight_indices,
    ...progress.completed_indices,
    ...progress.failed_indices,
  ];
  const seen = new Set<number>();

  for (const index of allIndices) {
    if (index < 1 || index > maxIndex) {
      throw new Error(
        `Resume recoverability error: progress metadata for step "${stepId}" contains out-of-range for_each index ${index}`
      );
    }
    if (seen.has(index)) {
      throw new Error(
        `Resume recoverability error: progress metadata for step "${stepId}" contains duplicate for_each index ${index}`
      );
    }
    seen.add(index);
  }
}

function markForEachIndexStarted(progress: ForEachProgress, index: number): void {
  progress.pending_indices = progress.pending_indices.filter((value) => value !== index);
  if (!progress.in_flight_indices.includes(index)) {
    progress.in_flight_indices.push(index);
  }
}

function markForEachIndexFinished(
  progress: ForEachProgress,
  index: number,
  result: StepResult
): void {
  progress.in_flight_indices = progress.in_flight_indices.filter((value) => value !== index);

  const terminalStatus = asTerminalStatus(result.status);
  if (terminalStatus === "failed") {
    if (!progress.failed_indices.includes(index)) {
      progress.failed_indices.push(index);
    }
  } else if (!progress.completed_indices.includes(index)) {
    progress.completed_indices.push(index);
  }

  addUniqueStepResultId(progress.result_step_ids, result.stepId);
}

function deriveForEachStatus(progress: ForEachProgress): ForEachProgress["status"] {
  if (progress.failed_indices.length > 0) {
    return "failed";
  }
  if (progress.pending_indices.length === 0 && progress.in_flight_indices.length === 0) {
    return "completed";
  }
  return "running";
}

function resolveJsonPath(data: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".");
  let current: unknown = data;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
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
