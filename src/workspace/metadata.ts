import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunMetadata, StepResult } from "../types.js";

/**
 * Read the run metadata from the workspace.
 */
export async function readRunMetadata(
  workspacePath: string
): Promise<RunMetadata> {
  const content = await readFile(
    join(workspacePath, "_meta", "run.json"),
    "utf-8"
  );
  return JSON.parse(content);
}

/**
 * Update the run metadata in the workspace.
 */
export async function updateRunMetadata(
  workspacePath: string,
  update: Partial<RunMetadata>
): Promise<void> {
  const meta = await readRunMetadata(workspacePath);
  Object.assign(meta, update);
  await writeFile(
    join(workspacePath, "_meta", "run.json"),
    JSON.stringify(meta, null, 2)
  );
}

/**
 * Write per-step metadata.
 */
export async function writeStepMetadata(
  workspacePath: string,
  stepId: string,
  result: StepResult
): Promise<void> {
  await writeFile(
    join(workspacePath, "_meta", "steps", `${stepId}.json`),
    JSON.stringify(result, null, 2)
  );
}

/**
 * Read per-step metadata.
 */
export async function readStepMetadata(
  workspacePath: string,
  stepId: string
): Promise<StepResult | null> {
  try {
    const content = await readFile(
      join(workspacePath, "_meta", "steps", `${stepId}.json`),
      "utf-8"
    );
    return JSON.parse(content);
  } catch {
    return null;
  }
}
