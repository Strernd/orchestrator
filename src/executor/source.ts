import type { InterpolationContext } from "../parser/interpolate.js";
import {
  readWorkspaceFile,
  workspaceFileExists,
} from "../workspace/files.js";

export async function loadStructuredSource(
  workspacePath: string,
  sourcePath: string,
  interpolationCtx: InterpolationContext
): Promise<unknown> {
  const direct = await readJsonIfExists(workspacePath, sourcePath);
  if (direct.exists && direct.valid) {
    return direct.value;
  }

  const fallbackPath = resolveStructuredFallbackPath(sourcePath, interpolationCtx);
  if (!fallbackPath) {
    if (direct.exists) {
      throw new Error(`Structured source "${sourcePath}" is not valid JSON`);
    }
    throw new Error(`Structured source "${sourcePath}" was not found`);
  }

  const fallback = await readJsonIfExists(workspacePath, fallbackPath);
  if (!fallback.exists) {
    throw new Error(
      `Structured source "${sourcePath}" requires structured sidecar "${fallbackPath}", but it was not found`
    );
  }
  if (!fallback.valid) {
    throw new Error(
      `Structured sidecar "${fallbackPath}" is not valid JSON`
    );
  }

  return fallback.value;
}

function resolveStructuredFallbackPath(
  sourcePath: string,
  interpolationCtx: InterpolationContext
): string | undefined {
  const steps = interpolationCtx.steps ?? {};
  for (const info of Object.values(steps)) {
    if (info.output !== sourcePath) continue;
    if (!info.structured_output) continue;
    return info.structured_output;
  }
  return undefined;
}

async function readJsonIfExists(
  workspacePath: string,
  path: string
): Promise<{ exists: false; valid: false } | { exists: true; valid: true; value: unknown } | { exists: true; valid: false }> {
  if (!(await workspaceFileExists(workspacePath, path))) {
    return { exists: false, valid: false };
  }

  const content = await readWorkspaceFile(workspacePath, path);
  try {
    return {
      exists: true,
      valid: true,
      value: JSON.parse(content),
    };
  } catch {
    return { exists: true, valid: false };
  }
}
