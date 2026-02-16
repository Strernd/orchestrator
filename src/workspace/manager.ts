import { mkdir, cp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { WorkflowDefinition, RunMetadata } from "../types.js";
import { interpolate } from "../parser/interpolate.js";

interface CreateWorkspaceOptions {
  compiledWorkflowYaml?: string;
  workflowSourcePath?: string;
}

/**
 * Create a new run workspace and return its absolute path.
 */
export async function createWorkspace(
  workflow: WorkflowDefinition,
  workflowFilePath: string,
  inputs: Record<string, string | number | boolean>,
  runId: string,
  options: CreateWorkspaceOptions = {}
): Promise<string> {
  // Interpolate workspace path
  const workspacePath = interpolate(workflow.workspace, {
    inputs,
    run_id: runId,
    timestamp: new Date().toISOString(),
  });

  // Create workspace directories
  const metaDir = join(workspacePath, "_meta", "steps");
  await mkdir(metaDir, { recursive: true });

  // Persist canonical workflow YAML used for execution
  if (options.compiledWorkflowYaml !== undefined) {
    await writeFile(
      join(workspacePath, "_meta", "workflow.yaml"),
      options.compiledWorkflowYaml,
      "utf-8"
    );
  } else {
    await cp(workflowFilePath, join(workspacePath, "_meta", "workflow.yaml"));
  }

  // Write inputs
  await writeFile(
    join(workspacePath, "_meta", "inputs.json"),
    JSON.stringify(inputs, null, 2)
  );

  // Initialize run metadata
  const runMeta: RunMetadata = {
    runId,
    workflowName: workflow.name,
    workflowFile: options.workflowSourcePath ?? workflowFilePath,
    inputs,
    startedAt: new Date().toISOString(),
    status: "running",
    totalCostUsd: 0,
    steps: {},
  };

  await writeFile(
    join(workspacePath, "_meta", "run.json"),
    JSON.stringify(runMeta, null, 2)
  );

  return workspacePath;
}

/**
 * Generate a unique run ID based on timestamp + random suffix.
 */
export function generateRunId(): string {
  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, "-").replace("Z", "");
  const suffix = randomBytes(3).toString("hex");
  return `${ts}-${suffix}`;
}
