import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { parseWorkflowString } from "../src/parser/parse.js";
import { workflow, ref, refStructured, loopVar, tmpl, cond } from "../src/dsl/index.js";

describe("dsl workflow builder", () => {
  it("builds a run workflow definition with top-level fields", () => {
    const definition = workflow("Phase 1 Run")
      .description("run workflow")
      .inputs({
        customer_id: {
          type: "string",
          required: true,
          description: "Customer id",
        },
      })
      .workspace("./runs/${{ run_id }}")
      .defaults({
        model: "gpt-5-mini",
        max_turns: 6,
        max_budget_usd: 3,
        allowed_tools: ["Read", "Write"],
      })
      .budget({
        max_total_usd: 10,
        warn_at_usd: 8,
      })
      .observability({
        persist_agent_steps: false,
        path: "_meta/agent-steps",
      })
      .mcpConfig("./mcp.json")
      .steps((s) => [
        s.run("collect", {
          run: "echo done > $ORCHESTRATOR_OUTPUT",
          input: [ref("seed"), "input.md"],
          output: "collect.txt",
          env: { MODE: "test" },
          timeout: 30,
          approve: true,
          retry: {
            max_attempts: 2,
            backoff: "linear",
          },
          on_failure: "continue",
        }),
      ])
      .toDefinition();

    expect(definition.name).toBe("Phase 1 Run");
    expect(definition.workspace).toBe("./runs/${{ run_id }}");
    expect(definition.inputs.customer_id.required).toBe(true);
    expect(definition.defaults?.allowed_tools).toEqual(["Read", "Write"]);
    expect(definition.budget?.warn_at_usd).toBe(8);
    expect(definition.observability?.persist_agent_steps).toBe(false);
    expect(definition.mcp_config).toBe("./mcp.json");
    expect(definition.steps).toHaveLength(1);
    expect((definition.steps[0] as any).input).toEqual([
      "${{ steps.seed.output }}",
      "input.md",
    ]);
  });

  it("supports inline function run commands for leaf steps", () => {
    const definition = workflow("Function Run")
      .steps((s) => [
        s.run("dynamic", {
          run: () => "echo dynamic > $ORCHESTRATOR_OUTPUT",
          output: "dynamic.txt",
        }),
      ])
      .toDefinition();

    const step = definition.steps[0] as any;
    expect(step.run).toBe("echo dynamic > $ORCHESTRATOR_OUTPUT");
  });

  it("builds an agent leaf with agent-only controls", () => {
    const definition = workflow("Phase 1 Agent")
      .agent({
        adapter: {
          name: "codex",
          bin: "codex",
          args: ["--json"],
        },
      })
      .steps((s) => [
        s.run("collect", {
          run: "echo context > $ORCHESTRATOR_OUTPUT",
          output: "context.txt",
        }),
        s.agent("summarize", {
          prompt: tmpl`Summarize ${ref("collect")}`,
          output: "summary.md",
          model: "gpt-5-mini",
          max_turns: 4,
          max_budget_usd: 1,
          allowed_tools: ["Read"],
          system_prompt: "Write concise summaries.",
        }),
      ])
      .toDefinition();

    const step = definition.steps[1] as any;
    expect(step.prompt).toBe("Summarize ${{ steps.collect.output }}");
    expect(step.model).toBe("gpt-5-mini");
    expect(step.max_turns).toBe(4);
    expect(step.max_budget_usd).toBe(1);
    expect(step.allowed_tools).toEqual(["Read"]);
    expect(step.system_prompt).toBe("Write concise summaries.");
  });

  it("validates generated workflows using the existing parser pipeline", () => {
    const valid = workflow("Valid")
      .agent({ command: "mock-agent --prompt-file {prompt_file} --output {output}" })
      .steps((s) => [
        s.agent("summarize", {
          prompt: "Summarize",
          output: "summary.md",
        }),
      ])
      .validate();

    expect(valid).toEqual({ ok: true });

    const invalid = workflow("Invalid")
      .steps((s) => [
        s.agent("missing-agent-runtime", {
          prompt: "Summarize",
          output: "summary.md",
        }),
      ])
      .validate();

    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.some((e) => e.includes("agent.command"))).toBe(true);
    }
  });

  it("serializes to YAML that parses back into a valid workflow", () => {
    const yaml = workflow("Roundtrip")
      .agent({ command: "mock-agent --prompt-file {prompt_file} --output {output}" })
      .steps((s) => [
        s.run("prepare", {
          run: "echo prep > $ORCHESTRATOR_OUTPUT",
          output: "prepare.txt",
        }),
        s.agent("analyze", {
          prompt: "Analyze",
          input: ref("prepare"),
          output: "analysis.md",
        }),
      ])
      .toYaml();

    expect(yaml).toContain("name: Roundtrip");
    expect(yaml).toContain("steps:");

    const { workflow: parsed, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    expect(parsed.name).toBe("Roundtrip");
    expect(parsed.steps).toHaveLength(2);
  });

  it("writes YAML output to disk via emitYaml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orchestrator-dsl-"));
    const filePath = join(dir, "workflow.yaml");

    const builder = workflow("Emit")
      .steps((s) => [
        s.run("step-one", {
          run: "echo ok > $ORCHESTRATOR_OUTPUT",
          output: "out.txt",
        }),
      ]);

    await builder.emitYaml(filePath);

    const content = await readFile(filePath, "utf-8");
    expect(content).toContain("name: Emit");
    expect(content).toContain("step-one");
  });

  it("exposes interpolation helpers", () => {
    expect(ref("collect").toTemplate()).toBe("${{ steps.collect.output }}");
    expect(tmpl`A ${123}`.toString()).toBe("A 123");
    expect(cond`steps.done == ${true}`.toString()).toBe("steps.done == true");
  });

  it("builds parallel groups with leaf steps", () => {
    const definition = workflow("Parallel")
      .steps((s) => [
        s.parallel("fanout", [
          s.run("left", {
            run: "echo left > $ORCHESTRATOR_OUTPUT",
            output: "left.txt",
          }),
          s.agent("right", {
            prompt: "Write right",
            output: "right.md",
          }),
        ]),
      ])
      .toDefinition();

    const step = definition.steps[0] as any;
    expect(step.id).toBe("fanout");
    expect(step.parallel).toHaveLength(2);
    expect(step.parallel[0].id).toBe("left");
    expect(step.parallel[1].id).toBe("right");
  });

  it("builds for_each run steps with source refs and typed item/alias context", () => {
    const definition = workflow("ForEach Run")
      .steps((s) => [
        s.run("seed", {
          run: "echo '{}' > $ORCHESTRATOR_OUTPUT",
          output: "seed.json",
        }),
        s.forEach("fanout")
          .source({
            source: ref("seed"),
            items: "items",
            as: "problem",
          })
          .parallel(3)
          .run({
            run: (ctx) =>
              `echo ${ctx.alias("id")} ${ctx.item("title")} > $ORCHESTRATOR_OUTPUT`,
            output: "result-${{ problem.id }}.txt",
          }),
      ])
      .toDefinition();

    const step = definition.steps[1] as any;
    expect(step.id).toBe("fanout");
    expect(step.for_each).toEqual({
      source: "${{ steps.seed.output }}",
      items: "items",
      as: "problem",
    });
    expect(step.parallel).toBe(3);
    expect(step.run).toContain("${{ problem.id }}");
    expect(step.run).toContain("${{ item.title }}");
    expect(step.output).toBe("result-${{ problem.id }}.txt");
  });

  it("builds for_each agent steps and preserves directory output convention", () => {
    const yaml = workflow("ForEach Agent")
      .agent({ command: "mock-agent --prompt-file {prompt_file} --output {output}" })
      .steps((s) => [
        s.forEach("summaries")
          .source({
            source: "problems.json",
            items: "items",
          })
          .agent({
            prompt: (ctx) => `Summarize ${ctx.item("title")}`,
            output: "summaries/",
          }),
      ])
      .toYaml();

    expect(yaml).toContain("for-each:");
    expect(yaml).toContain("output: summaries/");
  });

  it("fails DSL validation when for_each non-directory output lacks item/alias interpolation", () => {
    const result = workflow("ForEach Collision")
      .steps((s) => [
        s.forEach("fanout")
          .source({
            source: "problems.json",
            items: "items",
          })
          .run({
            run: "echo item > $ORCHESTRATOR_OUTPUT",
            output: "same.txt",
          }),
      ])
      .validate();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes("for_each step \"fanout\""))).toBe(true);
    }
  });

  it("passes DSL validation for for_each directory outputs", () => {
    const result = workflow("ForEach Directory")
      .steps((s) => [
        s.forEach("fanout")
          .source({
            source: "problems.json",
            items: "items",
          })
          .run({
            run: "echo item > $ORCHESTRATOR_OUTPUT",
            output: "results/",
          }),
      ])
      .validate();

    expect(result).toEqual({ ok: true });
  });

  it("builds branch steps with then/else bodies", () => {
    const definition = workflow("Branch")
      .steps((s) => [
        s.run("collect", {
          run: "echo '{\"should_run\":true}' > $ORCHESTRATOR_OUTPUT",
          output: "decision.json",
        }),
        s.branch("decide")
          .source(refStructured("collect"))
          .condition(cond`steps.collect.output != ""`)
          .then((b) => [
            b.run("then-step", {
              run: "echo yes > $ORCHESTRATOR_OUTPUT",
              output: "then.txt",
            }),
          ])
          .else((b) => [
            b.run("else-step", {
              run: "echo no > $ORCHESTRATOR_OUTPUT",
              output: "else.txt",
            }),
          ])
          .done(),
      ])
      .toDefinition();

    const branch = definition.steps[1] as any;
    expect(branch.branch.source).toBe("${{ steps.collect.structured_output }}");
    expect(branch.branch.condition).toBe("steps.collect.output != \"\"");
    expect(branch.branch.then[0].id).toBe("then-step");
    expect(branch.branch.else[0].id).toBe("else-step");
  });

  it("builds loop steps with source, condition, max_iterations, and body", () => {
    const definition = workflow("Loop")
      .steps((s) => [
        s.loop("iterate")
          .source("state.json")
          .condition(cond`${loopVar("iteration")} < 3`)
          .maxIterations(5)
          .body((l) => [
            l.run("work", {
              run: "echo loop > $ORCHESTRATOR_OUTPUT",
              output: "work-${{ loop.iteration }}.txt",
            }),
          ])
          .done(),
      ])
      .toDefinition();

    const loop = definition.steps[0] as any;
    expect(loop.loop.source).toBe("state.json");
    expect(loop.loop.condition).toBe("${{ loop.iteration }} < 3");
    expect(loop.loop.max_iterations).toBe(5);
    expect(loop.loop.body[0].id).toBe("work");
  });

  it("throws when branch is missing then/else", () => {
    expect(() =>
      workflow("Bad Branch")
        .steps((s) => [
          s.branch("broken")
            .source("input.json")
            .condition("true")
            .done(),
        ])
        .toDefinition()
    ).toThrow("requires then(...) or else(...)");
  });

  it("throws when loop is missing required fields", () => {
    expect(() =>
      workflow("Bad Loop")
        .steps((s) => [
          s.loop("broken")
            .condition("true")
            .done(),
        ])
        .toDefinition()
    ).toThrow("missing maxIterations");
  });

  it("serializes branch and loop structures to parseable YAML", () => {
    const yaml = workflow("Branch Loop YAML")
      .steps((s) => [
        s.branch("decide")
          .source("decision.json")
          .condition("true")
          .then((b) => [
            b.run("then-step", {
              run: "echo yes > $ORCHESTRATOR_OUTPUT",
              output: "then.txt",
            }),
          ])
          .done(),
        s.loop("iterate")
          .condition("loop.iteration < 2")
          .maxIterations(3)
          .body((l) => [
            l.run("work", {
              run: "echo loop > $ORCHESTRATOR_OUTPUT",
              output: "loop-${{ loop.iteration }}.txt",
            }),
          ])
          .done(),
      ])
      .toYaml();

    const { workflow: parsed, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    expect((parsed.steps[0] as any).branch).toBeDefined();
    expect((parsed.steps[1] as any).loop).toBeDefined();
  });
});
