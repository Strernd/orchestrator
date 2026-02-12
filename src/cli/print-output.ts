import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { StepResult } from "../types.js";

export type PrintOutputSelector =
  | "last-agent"
  | "last-leaf"
  | { type: "step"; id: string }
  | { type: "file"; path: string };

interface StepMetadataEntry {
  step: StepResult;
  mtimeMs: number;
}

export function normalizePrintOutputOption(option: unknown): string | undefined {
  if (option === undefined || option === false || option === null) {
    return undefined;
  }
  if (option === true) {
    return "last-agent";
  }
  if (typeof option === "string") {
    const trimmed = option.trim();
    return trimmed === "" ? "last-agent" : trimmed;
  }
  throw new Error("Invalid --print-output option value");
}

export function parsePrintOutputSelector(raw: string): PrintOutputSelector {
  if (raw === "last-agent") {
    return "last-agent";
  }
  if (raw === "last-leaf") {
    return "last-leaf";
  }
  if (raw.startsWith("step:")) {
    const id = raw.slice("step:".length).trim();
    if (!id) {
      throw new Error('Invalid selector "step:". Provide a step ID after "step:".');
    }
    return { type: "step", id };
  }
  if (raw.startsWith("file:")) {
    const path = raw.slice("file:".length).trim();
    if (!path) {
      throw new Error('Invalid selector "file:". Provide a file path after "file:".');
    }
    return { type: "file", path };
  }

  throw new Error(
    `Invalid --print-output selector "${raw}". Use one of: last-agent, last-leaf, step:<id>, file:<path>.`
  );
}

export async function resolvePrintOutput(
  workspacePath: string,
  rawSelector: string
): Promise<string> {
  const selector = parsePrintOutputSelector(rawSelector);

  if (selector === "last-agent") {
    return resolveLastLeafOutput(workspacePath, (step) => step.stepType === "agent");
  }

  if (selector === "last-leaf") {
    return resolveLastLeafOutput(
      workspacePath,
      (step) => step.stepType === "agent" || step.stepType === "run"
    );
  }

  if (selector.type === "file") {
    return readWorkspaceRelativeFile(workspacePath, selector.path);
  }

  return resolveStepOutputById(workspacePath, selector.id);
}

async function resolveLastLeafOutput(
  workspacePath: string,
  predicate: (step: StepResult) => boolean
): Promise<string> {
  const entries = await readStepMetadataEntries(workspacePath);
  for (const entry of entries) {
    const step = entry.step;
    if (!predicate(step)) continue;
    if (!step.outputPath) continue;
    if (!(await workspaceRelativeFileExists(workspacePath, step.outputPath))) continue;
    return readWorkspaceRelativeFile(workspacePath, step.outputPath);
  }

  throw new Error("No matching step output found for requested selector.");
}

async function resolveStepOutputById(
  workspacePath: string,
  requestedId: string
): Promise<string> {
  const entries = await readStepMetadataEntries(workspacePath);
  const matches = entries.filter(
    (entry) =>
      entry.step.outputPath &&
      (entry.step.stepId === requestedId || entry.step.templateStepId === requestedId)
  );

  if (matches.length === 0) {
    throw new Error(`No step metadata found for selector "step:${requestedId}".`);
  }

  const validMatches: StepMetadataEntry[] = [];
  for (const entry of matches) {
    if (!entry.step.outputPath) continue;
    if (await workspaceRelativeFileExists(workspacePath, entry.step.outputPath)) {
      validMatches.push(entry);
    }
  }

  if (validMatches.length === 0) {
    throw new Error(
      `Step "${requestedId}" was found but no readable output file exists for its matched executions.`
    );
  }

  if (validMatches.length > 1) {
    const concreteIds = validMatches.map((entry) => entry.step.stepId).join(", ");
    throw new Error(
      `Selector "step:${requestedId}" is ambiguous. Matching concrete step IDs: ${concreteIds}.`
    );
  }

  return readWorkspaceRelativeFile(workspacePath, validMatches[0].step.outputPath as string);
}

async function readStepMetadataEntries(workspacePath: string): Promise<StepMetadataEntry[]> {
  const stepsDir = join(workspacePath, "_meta", "steps");
  let files: string[];
  try {
    files = await readdir(stepsDir);
  } catch {
    return [];
  }

  const entries: StepMetadataEntry[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const filePath = join(stepsDir, file);
    try {
      const [content, fileStat] = await Promise.all([
        readFile(filePath, "utf-8"),
        stat(filePath),
      ]);
      const step = JSON.parse(content) as StepResult;
      entries.push({
        step,
        mtimeMs: fileStat.mtimeMs,
      });
    } catch {
      // Ignore unreadable step metadata files.
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries;
}

async function readWorkspaceRelativeFile(
  workspacePath: string,
  relativePath: string
): Promise<string> {
  const fullPath = resolveWorkspaceRelativePath(workspacePath, relativePath);
  try {
    return await readFile(fullPath, "utf-8");
  } catch (err) {
    throw new Error(
      `Failed to read output file "${relativePath}": ${(err as Error).message}`
    );
  }
}

async function workspaceRelativeFileExists(
  workspacePath: string,
  relativePath: string
): Promise<boolean> {
  const fullPath = resolveWorkspaceRelativePath(workspacePath, relativePath);
  try {
    const fileStat = await stat(fullPath);
    return fileStat.isFile();
  } catch {
    return false;
  }
}

function resolveWorkspaceRelativePath(workspacePath: string, relativePath: string): string {
  if (isAbsolute(relativePath)) {
    throw new Error(`Expected workspace-relative path, got absolute path: "${relativePath}"`);
  }

  const fullPath = resolve(workspacePath, relativePath);
  const rel = relative(workspacePath, fullPath);
  const escapesWorkspace = rel === ".." || rel.startsWith(`..${pathSeparator()}`);
  if (escapesWorkspace) {
    throw new Error(`Path escapes workspace: "${relativePath}"`);
  }
  return fullPath;
}

function pathSeparator(): string {
  return process.platform === "win32" ? "\\" : "/";
}
