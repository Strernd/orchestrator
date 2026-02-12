import { describe, it, expect } from "vitest";
import { parseWorkflowString } from "../src/parser/parse.js";
import { interpolate } from "../src/parser/interpolate.js";

describe("parseWorkflowString", () => {
  it("parses a minimal workflow", () => {
    const yaml = `
name: Test Workflow
steps:
  - id: step-one
    run: "echo hi > $ORCHESTRATOR_OUTPUT"
    output: result.txt
`;
    const { workflow, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    expect(workflow.name).toBe("Test Workflow");
    expect(workflow.steps).toHaveLength(1);
    expect(workflow.steps[0].id).toBe("step-one");
  });

  it("parses a workflow with inputs", () => {
    const yaml = `
name: With Inputs
inputs:
  customer_id:
    type: string
    required: true
  verbose:
    type: boolean
    default: false
steps:
  - id: analyze
    run: "echo done > $ORCHESTRATOR_OUTPUT"
    output: analysis.txt
`;
    const { workflow, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    expect(workflow.inputs.customer_id.required).toBe(true);
    expect(workflow.inputs.verbose.default).toBe(false);
  });

  it("parses parallel steps", () => {
    const yaml = `
name: Parallel Test
agent:
  command: mock-agent --prompt-file {prompt_file} --output {output}
steps:
  - id: research
    parallel:
      - id: step-a
        prompt: "Do A"
        output: a.md
      - id: step-b
        prompt: "Do B"
        output: b.md
`;
    const { workflow, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    expect(workflow.steps).toHaveLength(1);
    const step = workflow.steps[0] as any;
    expect(step.parallel).toHaveLength(2);
  });

  it("parses for-each steps", () => {
    const yaml = `
name: ForEach Test
agent:
  command: mock-agent --prompt-file {prompt_file} --output {output}
steps:
  - id: fan-out
    for-each:
      source: problems.md
      items: problems
      as: problem
    parallel: true
    prompt: "Investigate"
    output: results/
`;
    const { workflow, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    const step = workflow.steps[0] as any;
    expect(step.for_each.source).toBe("problems.md");
    expect(step.for_each.items).toBe("problems");
  });

  it("parses loop steps", () => {
    const yaml = `
name: Loop Test
steps:
  - id: iterate
    loop:
      condition: "loop.iteration <= 3"
      max_iterations: 5
      body:
        - id: ping
          run: "echo ok > $ORCHESTRATOR_OUTPUT"
          output: ping.txt
`;
    const { workflow, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    const step = workflow.steps[0] as any;
    expect(step.loop.max_iterations).toBe(5);
    expect(step.loop.body).toHaveLength(1);
  });

  it("detects duplicate step IDs", () => {
    const yaml = `
name: Dupes
steps:
  - id: step-a
    run: "echo first > $ORCHESTRATOR_OUTPUT"
    output: a.txt
  - id: step-a
    run: "echo second > $ORCHESTRATOR_OUTPUT"
    output: b.txt
`;
    const { errors } = parseWorkflowString(yaml);
    expect(errors.some((e) => e.includes("Duplicate step ID"))).toBe(true);
  });

  it("rejects invalid YAML", () => {
    const { errors } = parseWorkflowString("{{invalid yaml");
    expect(errors.length).toBeGreaterThan(0);
  });

  it("validates the example deep-diagnosis workflow", async () => {
    const { readFileSync } = await import("node:fs");
    const content = readFileSync("workflows/deep-diagnosis.yaml", "utf-8");
    const { workflow, errors } = parseWorkflowString(content);
    expect(errors).toEqual([]);
    expect(workflow.name).toBe("Deep Customer Diagnosis");
    expect(workflow.steps.length).toBe(9);
  });

  it("requires agent.command or agent.adapter when prompt steps are present", () => {
    const yaml = `
name: Missing Agent Command
steps:
  - id: summarize
    prompt: "Summarize"
    output: out.md
`;
    const { errors } = parseWorkflowString(yaml);
    expect(
      errors.some(
        (e) => e.includes("agent.command") || e.includes("agent.adapter")
      )
    ).toBe(true);
  });

  it("accepts agent.adapter for prompt steps", () => {
    const yaml = `
name: Agent Adapter Workflow
agent:
  adapter:
    name: claude-code
steps:
  - id: summarize
    prompt: "Summarize"
    output: out.md
`;
    const { errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
  });

  it("rejects agent config when both command and adapter are set", () => {
    const yaml = `
name: Invalid Agent Config
agent:
  command: "my-agent run --prompt-file {prompt_file} --output {output}"
  adapter:
    name: claude-code
steps:
  - id: summarize
    prompt: "Summarize"
    output: out.md
`;
    const { errors } = parseWorkflowString(yaml);
    expect(errors.some((e) => e.includes("cannot define both"))).toBe(true);
  });

  it("rejects unknown adapter names", () => {
    const yaml = `
name: Unknown Adapter
agent:
  adapter:
    name: unknown
steps:
  - id: summarize
    prompt: "Summarize"
    output: out.md
`;
    const { errors } = parseWorkflowString(yaml);
    expect(errors.some((e) => e.includes("Invalid option"))).toBe(true);
  });

  it("rejects absolute observability paths", () => {
    const yaml = `
name: Absolute Observability
observability:
  persist_agent_steps: false
  path: /tmp/o11y
steps:
  - id: step-a
    run: "echo hi > $ORCHESTRATOR_OUTPUT"
    output: out.txt
`;
    const { errors } = parseWorkflowString(yaml);
    expect(
      errors.some((e) => e.includes("observability.path must be workspace-relative"))
    ).toBe(true);
  });

  it("rejects unsupported observability profile opt-in", () => {
    const yaml = `
name: Observability Unsupported
observability:
  persist_agent_steps: true
steps:
  - id: step-a
    run: "echo hi > $ORCHESTRATOR_OUTPUT"
    output: out.txt
`;
    const { errors } = parseWorkflowString(yaml);
    expect(
      errors.some((e) => e.includes("observability.persist_agent_steps is not supported"))
    ).toBe(true);
  });

  it("rejects input defaults with mismatched types", () => {
    const yaml = `
name: Bad Defaults
inputs:
  retries:
    type: number
    default: "3"
steps:
  - id: step-a
    run: "echo hi > $ORCHESTRATOR_OUTPUT"
    output: out.txt
`;
    const { errors } = parseWorkflowString(yaml);
    expect(
      errors.some((e) => e.includes("default value with mismatched type"))
    ).toBe(true);
  });

  it("rejects absolute leaf input and output paths", () => {
    const yaml = `
name: Absolute Leaf Paths
steps:
  - id: step-a
    run: "echo hi > $ORCHESTRATOR_OUTPUT"
    input: /tmp/input.txt
    output: /tmp/out.txt
`;
    const { errors } = parseWorkflowString(yaml);
    expect(
      errors.some((e) => e.includes('Step "step-a" field "input" must be workspace-relative'))
    ).toBe(true);
    expect(
      errors.some((e) => e.includes('Step "step-a" field "output" must be workspace-relative'))
    ).toBe(true);
  });

  it("rejects absolute for_each source, input, and output paths", () => {
    const yaml = `
name: Absolute ForEach Paths
steps:
  - id: fanout
    for-each:
      source: /tmp/problems.json
      items: problems
      as: problem
    parallel: true
    run: "echo hi > $ORCHESTRATOR_OUTPUT"
    input:
      - /tmp/context.md
    output: /tmp/results-\${{ item.id }}.md
`;
    const { errors } = parseWorkflowString(yaml);
    expect(
      errors.some((e) => e.includes('Step "fanout" field "for_each.source" must be workspace-relative'))
    ).toBe(true);
    expect(
      errors.some((e) => e.includes('Step "fanout" field "input[0]" must be workspace-relative'))
    ).toBe(true);
    expect(
      errors.some((e) => e.includes('Step "fanout" field "output" must be workspace-relative'))
    ).toBe(true);
  });

  it("rejects absolute branch and loop source paths", () => {
    const yaml = `
name: Absolute Branch Loop Sources
steps:
  - id: decide
    branch:
      source: /tmp/decision.json
      condition: "true"
      then:
        - id: yes
          run: "echo yes > $ORCHESTRATOR_OUTPUT"
          output: yes.txt
  - id: iterate
    loop:
      source: /tmp/state.json
      condition: "loop.iteration < 2"
      max_iterations: 3
      body:
        - id: ping
          run: "echo ping > $ORCHESTRATOR_OUTPUT"
          output: ping.txt
`;
    const { errors } = parseWorkflowString(yaml);
    expect(
      errors.some((e) => e.includes('Step "decide" field "branch.source" must be workspace-relative'))
    ).toBe(true);
    expect(
      errors.some((e) => e.includes('Step "iterate" field "loop.source" must be workspace-relative'))
    ).toBe(true);
  });

  it("accepts nested output_schema definitions with constraints", () => {
    const yaml = `
name: Nested Output Schema
steps:
  - id: summarize
    run: |
      cat <<'JSON' > $ORCHESTRATOR_OUTPUT
      {"summary":"ok","metrics":[{"name":"latency","value":1.2}]}
      JSON
    output: summary.txt
    output_schema:
      type: object
      required: [summary, metrics]
      properties:
        summary:
          type: string
          minLength: 2
        metrics:
          type: array
          minItems: 1
          items:
            type: object
            required: [name, value]
            properties:
              name:
                type: string
              value:
                type: number
                minimum: 0
            additionalProperties: false
      additionalProperties: false
`;

    const { workflow, errors } = parseWorkflowString(yaml);
    expect(errors).toEqual([]);
    const step = workflow.steps[0] as any;
    expect(step.output_schema.properties.metrics.items.type).toBe("object");
  });

  it("rejects non-object output_schema definitions", () => {
    const yaml = `
name: Bad Output Schema
steps:
  - id: bad-schema
    run: "echo hi > $ORCHESTRATOR_OUTPUT"
    output: out.txt
    output_schema: 42
`;
    const { errors } = parseWorkflowString(yaml);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("interpolate", () => {
  it("interpolates input variables", () => {
    const result = interpolate("Hello ${{ inputs.name }}", {
      inputs: { name: "Alice" },
      run_id: "123",
      timestamp: "2025-01-01",
    });
    expect(result).toBe("Hello Alice");
  });

  it("interpolates run_id and timestamp", () => {
    const result = interpolate("Run ${{ run_id }} at ${{ timestamp }}", {
      inputs: {},
      run_id: "abc-123",
      timestamp: "2025-01-01T00:00:00Z",
    });
    expect(result).toBe("Run abc-123 at 2025-01-01T00:00:00Z");
  });

  it("interpolates item variables", () => {
    const result = interpolate("**${{ item.title }}**: ${{ item.description }}", {
      inputs: {},
      item: { title: "Bug", description: "It crashes" },
      run_id: "123",
      timestamp: "2025-01-01",
    });
    expect(result).toBe("**Bug**: It crashes");
  });

  it("interpolates for-each alias variables", () => {
    const result = interpolate("**${{ problem.title }}**", {
      inputs: {},
      item: { title: "Bug" },
      aliases: { problem: { title: "Bug" } },
      run_id: "123",
      timestamp: "2025-01-01",
    });
    expect(result).toBe("**Bug**");
  });

  it("throws on unresolved expressions", () => {
    expect(() =>
      interpolate("${{ unknown.var }}", {
        inputs: {},
        run_id: "123",
        timestamp: "2025-01-01",
      })
    ).toThrow("Unresolved template expression");
  });

  it("handles multiple expressions in one string", () => {
    const result = interpolate(
      "Customer ${{ inputs.id }} at ${{ inputs.url }}",
      {
        inputs: { id: "cus_123", url: "https://example.com" },
        run_id: "123",
        timestamp: "2025-01-01",
      }
    );
    expect(result).toBe("Customer cus_123 at https://example.com");
  });

  it("supports loop interpolation variables", () => {
    const result = interpolate("Iter ${{ loop.iteration }}/${{ loop.max_iterations }}", {
      inputs: {},
      loop: { iteration: 2, max_iterations: 5 },
      run_id: "123",
      timestamp: "2025-01-01",
    });
    expect(result).toBe("Iter 2/5");
  });

  it("rejects steps.<id>.output for non-leaf steps", () => {
    expect(() =>
      interpolate("${{ steps.group.output }}", {
        inputs: {},
        run_id: "123",
        timestamp: "2025-01-01",
        all_step_ids: new Set(["group"]),
        leaf_step_ids: new Set(["leaf"]),
        steps: {
          group: { output: "group.txt" },
        },
      })
    ).toThrow("Unresolved template expression");
  });
});
