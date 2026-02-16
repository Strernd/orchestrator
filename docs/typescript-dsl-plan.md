# TypeScript DSL Plan (Full YAML Surface)

Status: Implemented  
Date: 2026-02-14

## Goals

- Make workflow authoring type-safe and easier than hand-written YAML.
- Preserve full compatibility with the existing YAML schema and runtime behavior.
- Support both outputs:
  - In-memory `WorkflowDefinition` (`toDefinition()`)
  - YAML (`toYaml()` / `emitYaml(path)`)

## Non-Goals (First Iteration)

- Replacing the YAML parser/runner as the source of truth.
- Static verification of arbitrary template strings like `"${{ ... }}"` beyond helper APIs.

## YAML Coverage Checklist

This DSL must represent every currently supported field in `src/types.ts` + `src/parser/schema.ts`.

### Top-level

- `name`
- `description`
- `inputs.<name>.type|required|default|description`
- `workspace`
- `agent.command`
- `agent.adapter.name|bin|args`
- `defaults.model|max_turns|max_budget_usd|allowed_tools`
- `budget.max_total_usd|warn_at_usd`
- `observability.persist_agent_steps|path`
- `mcp_config`
- `steps`

### Step kinds

- Leaf run step (`run`)
- Leaf agent step (`prompt`)
- Parallel group (`parallel`)
- For-each (`for_each.source|items|as`, `parallel`)
- Branch (`branch.source|condition|then|else`)
- Loop (`loop.source|condition|max_iterations|body`)

### Common controls

- `id`, `input`, `output`, `output_schema`, `env`, `timeout`
- `approve`
- `retry.max_attempts|backoff`
- `on_failure`

### Agent controls

- `model`, `max_turns`, `max_budget_usd`, `allowed_tools`, `system_prompt`

## Design Principles

- Keep the internal runtime schema canonical: DSL compiles to existing `WorkflowDefinition`.
- Encode invalid combinations in types when practical:
  - `run` xor `prompt`
  - `branch` requires `then` or `else`
  - `for_each` requires `source` and `items`
- Use runtime validation for constraints that are hard in TS types:
  - duplicate step IDs
  - absolute paths
  - output collisions in non-directory `for_each`
  - unresolved refs in string templates
- Leverage existing parser semantic checks by validating generated definitions before emission.

## Implementation Plan

### Phase 1: DSL core + leaf/top-level parity

1. Create `src/dsl/` module with workflow builder and leaf step builders.
2. Add top-level APIs for all current top-level fields.
3. Support `run` and `agent` leaf builders with all shared and agent-only controls.
4. Add `toDefinition()`, `toYaml()`, `emitYaml(path)`.
5. Add `validate()` that reuses current schema + semantic validation logic.

### Phase 2: composition parity

1. Add `parallel(...)` builder.
2. Add `forEach(...)` builder including typed item/alias context.
3. Add directory output conventions support (`.../`) and non-directory output uniqueness checks.

### Phase 3: conditional/loop parity

1. Add `branch(...)` builder and typed branch body authoring.
2. Add `loop(...)` builder with `condition`, `maxIterations`, `body`.
3. Include interpolation helpers for `loop` and structured source refs.

### Phase 4: compiler + docs

1. Add CLI compile command:
   - `orchestrator compile <workflow.ts> --out <file.yaml>`
2. Document authoring flow and migration examples from existing YAML workflows.

### Phase 5: tests and hardening

1. Golden fixture parity tests (`workflows/*.yaml` equivalent DSL outputs).
2. Roundtrip tests (`dsl -> yaml -> parseWorkflowString`).
3. Runtime integration tests (`dsl.toDefinition()` run with existing runner).
4. Type tests for misuse:
   - invalid step refs
   - missing required fields
   - invalid step mode combinations

## Draft API Signatures

