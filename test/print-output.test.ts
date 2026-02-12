import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StepResult } from "../src/types.js";
import {
  normalizePrintOutputOption,
  parsePrintOutputSelector,
  resolvePrintOutput,
} from "../src/cli/print-output.js";

describe("print-output", () => {
  it("normalizes bare --print-output to last-agent", () => {
    expect(normalizePrintOutputOption(true)).toBe("last-agent");
    expect(normalizePrintOutputOption("")).toBe("last-agent");
    expect(normalizePrintOutputOption("  ")).toBe("last-agent");
  });

  it("parses supported selectors", () => {
    expect(parsePrintOutputSelector("last-agent")).toBe("last-agent");
    expect(parsePrintOutputSelector("last-leaf")).toBe("last-leaf");
    expect(parsePrintOutputSelector("step:extract")).toEqual({
      type: "step",
      id: "extract",
    });
    expect(parsePrintOutputSelector("file:summary.md")).toEqual({
      type: "file",
      path: "summary.md",
    });
  });

  it("resolves last-agent by latest metadata mtime", async () => {
    const workspace = await createWorkspace();
    await writeOutput(workspace, "a.md", "first-agent");
    await writeOutput(workspace, "b.md", "second-agent");

    await writeStep(workspace, "a", {
      stepId: "a",
      status: "completed",
      stepType: "agent",
      outputPath: "a.md",
      durationMs: 1,
    }, 1);
    await writeStep(workspace, "b", {
      stepId: "b",
      status: "completed",
      stepType: "agent",
      outputPath: "b.md",
      durationMs: 1,
    }, 2);

    const content = await resolvePrintOutput(workspace, "last-agent");
    expect(content).toBe("second-agent");
  });

  it("resolves last-leaf including run steps", async () => {
    const workspace = await createWorkspace();
    await writeOutput(workspace, "agent.md", "agent");
    await writeOutput(workspace, "run.txt", "run");

    await writeStep(workspace, "agent", {
      stepId: "agent",
      status: "completed",
      stepType: "agent",
      outputPath: "agent.md",
      durationMs: 1,
    }, 1);
    await writeStep(workspace, "run", {
      stepId: "run",
      status: "completed",
      stepType: "run",
      outputPath: "run.txt",
      durationMs: 1,
    }, 3);

    const content = await resolvePrintOutput(workspace, "last-leaf");
    expect(content).toBe("run");
  });

  it("resolves step selector and detects ambiguity", async () => {
    const workspace = await createWorkspace();
    await writeOutput(workspace, "x.md", "x");
    await writeStep(workspace, "extract", {
      stepId: "extract",
      templateStepId: "extract",
      status: "completed",
      stepType: "agent",
      outputPath: "x.md",
      durationMs: 1,
    }, 1);

    const direct = await resolvePrintOutput(workspace, "step:extract");
    expect(direct).toBe("x");

    await writeOutput(workspace, "x2.md", "x2");
    await writeStep(workspace, "extract-002", {
      stepId: "extract-002",
      templateStepId: "extract",
      status: "completed",
      stepType: "agent",
      outputPath: "x2.md",
      durationMs: 1,
    }, 2);

    await expect(resolvePrintOutput(workspace, "step:extract")).rejects.toThrow(
      "ambiguous"
    );
  });

  it("resolves file selector and rejects paths outside workspace", async () => {
    const workspace = await createWorkspace();
    await writeOutput(workspace, "summary.md", "hello");

    const content = await resolvePrintOutput(workspace, "file:summary.md");
    expect(content).toBe("hello");

    await expect(resolvePrintOutput(workspace, "file:../secret.txt")).rejects.toThrow(
      "escapes workspace"
    );
  });
});

async function createWorkspace(): Promise<string> {
  const workspacePath = await mkdtemp(join(tmpdir(), "orchestrator-print-output-test-"));
  await mkdir(join(workspacePath, "_meta", "steps"), { recursive: true });
  return workspacePath;
}

async function writeOutput(
  workspacePath: string,
  relativePath: string,
  content: string
): Promise<void> {
  await writeFile(join(workspacePath, relativePath), content, "utf-8");
}

async function writeStep(
  workspacePath: string,
  fileName: string,
  step: StepResult,
  mtimeOffsetMs: number
): Promise<void> {
  const path = join(workspacePath, "_meta", "steps", `${fileName}.json`);
  await writeFile(path, JSON.stringify(step, null, 2), "utf-8");
  const ts = new Date(1_700_000_000_000 + mtimeOffsetMs);
  await utimes(path, ts, ts);
}
