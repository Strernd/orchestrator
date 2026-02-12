import type { LeafStep, RunContext, StepResult } from "../types.js";
import { isRunStep } from "../types.js";
import { interpolate } from "../parser/interpolate.js";
import type { InterpolationContext } from "../parser/interpolate.js";
import {
  readWorkspaceInputFiles,
  resolveWorkspaceInputPaths,
} from "../workspace/files.js";
import { requestApproval } from "./approve.js";
import type { ApprovalContext } from "./approve.js";
import { RunAbortedError } from "./errors.js";
import { executeStep } from "./step.js";

export interface ExecutionDisambiguators {
  templateStepId?: string;
  forEachIndex?: number;
  loopIteration?: number;
}

export interface ExecuteLeafOptions {
  onRetry?: (
    stepId: string,
    attempt: number,
    maxAttempts: number,
    delayMs: number
  ) => void;
  executionContext?: ExecutionDisambiguators;
}

export async function executeLeafWithControls(
  step: LeafStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  options?: ExecuteLeafOptions
): Promise<StepResult> {
  const templateStepId =
    options?.executionContext?.templateStepId ??
    step.template_id ??
    step.id;

  if (step.approve || ctx.approveEach) {
    const preview = await buildApprovalPreview(step, ctx, interpolationCtx);
    const approvalCtx: ApprovalContext = {
      templateStepId,
      concreteStepId: step.id,
      forEachIndex: options?.executionContext?.forEachIndex,
      loopIteration: options?.executionContext?.loopIteration,
    };
    const approval = await requestApproval(step, ctx, preview, approvalCtx);
    if (approval === "abort") {
      throw new RunAbortedError();
    }
    if (approval === "skip") {
      return {
        stepId: step.id,
        templateStepId,
        stepType: isRunStep(step) ? "run" : "agent",
        status: "skipped",
        outputPath: safeInterpolate(step.output, interpolationCtx),
        durationMs: 0,
      };
    }
  }

  const maxAttempts = step.retry?.max_attempts ?? 1;
  const backoff = step.retry?.backoff ?? "exponential";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await executeStep(step, ctx, interpolationCtx);
    if (
      result.status === "completed" ||
      result.status === "failed-continued" ||
      result.status === "skipped" ||
      attempt === maxAttempts
    ) {
      return result;
    }

    const delayMs = computeBackoff(attempt, backoff);
    options?.onRetry?.(step.id, attempt, maxAttempts, delayMs);
    await sleep(delayMs);
  }

  return {
    stepId: step.id,
    templateStepId,
    status: "failed",
    stepType: isRunStep(step) ? "run" : "agent",
    error: "Exhausted retries",
    outputPath: safeInterpolate(step.output, interpolationCtx),
    durationMs: 0,
  };
}

function computeBackoff(
  attempt: number,
  strategy: "exponential" | "linear" | "fixed"
): number {
  switch (strategy) {
    case "exponential":
      return Math.pow(2, attempt - 1) * 1000;
    case "linear":
      return attempt * 1000;
    case "fixed":
      return 1000;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeInterpolate(template: string, ctx: InterpolationContext): string {
  try {
    return interpolate(template, ctx);
  } catch {
    return template;
  }
}

async function buildApprovalPreview(
  step: LeafStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext
): Promise<string> {
  if (isRunStep(step)) {
    return safeInterpolate(step.run, interpolationCtx);
  }

  const prompt = safeInterpolate(step.prompt, interpolationCtx);

  try {
    const interpolatedInput = interpolateInput(step.input, interpolationCtx);
    const inputPaths = await resolveWorkspaceInputPaths(
      ctx.workspacePath,
      interpolatedInput
    );
    const inputFiles = await readWorkspaceInputFiles(ctx.workspacePath, inputPaths);

    if (inputFiles.length === 0) {
      return prompt;
    }

    const sections = inputFiles.map((input) => `--- ${input.path} ---\n${input.content}`);
    return `${sections.join("\n\n")}\n\n---\n\n${prompt}`;
  } catch {
    return prompt;
  }
}

function interpolateInput(
  input: string | string[] | undefined,
  ctx: InterpolationContext
): string | string[] | undefined {
  if (!input) return undefined;
  if (Array.isArray(input)) {
    return input.map((entry) => interpolate(entry, ctx)).filter((entry) => entry !== "");
  }
  const single = interpolate(input, ctx);
  return single === "" ? undefined : single;
}
