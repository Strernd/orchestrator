import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workflow, ref } from "../src/dsl/index.js";
import { runWorkflow } from "../src/executor/runner.js";
import { SilentReporter } from "../src/output/reporter.js";
import { parseWorkflowString } from "../src/parser/parse.js";
import type { RunContext, RunMetadata } from "../src/types.js";
import { buildDslFromDefinition } from "./helpers/dsl-from-definition.js";

const WORKFLOWS_DIR = join(process.cwd(), "workflows");

describe("dsl phase 5", () => {
  it("matches golden workflow fixtures and roundtrips through parser", async () => {
    const fixtureFiles = (await readdir(WORKFLOWS_DIR))
      .filter((name) => name.endsWith(".yaml"))
      .sort();

    expect(fixtureFiles.length).toBeGreaterThan(0);

    for (const fixtureFile of fixtureFiles) {
      const fixtureYaml = await readFile(join(WORKFLOWS_DIR, fixtureFile), "utf-8");
      const parsedFixture = parseWorkflowString(fixtureYaml);
      expect(parsedFixture.errors, `${fixtureFile} should parse`).toEqual([]);

      const builder = buildDslFromDefinition(parsedFixture.workflow);
      const validationResult = builder.validate();
      expect(validationResult, `${fixtureFile} DSL should validate`).toEqual({ ok: true });

      const dslYaml = builder.toYaml();
      const parsedDslYaml = parseWorkflowString(dslYaml);
      expect(parsedDslYaml.errors, `${fixtureFile} DSL YAML should parse`).toEqual([]);

      expect(parsedDslYaml.workflow, `${fixtureFile} DSL output should match fixture`).toEqual(
        parsedFixture.workflow
      );
      expect(parsedDslYaml.workflow, `${fixtureFile} DSL roundtrip should preserve definition`).toEqual(
        builder.toDefinition()
      );
    }
  });

  it("runs dsl.toDefinition() with the existing runner", async () => {
    const definition = workflow("DSL Runtime Integration")
      .steps((s) => [
        s.run("seed", {
          run: `cat > "$ORCHESTRATOR_OUTPUT" <<'JSON'\n{"items":[{"id":"a"},{"id":"b"}]}\nJSON`,
          output: "items.json",
        }),
        s.forEach("fanout")
          .source({
            source: ref("seed"),
            items: "items",
            as: "item",
          })
          .parallel(false)
          .run({
            run: "echo ${{ item.id }} > $ORCHESTRATOR_OUTPUT",
            output: "item-${{ item.id }}.txt",
          }),
        s.run("merge", {
          run: "cat item-*.txt > $ORCHESTRATOR_OUTPUT",
          output: "merged.txt",
        }),
      ])
      .toDefinition();

    const runId = "dsl-runtime-phase5";
    const workspacePath = await createWorkspace(runId, definition.name);

    await runWorkflow({
      workflow: definition,
      ctx: createContext(runId, workspacePath),
      reporter: new SilentReporter(),
    });

    expect(await readFile(join(workspacePath, "item-a.txt"), "utf-8")).toContain("a");
    expect(await readFile(join(workspacePath, "item-b.txt"), "utf-8")).toContain("b");
    expect((await readFile(join(workspacePath, "merged.txt"), "utf-8")).trim()).toBe("a\nb");

    const runMeta = JSON.parse(
      await readFile(join(workspacePath, "_meta", "run.json"), "utf-8")
    ) as RunMetadata;
    expect(runMeta.status).toBe("completed");
  });

  it("fails validation for unresolved step template references", () => {
    const result = workflow("Bad Ref")
      .steps((s) => [
        s.run("consume", {
          run: "echo bad > $ORCHESTRATOR_OUTPUT",
          input: "${{ steps.missing.output }}",
          output: "out.txt",
        }),
      ])
      .validate();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes("Unknown step template reference"))).toBe(
        true
      );
    }
  });

  it("fails validation for unresolved refs in agent system_prompt", () => {
    const result = workflow("Bad System Prompt Ref")
      .agent({ command: "mock-agent --prompt-file {prompt_file} --output {output}" })
      .steps((s) => [
        s.agent("summarize", {
          prompt: "Summarize",
          system_prompt: `Use ${ref("missing")}`,
          output: "summary.md",
        }),
      ])
      .validate();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes("Unknown step template reference"))).toBe(
        true
      );
    }
  });

  it("fails validation for duplicate step IDs", () => {
    const result = workflow("Duplicate Step Ids")
      .steps((s) => [
        s.run("dup", {
          run: "echo one > $ORCHESTRATOR_OUTPUT",
          output: "one.txt",
        }),
        s.branch("split")
          .source("decision.json")
          .condition("true")
          .then((b) => [
            b.run("dup", {
              run: "echo two > $ORCHESTRATOR_OUTPUT",
              output: "two.txt",
            }),
          ])
          .done(),
      ])
      .validate();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes("Duplicate step ID"))).toBe(true);
    }
  });

  it("fails validation for absolute step paths", () => {
    const result = workflow("Absolute Paths")
      .steps((s) => [
        s.run("abs", {
          run: "echo bad > $ORCHESTRATOR_OUTPUT",
          output: "/tmp/abs.txt",
        }),
      ])
      .validate();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes("workspace-relative"))).toBe(true);
    }
  });

  it("fails validation when step template references point to non-leaf steps", () => {
    const result = workflow("Non Leaf Ref")
      .steps((s) => [
        s.parallel("group", [
          s.run("left", {
            run: "echo left > $ORCHESTRATOR_OUTPUT",
            output: "left.txt",
          }),
          s.run("right", {
            run: "echo right > $ORCHESTRATOR_OUTPUT",
            output: "right.txt",
          }),
        ]),
        s.run("consume", {
          run: "echo use > $ORCHESTRATOR_OUTPUT",
          input: ref("group"),
          output: "consume.txt",
        }),
      ])
      .validate();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes("points to non-leaf step \"group\""))).toBe(
        true
      );
    }
  });
});

function createContext(
  runId: string,
  workspacePath: string,
  overrides?: Partial<RunContext>
): RunContext {
  return {
    runId,
    workspacePath,
    inputs: {},
    defaults: {},
    approveEach: false,
    dangerouslySkipPermissions: false,
    ...overrides,
  };
}

async function createWorkspace(runId: string, workflowName: string): Promise<string> {
  const workspacePath = await mkdtemp(join(tmpdir(), "orchestrator-dsl-phase5-"));
  await mkdir(join(workspacePath, "_meta", "steps"), { recursive: true });
  await mkdir(join(workspacePath, "_meta", "progress"), { recursive: true });

  const runMeta: RunMetadata = {
    runId,
    workflowName,
    workflowFile: "workflow.yaml",
    inputs: {},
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