```ts
// src/dsl/api.ts (draft signatures only)

import type { WorkflowDefinition, StepDefinition, RetryConfig } from "../types.js";

export type PrimitiveInputType = "string" | "number" | "boolean";

export interface InputSpec<T extends PrimitiveInputType = PrimitiveInputType> {
  type: T;
  required?: boolean;
  default?: T extends "string"
    ? string
    : T extends "number"
      ? number
      : boolean;
  description?: string;
}

export interface WorkflowInputs {
  [name: string]: InputSpec;
}

export interface AgentCommandConfig {
  command: string;
  adapter?: never;
}

export interface AgentAdapterConfig {
  adapter: {
    name: "claude-code" | "codex";
    bin?: string;
    args?: string[];
  };
  command?: never;
}

export type AgentConfig = AgentCommandConfig | AgentAdapterConfig;

export interface DefaultsConfig {
  model?: string;
  max_turns?: number;
  max_budget_usd?: number;
  allowed_tools?: string[];
}

export interface BudgetConfig {
  max_total_usd?: number;
  warn_at_usd?: number;
}

export interface ObservabilityConfig {
  persist_agent_steps?: boolean;
  path?: string;
}

export interface CommonStepOptions {
  input?: string | string[] | StepOutputRef | StepOutputRef[];
  output: string;
  output_schema?: Record<string, unknown>;
  env?: Record<string, string>;
  timeout?: number;
  approve?: boolean;
  retry?: RetryConfig;
  on_failure?: "stop" | "continue";
}

export interface AgentStepOptions extends CommonStepOptions {
  prompt: string | TemplateBuilder;
  model?: string;
  max_turns?: number;
  max_budget_usd?: number;
  allowed_tools?: string[];
  system_prompt?: string;
}

export interface RunStepOptions extends CommonStepOptions {
  run: string | TemplateBuilder;
}

export interface ForEachSourceRef {
  source: string | StepOutputRef;
  items: string;
  as?: string;
}

export interface ForEachRunOptions extends Omit<RunStepOptions, "run"> {
  run: string | ((ctx: ForEachItemContext) => string);
}

export interface ForEachAgentOptions extends Omit<AgentStepOptions, "prompt"> {
  prompt: string | ((ctx: ForEachItemContext) => string);
}

export interface ForEachBuilder {
  source(config: ForEachSourceRef): this;
  parallel(mode: boolean | number): this;
  run(options: ForEachRunOptions): StepBuilderResult;
  agent(options: ForEachAgentOptions): StepBuilderResult;
}

export interface BranchBuilder {
  source(value: string | StepOutputRef): this;
  condition(expr: string | ConditionBuilder): this;
  then(steps: (s: StepFactory) => StepBuilderResult[]): this;
  else(steps: (s: StepFactory) => StepBuilderResult[]): this;
  done(): StepBuilderResult;
}

export interface LoopBuilder {
  source(value: string | StepOutputRef): this;
  condition(expr: string | ConditionBuilder): this;
  maxIterations(value: number): this;
  body(steps: (s: StepFactory) => StepBuilderResult[]): this;
  done(): StepBuilderResult;
}

export interface StepFactory {
  run(id: string, options: RunStepOptions): StepBuilderResult;
  agent(id: string, options: AgentStepOptions): StepBuilderResult;
  parallel(id: string, steps: StepBuilderResult[]): StepBuilderResult;
  forEach(id: string): ForEachBuilder;
  branch(id: string): BranchBuilder;
  loop(id: string): LoopBuilder;
}

export interface WorkflowBuilder {
  description(text: string): this;
  inputs<T extends WorkflowInputs>(inputs: T): this;
  workspace(path: string): this;
  agent(config: AgentConfig): this;
  defaults(config: DefaultsConfig): this;
  budget(config: BudgetConfig): this;
  observability(config: ObservabilityConfig): this;
  mcpConfig(path: string): this; // emits mcp_config
  steps(fn: (s: StepFactory) => StepBuilderResult[]): this;
  validate(): { ok: true } | { ok: false; errors: string[] };
  toDefinition(): WorkflowDefinition;
  toYaml(): string;
  emitYaml(path: string): Promise<void>;
}

// Step and ref helper types
export type StepBuilderResult = StepDefinition;

export interface StepOutputRef {
  kind: "step-output-ref";
  stepId: string;
  toTemplate(): string; // `${{ steps.<id>.output }}`
}

export interface TemplateBuilder {
  toString(): string;
}

export interface ConditionBuilder {
  toString(): string;
}

export interface ForEachItemContext {
  // typed helper for `${{ item.* }}` and alias usage
  item(path: string): string;
  alias(path: string): string;
}

// Public factory functions
export declare function workflow(name: string): WorkflowBuilder;
export declare function ref(stepId: string): StepOutputRef;
export declare function tmpl(strings: TemplateStringsArray, ...expr: Array<string | number | boolean>): TemplateBuilder;
export declare function cond(strings: TemplateStringsArray, ...expr: Array<string | number | boolean>): ConditionBuilder;
```

## Validation Strategy

- `validate()` should execute:
  1. structural schema validation (existing zod schema),
  2. semantic validation rules from parser,
  3. DSL-specific checks (duplicate refs, unresolved `ref(...)`, etc.).

## Open Decisions

1. Whether `steps(...)` should be single-pass immutable or allow incremental `.addStep(...)`.
2. Whether `toYaml()` should preserve comments (likely no in first iteration).
3. Whether interpolation helpers should support typed paths into declared schemas immediately or in a second pass.
