import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { StepResult } from "../types.js";
import { readStepMetadata } from "../workspace/metadata.js";

const terminalStatusSchema = z.enum([
  "completed",
  "failed",
  "failed-continued",
  "skipped",
]);

const progressStatusSchema = z.enum(["running", "completed", "failed"]);

const parallelProgressSchema = z.object({
  version: z.literal(1),
  stepType: z.literal("parallel"),
  stepId: z.string().min(1),
  updatedAt: z.string(),
  members: z.array(z.string().min(1)),
  member_status: z.record(z.string().min(1), terminalStatusSchema),
  result_step_ids: z.array(z.string().min(1)),
  status: progressStatusSchema,
});

const forEachProgressSchema = z.object({
  version: z.literal(1),
  stepType: z.literal("for_each"),
  stepId: z.string().min(1),
  updatedAt: z.string(),
  items: z.array(z.unknown()),
  pending_indices: z.array(z.number().int().positive()),
  in_flight_indices: z.array(z.number().int().positive()),
  completed_indices: z.array(z.number().int().positive()),
  failed_indices: z.array(z.number().int().positive()),
  result_step_ids: z.array(z.string().min(1)),
  status: progressStatusSchema,
});

const branchProgressSchema = z.object({
  version: z.literal(1),
  stepType: z.literal("branch"),
  stepId: z.string().min(1),
  updatedAt: z.string(),
  chosen_branch: z.enum(["then", "else"]),
  next_step_index: z.number().int().nonnegative(),
  result_step_ids: z.array(z.string().min(1)),
  status: progressStatusSchema,
});

const loopProgressSchema = z.object({
  version: z.literal(1),
  stepType: z.literal("loop"),
  stepId: z.string().min(1),
  updatedAt: z.string(),
  max_iterations: z.number().int().positive(),
  next_iteration: z.number().int().positive(),
  next_body_index: z.number().int().nonnegative(),
  result_step_ids: z.array(z.string().min(1)),
  status: progressStatusSchema,
});

const compositionalProgressSchema = z.discriminatedUnion("stepType", [
  parallelProgressSchema,
  forEachProgressSchema,
  branchProgressSchema,
  loopProgressSchema,
]);

export type TerminalStepStatus = z.infer<typeof terminalStatusSchema>;
export type ProgressStatus = z.infer<typeof progressStatusSchema>;
export type ParallelProgress = z.infer<typeof parallelProgressSchema>;
export type ForEachProgress = z.infer<typeof forEachProgressSchema>;
export type BranchProgress = z.infer<typeof branchProgressSchema>;
export type LoopProgress = z.infer<typeof loopProgressSchema>;
export type CompositionalProgress = z.infer<typeof compositionalProgressSchema>;

type ProgressStepType = CompositionalProgress["stepType"];

export function progressRelativePath(stepId: string): string {
  return join("_meta", "progress", `${stepId}.json`);
}

export async function writeCompositionalProgress(
  workspacePath: string,
  progress: CompositionalProgress
): Promise<void> {
  const withTimestamp = {
    ...progress,
    updatedAt: new Date().toISOString(),
  };
  await mkdir(join(workspacePath, "_meta", "progress"), { recursive: true });
  await writeFile(
    join(workspacePath, progressRelativePath(progress.stepId)),
    JSON.stringify(withTimestamp, null, 2)
  );
}

export async function loadCompositionalProgressOrThrow(
  workspacePath: string,
  stepId: string,
  stepType: "parallel"
): Promise<ParallelProgress>;
export async function loadCompositionalProgressOrThrow(
  workspacePath: string,
  stepId: string,
  stepType: "for_each"
): Promise<ForEachProgress>;
export async function loadCompositionalProgressOrThrow(
  workspacePath: string,
  stepId: string,
  stepType: "branch"
): Promise<BranchProgress>;
export async function loadCompositionalProgressOrThrow(
  workspacePath: string,
  stepId: string,
  stepType: "loop"
): Promise<LoopProgress>;
export async function loadCompositionalProgressOrThrow(
  workspacePath: string,
  stepId: string,
  stepType: ProgressStepType
): Promise<CompositionalProgress> {
  const relPath = progressRelativePath(stepId);
  let content: string;

  try {
    content = await readFile(join(workspacePath, relPath), "utf-8");
  } catch {
    throw new Error(
      `Resume recoverability error: missing compositional progress metadata for step "${stepId}" at "${relPath}"`
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (err) {
    throw new Error(
      `Resume recoverability error: corrupt compositional progress metadata for step "${stepId}" at "${relPath}": ${(err as Error).message}`
    );
  }

  const schema = getSchemaForStepType(stepType);
  const parsed = schema.safeParse(parsedJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Resume recoverability error: corrupt compositional progress metadata for step "${stepId}" at "${relPath}": ${issue?.message ?? "invalid shape"}`
    );
  }

  if (parsed.data.stepId !== stepId) {
    throw new Error(
      `Resume recoverability error: progress metadata step ID mismatch for step "${stepId}" at "${relPath}"`
    );
  }

  return parsed.data;
}

export async function loadRecordedStepResultsOrThrow(
  workspacePath: string,
  parentStepId: string,
  resultStepIds: string[]
): Promise<StepResult[]> {
  const loaded: StepResult[] = [];
  for (const resultStepId of resultStepIds) {
    const result = await readStepMetadata(workspacePath, resultStepId);
    if (!result) {
      throw new Error(
        `Resume recoverability error: missing step metadata "_meta/steps/${resultStepId}.json" required by compositional step "${parentStepId}"`
      );
    }
    loaded.push(result);
  }
  return loaded;
}

export function addUniqueStepResultId(
  resultStepIds: string[],
  stepId: string
): void {
  if (!resultStepIds.includes(stepId)) {
    resultStepIds.push(stepId);
  }
}

function getSchemaForStepType(stepType: ProgressStepType): z.ZodType<CompositionalProgress> {
  switch (stepType) {
    case "parallel":
      return parallelProgressSchema;
    case "for_each":
      return forEachProgressSchema;
    case "branch":
      return branchProgressSchema;
    case "loop":
      return loopProgressSchema;
  }
}
