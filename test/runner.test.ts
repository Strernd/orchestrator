import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "../src/executor/runner.js";
import { SilentReporter } from "../src/output/reporter.js";
import type {
  RunContext,
  RunMetadata,
  StepResult,
  WorkflowDefinition,
} from "../src/types.js";

describe("runWorkflow", () => {
  it("finalizes run metadata as failed on critical uncaught errors", async () => {
    const workspacePath = await createWorkspace("run-test-1", "Critical Failure");

    const workflow: WorkflowDefinition = {
      name: "Critical Failure",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "step-a",
          run: "echo hi > $ORCHESTRATOR_OUTPUT",
          output: "out.txt",
        },
      ],
    };

    const ctx = createContext("run-test-1", workspacePath, {
      resumeFrom: "missing-step-id",
    });

    await expect(
      runWorkflow({
        workflow,
        ctx,
        reporter: new SilentReporter(),
      })
    ).rejects.toThrow('Unknown --resume-from step ID: "missing-step-id"');

    const updated = JSON.parse(
      await readFile(join(workspacePath, "_meta", "run.json"), "utf-8")
    ) as RunMetadata;
    expect(updated.status).toBe("failed");
    expect(updated.completedAt).toBeDefined();
  });

  it("resumes parallel steps using persisted member progress", async () => {
    const workspacePath = await createWorkspace("run-parallel-1", "Parallel Resume");
    await writeFile(join(workspacePath, "left.txt"), "left\n");
    await writeStepMetadata(workspacePath, "left", {
      stepId: "left",
      templateStepId: "left",
      stepType: "run",
      status: "completed",
      outputPath: "left.txt",
      output: "left\n",
      durationMs: 1,
    });
    await writeProgress(workspacePath, "fanout", {
      version: 1,
      stepType: "parallel",
      stepId: "fanout",
      updatedAt: new Date().toISOString(),
      members: ["left", "right"],
      member_status: { left: "completed" },
      result_step_ids: ["left"],
      status: "running",
    });

    const workflow: WorkflowDefinition = {
      name: "Parallel Resume",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "fanout",
          parallel: [
            {
              id: "left",
              run: "echo left >> trace.log; echo left > $ORCHESTRATOR_OUTPUT",
              output: "left.txt",
            },
            {
              id: "right",
              run: "echo right >> trace.log; echo right > $ORCHESTRATOR_OUTPUT",
              output: "right.txt",
            },
          ],
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-parallel-1", workspacePath, { resumeFrom: "fanout" }),
      reporter: new SilentReporter(),
    });

    const trace = await readFile(join(workspacePath, "trace.log"), "utf-8");
    expect(trace.trim()).toBe("right");
    expect(await readFile(join(workspacePath, "right.txt"), "utf-8")).toContain("right");
    expect(await readFile(join(workspacePath, "after.txt"), "utf-8")).toContain("done");
  });

  it("fails compositional resume when progress metadata is missing", async () => {
    const workspacePath = await createWorkspace("run-parallel-missing", "Parallel Missing");

    const workflow: WorkflowDefinition = {
      name: "Parallel Missing",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "fanout",
          parallel: [
            {
              id: "left",
              run: "echo left > $ORCHESTRATOR_OUTPUT",
              output: "left.txt",
            },
            {
              id: "right",
              run: "echo right > $ORCHESTRATOR_OUTPUT",
              output: "right.txt",
            },
          ],
        },
      ],
    };

    await expect(
      runWorkflow({
        workflow,
        ctx: createContext("run-parallel-missing", workspacePath, {
          resumeFrom: "fanout",
        }),
        reporter: new SilentReporter(),
      })
    ).rejects.toThrow(
      'Resume recoverability error: missing compositional progress metadata for step "fanout"'
    );
  });

  it("fails resume preflight when skipped prior for_each progress metadata is missing", async () => {
    const workspacePath = await createWorkspace("run-resume-prefetch-foreach", "Resume Preflight ForEach");

    const workflow: WorkflowDefinition = {
      name: "Resume Preflight ForEach",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "fanout",
          for_each: {
            source: "items.json",
            items: "items",
            as: "item",
          },
          parallel: false,
          run: "echo ${{ item.id }} > $ORCHESTRATOR_OUTPUT",
          output: "out-${{ item.id }}.txt",
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    await expect(
      runWorkflow({
        workflow,
        ctx: createContext("run-resume-prefetch-foreach", workspacePath, {
          resumeFrom: "after",
        }),
        reporter: new SilentReporter(),
      })
    ).rejects.toThrow(
      'Resume recoverability error: missing compositional progress metadata for step "fanout"'
    );
  });

  it("fails resume preflight when skipped prior branch progress metadata is missing", async () => {
    const workspacePath = await createWorkspace("run-resume-prefetch-branch", "Resume Preflight Branch");

    const workflow: WorkflowDefinition = {
      name: "Resume Preflight Branch",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "decide",
          branch: {
            source: "decision.json",
            condition: "run === true",
            then: [
              {
                id: "then-step",
                run: "echo then > $ORCHESTRATOR_OUTPUT",
                output: "then.txt",
              },
            ],
            else: [
              {
                id: "else-step",
                run: "echo else > $ORCHESTRATOR_OUTPUT",
                output: "else.txt",
              },
            ],
          },
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    await expect(
      runWorkflow({
        workflow,
        ctx: createContext("run-resume-prefetch-branch", workspacePath, {
          resumeFrom: "after",
        }),
        reporter: new SilentReporter(),
      })
    ).rejects.toThrow(
      'Resume recoverability error: missing compositional progress metadata for step "decide"'
    );
  });

  it("fails resume preflight when skipped prior loop progress metadata is missing", async () => {
    const workspacePath = await createWorkspace("run-resume-prefetch-loop", "Resume Preflight Loop");

    const workflow: WorkflowDefinition = {
      name: "Resume Preflight Loop",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "iterate",
          loop: {
            condition: "loop.iteration <= 2",
            max_iterations: 2,
            body: [
              {
                id: "work",
                run: "echo work > $ORCHESTRATOR_OUTPUT",
                output: "work-${{ loop.iteration }}.txt",
              },
            ],
          },
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    await expect(
      runWorkflow({
        workflow,
        ctx: createContext("run-resume-prefetch-loop", workspacePath, {
          resumeFrom: "after",
        }),
        reporter: new SilentReporter(),
      })
    ).rejects.toThrow(
      'Resume recoverability error: missing compositional progress metadata for step "iterate"'
    );
  });

  it("resumes for_each steps using persisted queue state", async () => {
    const workspacePath = await createWorkspace("run-foreach-1", "ForEach Resume");
    await writeFile(
      join(workspacePath, "items.json"),
      JSON.stringify({ items: [{ id: "a" }, { id: "b" }] }, null, 2)
    );
    await writeFile(join(workspacePath, "out-a.txt"), "a\n");
    await writeStepMetadata(workspacePath, "fanout-001", {
      stepId: "fanout-001",
      templateStepId: "fanout",
      stepType: "run",
      status: "completed",
      outputPath: "out-a.txt",
      output: "a\n",
      durationMs: 1,
      for_each: { index: 1 },
    });
    await writeProgress(workspacePath, "fanout", {
      version: 1,
      stepType: "for_each",
      stepId: "fanout",
      updatedAt: new Date().toISOString(),
      items: [{ id: "a" }, { id: "b" }],
      pending_indices: [2],
      in_flight_indices: [],
      completed_indices: [1],
      failed_indices: [],
      result_step_ids: ["fanout-001"],
      status: "running",
    });

    const workflow: WorkflowDefinition = {
      name: "ForEach Resume",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "fanout",
          for_each: {
            source: "items.json",
            items: "items",
            as: "item",
          },
          parallel: false,
          run: "echo ${{ item.id }} >> trace.log; echo ${{ item.id }} > $ORCHESTRATOR_OUTPUT",
          output: "out-${{ item.id }}.txt",
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    const reporter = new CaptureReporter();
    await runWorkflow({
      workflow,
      ctx: createContext("run-foreach-1", workspacePath, { resumeFrom: "fanout" }),
      reporter,
    });
    expect(reporter.failures).toEqual([]);

    const trace = await readFile(join(workspacePath, "trace.log"), "utf-8");
    expect(trace.trim()).toBe("b");
    expect(await readFile(join(workspacePath, "out-b.txt"), "utf-8")).toContain("b");
    expect(await readFile(join(workspacePath, "after.txt"), "utf-8")).toContain("done");
  });

  it("resumes branch steps using persisted chosen-branch cursor", async () => {
    const workspacePath = await createWorkspace("run-branch-1", "Branch Resume");
    await writeFile(
      join(workspacePath, "branch-source.json"),
      JSON.stringify({ should_run: true }, null, 2)
    );
    await writeFile(join(workspacePath, "then-a.txt"), "then-a\n");
    await writeStepMetadata(workspacePath, "then-a", {
      stepId: "then-a",
      templateStepId: "then-a",
      stepType: "run",
      status: "completed",
      outputPath: "then-a.txt",
      output: "then-a\n",
      durationMs: 1,
    });
    await writeProgress(workspacePath, "decide", {
      version: 1,
      stepType: "branch",
      stepId: "decide",
      updatedAt: new Date().toISOString(),
      chosen_branch: "then",
      next_step_index: 1,
      result_step_ids: ["then-a"],
      status: "running",
    });

    const workflow: WorkflowDefinition = {
      name: "Branch Resume",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "decide",
          branch: {
            source: "branch-source.json",
            condition: "should_run == true",
            then: [
              {
                id: "then-a",
                run: "echo then-a >> trace.log; echo then-a > $ORCHESTRATOR_OUTPUT",
                output: "then-a.txt",
              },
              {
                id: "then-b",
                run: "echo then-b >> trace.log; echo then-b > $ORCHESTRATOR_OUTPUT",
                output: "then-b.txt",
              },
            ],
            else: [
              {
                id: "else-a",
                run: "echo else-a > $ORCHESTRATOR_OUTPUT",
                output: "else-a.txt",
              },
            ],
          },
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-branch-1", workspacePath, { resumeFrom: "decide" }),
      reporter: new SilentReporter(),
    });

    const trace = await readFile(join(workspacePath, "trace.log"), "utf-8");
    expect(trace.trim()).toBe("then-b");
    const skippedElse = JSON.parse(
      await readFile(join(workspacePath, "_meta", "steps", "else-a.json"), "utf-8")
    ) as StepResult;
    expect(skippedElse.status).toBe("skipped");
    expect(await readFile(join(workspacePath, "after.txt"), "utf-8")).toContain("done");
  });

  it("resumes loop steps using persisted iteration and body cursor", async () => {
    const workspacePath = await createWorkspace("run-loop-1", "Loop Resume");
    await writeFile(join(workspacePath, "iter-1.txt"), "i1\n");
    await writeStepMetadata(workspacePath, "work--loop-001", {
      stepId: "work--loop-001",
      templateStepId: "work",
      stepType: "run",
      status: "completed",
      outputPath: "iter-1.txt",
      output: "i1\n",
      durationMs: 1,
      loop: { iteration: 1 },
    });
    await writeProgress(workspacePath, "iterate", {
      version: 1,
      stepType: "loop",
      stepId: "iterate",
      updatedAt: new Date().toISOString(),
      max_iterations: 3,
      next_iteration: 1,
      next_body_index: 1,
      result_step_ids: ["work--loop-001"],
      status: "running",
    });

    const workflow: WorkflowDefinition = {
      name: "Loop Resume",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "iterate",
          loop: {
            condition: "loop.iteration <= 2",
            max_iterations: 3,
            body: [
              {
                id: "work",
                run: "echo i${{ loop.iteration }} >> trace.log; echo i${{ loop.iteration }} > $ORCHESTRATOR_OUTPUT",
                output: "iter-${{ loop.iteration }}.txt",
              },
              {
                id: "mark",
                run: "echo m${{ loop.iteration }} >> trace.log; echo m${{ loop.iteration }} > $ORCHESTRATOR_OUTPUT",
                output: "mark-${{ loop.iteration }}.txt",
              },
            ],
          },
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-loop-1", workspacePath, { resumeFrom: "iterate" }),
      reporter: new SilentReporter(),
    });

    const trace = await readFile(join(workspacePath, "trace.log"), "utf-8");
    expect(trace.trim().split("\n")).toEqual(["m1", "i2", "m2"]);
    expect(await readFile(join(workspacePath, "after.txt"), "utf-8")).toContain("done");
  });

  it("accepts richer nested output_schema constraints at runtime", async () => {
    const workspacePath = await createWorkspace("run-schema-valid", "Schema Runtime Valid");

    const workflow: WorkflowDefinition = {
      name: "Schema Runtime Valid",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "emit",
          run: "printf '%s' '{\"user\":{\"id\":7,\"name\":\"Ada\"},\"tags\":[\"core\"],\"score\":0.9}' > $ORCHESTRATOR_OUTPUT",
          output: "result.txt",
          output_schema: {
            type: "object",
            required: ["user", "tags", "score"],
            additionalProperties: false,
            properties: {
              user: {
                type: "object",
                required: ["id", "name"],
                additionalProperties: false,
                properties: {
                  id: { type: "integer", minimum: 1 },
                  name: { type: "string", minLength: 2 },
                },
              },
              tags: {
                type: "array",
                minItems: 1,
                items: { type: "string", pattern: "^[a-z]+$" },
              },
              score: { type: "number", minimum: 0, maximum: 1 },
            },
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-schema-valid", workspacePath),
      reporter: new SilentReporter(),
    });

    const stepMeta = await readStepMetadata(workspacePath, "emit");
    expect(stepMeta.status).toBe("completed");
    expect(stepMeta.structuredOutputPath).toBe("result.json");
    expect(await readFile(join(workspacePath, "result.json"), "utf-8")).toContain(
      "\"score\": 0.9"
    );
  });

  it("keeps failed-continued fallback envelope behavior for output_schema validation failures", async () => {
    const workspacePath = await createWorkspace("run-schema-fallback", "Schema Fallback");

    const workflow: WorkflowDefinition = {
      name: "Schema Fallback",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "bad-shape",
          run: "printf '%s' '{\"user\":{\"id\":\"oops\"},\"tags\":[]}' > $ORCHESTRATOR_OUTPUT",
          output: "bad.txt",
          on_failure: "continue",
          output_schema: {
            type: "object",
            required: ["user", "tags"],
            additionalProperties: false,
            properties: {
              user: {
                type: "object",
                required: ["id"],
                properties: {
                  id: { type: "integer", minimum: 1 },
                },
              },
              tags: {
                type: "array",
                minItems: 1,
                items: { type: "string" },
              },
            },
          },
        },
        {
          id: "after",
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          output: "after.txt",
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-schema-fallback", workspacePath),
      reporter: new SilentReporter(),
    });

    const failedStep = await readStepMetadata(workspacePath, "bad-shape");
    expect(failedStep.status).toBe("failed-continued");
    expect(failedStep.error).toContain("output_schema validation failed");

    const fallbackOutput = JSON.parse(
      await readFile(join(workspacePath, "bad.txt"), "utf-8")
    ) as Record<string, unknown>;
    const fallbackStructured = JSON.parse(
      await readFile(join(workspacePath, "bad.json"), "utf-8")
    ) as Record<string, unknown>;

    expect(fallbackOutput).toMatchObject({
      _failed: true,
      _step_id: "bad-shape",
    });
    expect(Object.keys(fallbackOutput).sort()).toEqual(["_error", "_failed", "_step_id"]);
    expect(fallbackStructured).toEqual(fallbackOutput);
    expect(await readFile(join(workspacePath, "after.txt"), "utf-8")).toContain("done");
  });

  it("treats invalid output_schema definitions as step failures", async () => {
    const workspacePath = await createWorkspace("run-schema-invalid", "Schema Invalid");

    const workflow: WorkflowDefinition = {
      name: "Schema Invalid",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "invalid-schema",
          run: "printf '%s' '{\"name\":\"Ada\"}' > $ORCHESTRATOR_OUTPUT",
          output: "invalid.txt",
          output_schema: {
            type: "object",
            required: "name",
            properties: {
              name: { type: "string" },
            },
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-schema-invalid", workspacePath),
      reporter: new SilentReporter(),
    });

    const stepMeta = await readStepMetadata(workspacePath, "invalid-schema");
    expect(stepMeta.status).toBe("failed");
    expect(stepMeta.error).toContain("invalid JSON Schema");
  });

  it("writes top-level compositional metadata records and normalized concrete envelopes", async () => {
    const workspacePath = await createWorkspace("run-meta-1", "Metadata Completeness");
    await writeFile(
      join(workspacePath, "items.json"),
      JSON.stringify({ items: [{ value: "a" }, { value: "b" }] }, null, 2)
    );
    await writeFile(
      join(workspacePath, "branch-source.json"),
      JSON.stringify({ should_run: false }, null, 2)
    );

    const workflow: WorkflowDefinition = {
      name: "Metadata Completeness",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "fanout",
          parallel: [
            {
              id: "left",
              run: "echo left > $ORCHESTRATOR_OUTPUT",
              output: "left.txt",
            },
            {
              id: "right",
              run: "echo right > $ORCHESTRATOR_OUTPUT",
              output: "right.txt",
            },
          ],
        },
        {
          id: "expand",
          for_each: {
            source: "items.json",
            items: "items",
            as: "item",
          },
          parallel: false,
          run: "echo ${{ item.value }} > $ORCHESTRATOR_OUTPUT",
          output: "item-${{ item.value }}.txt",
        },
        {
          id: "decide",
          branch: {
            source: "branch-source.json",
            condition: "should_run",
            then: [
              {
                id: "then-step",
                run: "echo then > $ORCHESTRATOR_OUTPUT",
                output: "then.txt",
              },
            ],
            else: [
              {
                id: "else-step",
                run: "echo else > $ORCHESTRATOR_OUTPUT",
                output: "else.txt",
              },
            ],
          },
        },
        {
          id: "iterate",
          loop: {
            condition: "loop.iteration <= 2",
            max_iterations: 2,
            body: [
              {
                id: "loop-work",
                run: "echo i${{ loop.iteration }} > $ORCHESTRATOR_OUTPUT",
                output: "loop-${{ loop.iteration }}.txt",
              },
            ],
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-meta-1", workspacePath),
      reporter: new SilentReporter(),
    });

    for (const [stepId, stepType] of [
      ["fanout", "parallel"],
      ["expand", "for_each"],
      ["decide", "branch"],
      ["iterate", "loop"],
    ] as const) {
      const meta = await readStepMetadata(workspacePath, stepId);
      expect(meta.templateStepId).toBe(stepId);
      expect(meta.stepType).toBe(stepType);
      expect(meta.status, `${stepId} status`).toBe("completed");
      expect(meta.durationMs).toBeGreaterThanOrEqual(0);
    }

    const skippedThen = await readStepMetadata(workspacePath, "then-step");
    expect(skippedThen.templateStepId).toBe("then-step");
    expect(skippedThen.stepType).toBe("run");
    expect(skippedThen.status).toBe("skipped");
    expect(skippedThen.durationMs).toBe(0);

    const firstForEach = await readStepMetadata(workspacePath, "expand-001");
    expect(firstForEach.templateStepId).toBe("expand");
    expect(firstForEach.stepType).toBe("run");
    expect(firstForEach.for_each).toEqual({ index: 1 });

    const firstLoop = await readStepMetadata(workspacePath, "loop-work--loop-001");
    expect(firstLoop.templateStepId).toBe("loop-work");
    expect(firstLoop.stepType).toBe("run");
    expect(firstLoop.loop).toEqual({ iteration: 1 });
  });

  it("records top-level compositional failure metadata with error details", async () => {
    const workspacePath = await createWorkspace("run-meta-2", "Metadata Failure");

    const workflow: WorkflowDefinition = {
      name: "Metadata Failure",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      steps: [
        {
          id: "fanout",
          parallel: [
            {
              id: "ok",
              run: "echo ok > $ORCHESTRATOR_OUTPUT",
              output: "ok.txt",
            },
            {
              id: "bad",
              run: "echo boom >&2; exit 1",
              output: "bad.txt",
            },
          ],
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-meta-2", workspacePath),
      reporter: new SilentReporter(),
    });

    const fanoutMeta = await readStepMetadata(workspacePath, "fanout");
    expect(fanoutMeta.templateStepId).toBe("fanout");
    expect(fanoutMeta.stepType).toBe("parallel");
    expect(fanoutMeta.status).toBe("failed");
    expect(fanoutMeta.error).toContain("boom");
    expect(fanoutMeta.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("runs claude-code adapter steps with explicit bin override", async () => {
    const workspacePath = await createWorkspace("run-adapter-claude", "Adapter Claude");

    const workflow: WorkflowDefinition = {
      name: "Adapter Claude",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      agent: {
        adapter: {
          name: "claude-code",
          bin: "sh",
          args: ["-c", "printf '{\"result\":\"adapter-ok\"}'"],
        },
      },
      steps: [
        {
          id: "summarize",
          prompt: "Summarize",
          output: "summary.md",
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-adapter-claude", workspacePath, {
        agentAdapter: workflow.agent?.adapter,
      }),
      reporter: new SilentReporter(),
    });

    const summary = await readFile(join(workspacePath, "summary.md"), "utf-8");
    expect(summary).toBe("adapter-ok");
  });

  it("tracks agent cost from total_cost_usd payload field", async () => {
    const workspacePath = await createWorkspace("run-adapter-claude-cost", "Adapter Claude Cost");

    const workflow: WorkflowDefinition = {
      name: "Adapter Claude Cost",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      agent: {
        adapter: {
          name: "claude-code",
          bin: "sh",
          args: [
            "-c",
            "printf '{\"result\":\"cost-ok\",\"total_cost_usd\":0.1234,\"num_turns\":7}'",
          ],
        },
      },
      steps: [
        {
          id: "summarize",
          prompt: "Summarize",
          output: "summary.md",
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-adapter-claude-cost", workspacePath, {
        agentAdapter: workflow.agent?.adapter,
      }),
      reporter: new SilentReporter(),
    });

    const meta = await readStepMetadata(workspacePath, "summarize");
    expect(meta.costUsd).toBeCloseTo(0.1234, 6);
    expect(meta.numTurns).toBe(7);
  });

  it("runs codex adapter steps and validates structured output", async () => {
    const workspacePath = await createWorkspace("run-adapter-codex", "Adapter Codex");

    const workflow: WorkflowDefinition = {
      name: "Adapter Codex",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      agent: {
        adapter: {
          name: "codex",
          bin: "sh",
          args: [
            "-c",
            "printf 'adapter-result' > \"$AGENT_OUTPUT\"; printf '{\"items\":[\"a\",\"b\"]}' > \"$AGENT_STRUCTURED_OUTPUT\"",
          ],
        },
      },
      steps: [
        {
          id: "extract",
          prompt: "Extract structured output",
          output: "extract.md",
          output_schema: {
            type: "object",
            properties: {
              items: {
                type: "array",
                items: { type: "string" },
              },
            },
            required: ["items"],
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-adapter-codex", workspacePath, {
        agentAdapter: workflow.agent?.adapter,
      }),
      reporter: new SilentReporter(),
    });

    const output = await readFile(join(workspacePath, "extract.md"), "utf-8");
    expect(output).toBe("adapter-result");

    const structured = JSON.parse(
      await readFile(join(workspacePath, "extract.json"), "utf-8")
    ) as { items: string[] };
    expect(structured.items).toEqual(["a", "b"]);
  });

  it("requires AGENT_STRUCTURED_OUTPUT for output_schema even when payload includes structured", async () => {
    const workspacePath = await createWorkspace("run-adapter-claude-structured-missing-file", "Adapter Claude Structured Missing File");

    const workflow: WorkflowDefinition = {
      name: "Adapter Claude Structured Missing File",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      agent: {
        adapter: {
          name: "claude-code",
          bin: "sh",
          args: [
            "-c",
            "node -e 'process.stdout.write(JSON.stringify({ result: \"ok\", structured: { items: [\"a\", \"b\"] } }))'",
          ],
        },
      },
      steps: [
        {
          id: "extract",
          prompt: "Extract structured output",
          output: "extract.md",
          output_schema: {
            type: "object",
            properties: {
              items: {
                type: "array",
                items: { type: "string" },
              },
            },
            required: ["items"],
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-adapter-claude-structured-missing-file", workspacePath, {
        agentAdapter: workflow.agent?.adapter,
      }),
      reporter: new SilentReporter(),
    });

    const extract = await readStepMetadata(workspacePath, "extract");
    expect(extract.status).toBe("failed");
    expect(extract.error).toContain("AGENT_STRUCTURED_OUTPUT");
  });

  it("wraps claude-code structured array output into schema object when unambiguous", async () => {
    const workspacePath = await createWorkspace("run-adapter-claude-wrap", "Adapter Claude Wrap");

    const workflow: WorkflowDefinition = {
      name: "Adapter Claude Wrap",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      agent: {
        adapter: {
          name: "claude-code",
          bin: "sh",
          args: [
            "-c",
            "printf '{\"result\":\"ok\"}'; printf '[{\"id\":\"s1\",\"title\":\"Scenario\"}]' > \"$AGENT_STRUCTURED_OUTPUT\"",
          ],
        },
      },
      steps: [
        {
          id: "extract",
          prompt: "Extract structured output",
          output: "extract.md",
          output_schema: {
            type: "object",
            properties: {
              scenarios: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                  },
                  required: ["id", "title"],
                },
              },
            },
            required: ["scenarios"],
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-adapter-claude-wrap", workspacePath, {
        agentAdapter: workflow.agent?.adapter,
      }),
      reporter: new SilentReporter(),
    });

    const output = await readFile(join(workspacePath, "extract.md"), "utf-8");
    expect(output).toBe("ok");

    const structured = JSON.parse(
      await readFile(join(workspacePath, "extract.json"), "utf-8")
    ) as { scenarios: Array<{ id: string; title: string }> };
    expect(structured.scenarios).toHaveLength(1);
    expect(structured.scenarios[0].id).toBe("s1");
  });

  it("uses file-only structured output even when payload is mixed prose", async () => {
    const workspacePath = await createWorkspace("run-adapter-claude-mixed-text", "Adapter Claude Mixed Text");

    const workflow: WorkflowDefinition = {
      name: "Adapter Claude Mixed Text",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      agent: {
        adapter: {
          name: "claude-code",
          bin: "sh",
          args: [
            "-c",
            "printf 'Quick note: {\"foo\":1}. Not the structured payload.'; printf '{\"scenarios\":[{\"id\":\"s1\",\"title\":\"T\",\"description\":\"D\",\"why_isr\":\"W\"}]}' > \"$AGENT_STRUCTURED_OUTPUT\"",
          ],
        },
      },
      steps: [
        {
          id: "extract",
          prompt: "Extract scenarios",
          output: "extract.md",
          output_schema: {
            type: "object",
            properties: {
              scenarios: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                    description: { type: "string" },
                    why_isr: { type: "string" },
                  },
                  required: ["id", "title", "description", "why_isr"],
                },
              },
            },
            required: ["scenarios"],
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-adapter-claude-mixed-text", workspacePath, {
        agentAdapter: workflow.agent?.adapter,
      }),
      reporter: new SilentReporter(),
    });

    const output = await readFile(join(workspacePath, "extract.md"), "utf-8");
    expect(output).toContain("Quick note");

    const structured = JSON.parse(
      await readFile(join(workspacePath, "extract.json"), "utf-8")
    ) as { scenarios: Array<{ id: string }> };
    expect(structured.scenarios).toHaveLength(1);
    expect(structured.scenarios[0].id).toBe("s1");
  });

  it("accepts structured output from AGENT_STRUCTURED_OUTPUT file when payload is plain text", async () => {
    const workspacePath = await createWorkspace("run-adapter-claude-structured-file", "Adapter Claude Structured File");

    const workflow: WorkflowDefinition = {
      name: "Adapter Claude Structured File",
      inputs: {},
      workspace: "./.orchestrator-run/${{ run_id }}",
      agent: {
        adapter: {
          name: "claude-code",
          bin: "sh",
          args: [
            "-c",
            "printf 'Scenarios written.'; printf '{\"scenarios\":[{\"id\":\"s1\",\"title\":\"T\",\"description\":\"D\",\"why_isr\":\"W\"}]}' > \"$AGENT_STRUCTURED_OUTPUT\"",
          ],
        },
      },
      steps: [
        {
          id: "extract",
          prompt: "Extract scenarios",
          output: "extract.md",
          output_schema: {
            type: "object",
            properties: {
              scenarios: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                    description: { type: "string" },
                    why_isr: { type: "string" },
                  },
                  required: ["id", "title", "description", "why_isr"],
                },
              },
            },
            required: ["scenarios"],
          },
        },
      ],
    };

    await runWorkflow({
      workflow,
      ctx: createContext("run-adapter-claude-structured-file", workspacePath, {
        agentAdapter: workflow.agent?.adapter,
      }),
      reporter: new SilentReporter(),
    });

    const output = await readFile(join(workspacePath, "extract.md"), "utf-8");
    expect(output).toContain("Scenarios written.");
    const structured = JSON.parse(
      await readFile(join(workspacePath, "extract.json"), "utf-8")
    ) as { scenarios: Array<{ id: string }> };
    expect(structured.scenarios[0].id).toBe("s1");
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

class CaptureReporter extends SilentReporter {
  failures: Array<{ stepId: string; error: string }> = [];

  override stepFailed(stepId: string, error: string): void {
    this.failures.push({ stepId, error });
  }
}

async function createWorkspace(runId: string, workflowName: string): Promise<string> {
  const workspacePath = await mkdtemp(join(tmpdir(), "orchestrator-runner-test-"));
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

async function writeStepMetadata(
  workspacePath: string,
  stepId: string,
  result: StepResult
): Promise<void> {
  await writeFile(
    join(workspacePath, "_meta", "steps", `${stepId}.json`),
    JSON.stringify(result, null, 2)
  );
}

async function writeProgress(
  workspacePath: string,
  stepId: string,
  progress: Record<string, unknown>
): Promise<void> {
  await writeFile(
    join(workspacePath, "_meta", "progress", `${stepId}.json`),
    JSON.stringify(progress, null, 2)
  );
}

async function readStepMetadata(
  workspacePath: string,
  stepId: string
): Promise<StepResult> {
  return JSON.parse(
    await readFile(join(workspacePath, "_meta", "steps", `${stepId}.json`), "utf-8")
  ) as StepResult;
}
