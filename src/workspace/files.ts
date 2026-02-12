import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, extname, join } from "node:path";
import { glob } from "glob";

/**
 * Read a file from the workspace.
 */
export async function readWorkspaceFile(
  workspacePath: string,
  relativePath: string
): Promise<string> {
  const fullPath = join(workspacePath, relativePath);
  return readFile(fullPath, "utf-8");
}

/**
 * Write a file to the workspace, creating parent directories as needed.
 */
export async function writeWorkspaceFile(
  workspacePath: string,
  relativePath: string,
  content: string
): Promise<void> {
  const fullPath = join(workspacePath, relativePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
}

export async function ensureWorkspaceDir(
  workspacePath: string,
  relativeDir: string
): Promise<void> {
  await mkdir(join(workspacePath, relativeDir), { recursive: true });
}

export async function removeWorkspaceFile(
  workspacePath: string,
  relativePath: string
): Promise<void> {
  try {
    await rm(join(workspacePath, relativePath), { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export async function workspaceFileExists(
  workspacePath: string,
  relativePath: string
): Promise<boolean> {
  try {
    await access(join(workspacePath, relativePath), fsConstants.F_OK);
    const fileStat = await stat(join(workspacePath, relativePath));
    return fileStat.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve `input` entries into concrete file paths (relative to workspace).
 * Empty strings are dropped to support `${{ steps.<id>.output }}` on skipped steps.
 */
export async function resolveWorkspaceInputPaths(
  workspacePath: string,
  input: string | string[] | undefined
): Promise<string[]> {
  if (!input) return [];

  const paths = Array.isArray(input) ? input : [input];
  const resolved: string[] = [];

  for (const entry of paths) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;

    if (isGlobPattern(trimmed)) {
      const matches = (await glob(trimmed, { cwd: workspacePath, nodir: true })).sort();
      resolved.push(...matches);
      continue;
    }

    if (!(await workspaceFileExists(workspacePath, trimmed))) {
      throw new Error(`Input file not found: ${trimmed}`);
    }

    resolved.push(trimmed);
  }

  return resolved;
}

/**
 * Read concrete input file paths and return path+content tuples.
 */
export async function readWorkspaceInputFiles(
  workspacePath: string,
  inputPaths: string[]
): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = [];
  for (const path of inputPaths) {
    const content = await readWorkspaceFile(workspacePath, path);
    files.push({ path, content });
  }
  return files;
}

/**
 * Read multiple files matching a glob pattern from the workspace.
 * Returns an array of { path, content } objects.
 */
export async function readWorkspaceGlob(
  workspacePath: string,
  pattern: string
): Promise<{ path: string; content: string }[]> {
  const matches = await glob(pattern, { cwd: workspacePath, nodir: true });
  const sorted = matches.sort();

  const results: { path: string; content: string }[] = [];
  for (const match of sorted) {
    const content = await readFile(join(workspacePath, match), "utf-8");
    results.push({ path: match, content });
  }

  return results;
}

export function structuredOutputPath(relativeOutputPath: string): string {
  if (relativeOutputPath.endsWith(".json")) {
    return relativeOutputPath;
  }

  const ext = extname(relativeOutputPath);
  if (ext) {
    return relativeOutputPath.slice(0, -ext.length) + ".json";
  }

  return `${relativeOutputPath}.json`;
}

/**
 * Resolve and read structured JSON for branch/for-each sources.
 */
export async function readStructuredOutput(
  workspacePath: string,
  sourcePath: string
): Promise<unknown> {
  const directExists = await workspaceFileExists(workspacePath, sourcePath);
  if (directExists) {
    try {
      const direct = await readWorkspaceFile(workspacePath, sourcePath);
      return JSON.parse(direct);
    } catch {
      // Fall through to sidecar resolution.
    }
  }

  const sidecarPath = structuredOutputPath(sourcePath);
  if (!(await workspaceFileExists(workspacePath, sidecarPath))) {
    throw new Error(
      `Structured source "${sourcePath}" was not found as JSON or sidecar JSON`
    );
  }

  const sidecar = await readWorkspaceFile(workspacePath, sidecarPath);
  try {
    return JSON.parse(sidecar);
  } catch (err) {
    throw new Error(
      `Structured source "${sidecarPath}" is not valid JSON: ${(err as Error).message}`
    );
  }
}

function isGlobPattern(path: string): boolean {
  return path.includes("*") || path.includes("?") || path.includes("[");
}
