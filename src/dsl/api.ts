import { writeFile } from "node:fs/promises";
import { stringify as stringifyYaml } from "yaml";
import { parseWorkflowString } from "../parser/parse.js";
import type {
  WorkflowDefinition,
  StepDefinition,
  RetryConfig,
  StepBase,
  RunStep,
  AgentStep,
  LeafStep,
  ParallelGroupStep,
  ForEachStep,
  BranchStep,
  LoopStep,
} from "../types.js";
import {
  isLeafStep,
  isForEachStep,
  isParallelGroupStep,
  isBranchStep,
  isLoopStep,
} from "../types.js";

const DEFAULT_WORKSPACE = "./.orchestrator-run/${{ run_id }}";

export type PrimitiveInputType = "string" | "number" | "boolean";

type InputDefaultValue<T extends PrimitiveInputType> = T extends "string"
  ? string
  : T extends "number"
    ? number
    : boolean;

export interface InputSpec<T extends PrimitiveInputType = PrimitiveInputType> {
  type: T;
  required?: boolean;
  default?: InputDefaultValue<T>;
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

export interface StepOutputRef {
  kind: "step-output-ref";
  stepId: string;
  toTemplate(): string;
}

export interface StepStructuredOutputRef {
  kind: "step-structured-output-ref";
  stepId: string;
  toTemplate(): string;
}

export interface TemplateBuilder {
  toString(): string;
}

export interface ConditionBuilder {
  toString(): string;
}

type StepTemplateRef = StepOutputRef | StepStructuredOutputRef;
type InputReference = string | StepTemplateRef;

export interface CommonStepOptions {
  input?: InputReference | InputReference[];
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
  run: string | TemplateBuilder | (() => string);
}

export type StepBuilderResult = StepDefinition;
export type LeafStepBuilderResult = LeafStep;

export interface ForEachSourceRef {
  source: string | StepTemplateRef;
  items: string;
  as?: string;
}

export interface ForEachItemContext {
  item(path: string): string;
  alias(path: string): string;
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
  source(value: string | StepTemplateRef): this;
  condition(expr: string | ConditionBuilder): this;
  then(steps: (s: StepFactory) => StepBuilderResult[]): this;
  else(steps: (s: StepFactory) => StepBuilderResult[]): this;
  done(): StepBuilderResult;
}

export interface LoopBuilder {
  source(value: string | StepTemplateRef): this;
  condition(expr: string | ConditionBuilder): this;
  maxIterations(value: number): this;
  body(steps: (s: StepFactory) => StepBuilderResult[]): this;
  done(): StepBuilderResult;
}

export interface StepFactory {
  run(id: string, options: RunStepOptions): LeafStepBuilderResult;
  agent(id: string, options: AgentStepOptions): LeafStepBuilderResult;
  parallel(id: string, steps: LeafStepBuilderResult[]): StepBuilderResult;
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
  mcpConfig(path: string): this;
  steps(fn: (s: StepFactory) => StepBuilderResult[]): this;
  validate(): { ok: true } | { ok: false; errors: string[] };
  toDefinition(): WorkflowDefinition;
  toYaml(): string;
  emitYaml(path: string): Promise<void>;
}

class StringExpressionBuilder implements TemplateBuilder, ConditionBuilder {
  constructor(private readonly value: string) {}

  toString(): string {
    return this.value;
  }
}

class StepOutputReference implements StepOutputRef {
  readonly kind = "step-output-ref";

  constructor(readonly stepId: string) {}

  toTemplate(): string {
    return `\${{ steps.${this.stepId}.output }}`;
  }

  toString(): string {
    return this.toTemplate();
  }
}

class StepStructuredOutputReference implements StepStructuredOutputRef {
  readonly kind = "step-structured-output-ref";

  constructor(readonly stepId: string) {}

  toTemplate(): string {
    return `\${{ steps.${this.stepId}.structured_output }}`;
  }

  toString(): string {
    return this.toTemplate();
  }
}

class ForEachItemContextImpl implements ForEachItemContext {
  constructor(private readonly aliasName?: string) {}

  item(path: string): string {
    return toTemplatePath("item", path);
  }

  alias(path: string): string {
    return toTemplatePath(this.aliasName ?? "item", path);
  }
}

class WorkflowBuilderImpl implements WorkflowBuilder {
  private descriptionValue: string | undefined;
  private inputsValue: WorkflowInputs = {};
  private workspaceValue = DEFAULT_WORKSPACE;
  private agentValue: WorkflowDefinition["agent"];
  private defaultsValue: DefaultsConfig | undefined;
  private budgetValue: BudgetConfig | undefined;
  private observabilityValue: ObservabilityConfig | undefined;
  private mcpConfigValue: string | undefined;
  private stepsValue: StepDefinition[] = [];

  constructor(private readonly name: string) {}

  description(text: string): this {
    this.descriptionValue = text;
    return this;
  }

  inputs<T extends WorkflowInputs>(inputs: T): this {
    this.inputsValue = inputs;
    return this;
  }

  workspace(path: string): this {
    this.workspaceValue = path;
    return this;
  }

  agent(config: AgentConfig): this {
    if ("command" in config) {
      this.agentValue = { command: config.command };
      return this;
    }

    this.agentValue = {
      adapter: {
        name: config.adapter.name,
        bin: config.adapter.bin,
        args: config.adapter.args,
      },
    };
    return this;
  }

  defaults(config: DefaultsConfig): this {
    this.defaultsValue = config;
    return this;
  }

  budget(config: BudgetConfig): this {
    this.budgetValue = config;
    return this;
  }

  observability(config: ObservabilityConfig): this {
    this.observabilityValue = config;
    return this;
  }

  mcpConfig(path: string): this {
    this.mcpConfigValue = path;
    return this;
  }

  steps(fn: (s: StepFactory) => StepBuilderResult[]): this {
    this.stepsValue = fn(createStepFactory());
    return this;
  }

  validate(): { ok: true } | { ok: false; errors: string[] } {
    const definition = this.toDefinition();
    const parseResult = parseWorkflowString(this.toYaml());
    const dslErrors = validateDslRules(definition);
    const errors = [...parseResult.errors, ...dslErrors];

    if (errors.length === 0) {
      return { ok: true };
    }

    return {
      ok: false,
      errors,
    };
  }

  toDefinition(): WorkflowDefinition {
    const definition: WorkflowDefinition = {
      name: this.name,
      inputs: this.inputsValue,
      workspace: this.workspaceValue,
      steps: this.stepsValue,
    };

    if (this.descriptionValue !== undefined) {
      definition.description = this.descriptionValue;
    }

    if (this.agentValue !== undefined) {
      definition.agent = this.agentValue;
    }

    if (this.defaultsValue !== undefined) {
      definition.defaults = this.defaultsValue;
    }

    if (this.budgetValue !== undefined) {
      definition.budget = this.budgetValue;
    }

    if (this.observabilityValue !== undefined) {
      definition.observability = this.observabilityValue;
    }

    if (this.mcpConfigValue !== undefined) {
      definition.mcp_config = this.mcpConfigValue;
    }

    return structuredClone(definition);
  }

  toYaml(): string {
    return stringifyYaml(denormalizeForEachKey(this.toDefinition()));
  }

  async emitYaml(path: string): Promise<void> {
    await writeFile(path, this.toYaml(), "utf-8");
  }
}

class ForEachBuilderImpl implements ForEachBuilder {
  private sourceValue: ForEachSourceRef | undefined;
  private parallelValue: boolean | number = true;

  constructor(private readonly id: string) {}

  source(config: ForEachSourceRef): this {
    this.sourceValue = config;
    return this;
  }

  parallel(mode: boolean | number): this {
    this.parallelValue = mode;
    return this;
  }

  run(options: ForEachRunOptions): StepBuilderResult {
    const source = this.requireSource();
    const forEachContext = new ForEachItemContextImpl(source.as);
    const run = typeof options.run === "function"
      ? options.run(forEachContext)
      : resolveExpression(options.run);

    const step: ForEachStep = {
      ...createForEachBaseFields(this.id, options, source, this.parallelValue),
      run,
    };

    return pruneUndefined(step);
  }

  agent(options: ForEachAgentOptions): StepBuilderResult {
    const source = this.requireSource();
    const forEachContext = new ForEachItemContextImpl(source.as);
    const prompt = typeof options.prompt === "function"
      ? options.prompt(forEachContext)
      : resolveExpression(options.prompt);

    const step: ForEachStep = {
      ...createForEachBaseFields(this.id, options, source, this.parallelValue),
      prompt,
      model: options.model,
      max_turns: options.max_turns,
      max_budget_usd: options.max_budget_usd,
      allowed_tools: options.allowed_tools,
      system_prompt: options.system_prompt,
    };

    return pruneUndefined(step);
  }

  private requireSource(): ForEachSourceRef {
    if (!this.sourceValue) {
      throw new Error(`forEach("${this.id}") is missing source(...).`);
    }

    return this.sourceValue;
  }
}

class BranchBuilderImpl implements BranchBuilder {
  private sourceValue: string | undefined;
  private conditionValue: string | undefined;
  private thenSteps: StepDefinition[] | undefined;
  private elseSteps: StepDefinition[] | undefined;

  constructor(private readonly id: string) {}

  source(value: string | StepTemplateRef): this {
    this.sourceValue = normalizeInputReference(value);
    return this;
  }

  condition(expr: string | ConditionBuilder): this {
    this.conditionValue = resolveCondition(expr);
    return this;
  }

  then(steps: (s: StepFactory) => StepBuilderResult[]): this {
    this.thenSteps = steps(createStepFactory());
    return this;
  }

  else(steps: (s: StepFactory) => StepBuilderResult[]): this {
    this.elseSteps = steps(createStepFactory());
    return this;
  }

  done(): StepBuilderResult {
    if (!this.sourceValue) {
      throw new Error(`branch("${this.id}") is missing source(...).`);
    }

    if (!this.conditionValue) {
      throw new Error(`branch("${this.id}") is missing condition(...).`);
    }

    if (!this.thenSteps && !this.elseSteps) {
      throw new Error(`branch("${this.id}") requires then(...) or else(...).`);
    }

    const step: BranchStep = {
      id: this.id,
      branch: pruneUndefined({
        source: this.sourceValue,
        condition: this.conditionValue,
        then: this.thenSteps,
        else: this.elseSteps,
      }),
    };

    return step;
  }
}

class LoopBuilderImpl implements LoopBuilder {
  private sourceValue: string | undefined;
  private conditionValue: string | undefined;
  private maxIterationsValue: number | undefined;
  private bodySteps: StepDefinition[] | undefined;

  constructor(private readonly id: string) {}

  source(value: string | StepTemplateRef): this {
    this.sourceValue = normalizeInputReference(value);
    return this;
  }

  condition(expr: string | ConditionBuilder): this {
    this.conditionValue = resolveCondition(expr);
    return this;
  }

  maxIterations(value: number): this {
    this.maxIterationsValue = value;
    return this;
  }

  body(steps: (s: StepFactory) => StepBuilderResult[]): this {
    this.bodySteps = steps(createStepFactory());
    return this;
  }

  done(): StepBuilderResult {
    if (!this.conditionValue) {
      throw new Error(`loop("${this.id}") is missing condition(...).`);
    }

    if (this.maxIterationsValue === undefined) {
      throw new Error(`loop("${this.id}") is missing maxIterations(...).`);
    }

    if (this.maxIterationsValue < 1) {
      throw new Error(`loop("${this.id}") maxIterations must be >= 1.`);
    }

    if (!this.bodySteps || this.bodySteps.length === 0) {
      throw new Error(`loop("${this.id}") requires body(...).`);
    }

    const step: LoopStep = {
      id: this.id,
      loop: pruneUndefined({
        source: this.sourceValue,
        condition: this.conditionValue,
        max_iterations: this.maxIterationsValue,
        body: this.bodySteps,
      }),
    };

    return step;
  }
}

function createStepFactory(): StepFactory {
  return {
    run(id: string, options: RunStepOptions): LeafStepBuilderResult {
      const step: RunStep = {
        ...createCommonStepFields(id, options),
        run: resolveExpression(options.run),
      };

      return pruneUndefined(step);
    },
    agent(id: string, options: AgentStepOptions): LeafStepBuilderResult {
      const step: AgentStep = {
        ...createCommonStepFields(id, options),
        prompt: resolveExpression(options.prompt),
        model: options.model,
        max_turns: options.max_turns,
        max_budget_usd: options.max_budget_usd,
        allowed_tools: options.allowed_tools,
        system_prompt: options.system_prompt,
      };

      return pruneUndefined(step);
    },
    parallel(id: string, steps: LeafStepBuilderResult[]): StepBuilderResult {
      if (steps.length === 0) {
        throw new Error(`parallel("${id}") requires at least one leaf step.`);
      }

      const invalid = steps.find((step) => !isLeafStep(step));
      if (invalid) {
        throw new Error(`parallel("${id}") only accepts leaf run/agent steps.`);
      }

      const step: ParallelGroupStep = {
        id,
        parallel: structuredClone(steps),
      };

      return step;
    },
    forEach(id: string): ForEachBuilder {
      return new ForEachBuilderImpl(id);
    },
    branch(id: string): BranchBuilder {
      return new BranchBuilderImpl(id);
    },
    loop(id: string): LoopBuilder {
      return new LoopBuilderImpl(id);
    },
  };
}

function createCommonStepFields(
  id: string,
  options: CommonStepOptions
): StepBase {
  return pruneUndefined({
    id,
    input: normalizeInputReferences(options.input),
    output: options.output,
    output_schema: options.output_schema,
    env: options.env,
    timeout: options.timeout,
    approve: options.approve,
    retry: options.retry,
    on_failure: options.on_failure,
  });
}

function createForEachBaseFields(
  id: string,
  options: CommonStepOptions,
  source: ForEachSourceRef,
  parallelMode: boolean | number
): Omit<ForEachStep, "run" | "prompt"> {
  return pruneUndefined({
    ...createCommonStepFields(id, options),
    for_each: pruneUndefined({
      source: normalizeInputReference(source.source),
      items: source.items,
      as: source.as,
    }),
    parallel: parallelMode,
  });
}

function normalizeInputReferences(
  input: InputReference | InputReference[] | undefined
): string | string[] | undefined {
  if (input === undefined) {
    return undefined;
  }

  if (Array.isArray(input)) {
    return input.map((entry) => normalizeInputReference(entry));
  }

  return normalizeInputReference(input);
}

function normalizeInputReference(input: InputReference): string {
  if (isStepReference(input)) {
    return input.toTemplate();
  }
  return input;
}

function resolveExpression(value: string | TemplateBuilder | (() => string)): string {
  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "function") {
    return value();
  }

  return value.toString();
}

function resolveCondition(value: string | ConditionBuilder): string {
  if (typeof value === "string") {
    return value;
  }

  return value.toString();
}

function denormalizeForEachKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => denormalizeForEachKey(entry));
  }

  if (value && typeof value === "object") {
    const denormalized: Record<string, unknown> = {};

    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const denormalizedKey = key === "for_each" ? "for-each" : key;
      denormalized[denormalizedKey] = denormalizeForEachKey(entry);
    }

    return denormalized;
  }

  return value;
}

function isStepReference(value: unknown): value is StepTemplateRef {
  return (
    typeof value === "object"
    && value !== null
    && (
      (value as StepTemplateRef).kind === "step-output-ref"
      || (value as StepTemplateRef).kind === "step-structured-output-ref"
    )
    && typeof (value as StepTemplateRef).toTemplate === "function"
  );
}

function pruneUndefined<T extends object>(value: T): T {
  const entries = Object.entries(value).filter((entry) => entry[1] !== undefined);
  return Object.fromEntries(entries) as T;
}

function templateFromParts(
  strings: TemplateStringsArray,
  expressions: ReadonlyArray<string | number | boolean | StepTemplateRef | TemplateBuilder>
): string {
  let output = strings[0] ?? "";
  for (const [index, expression] of expressions.entries()) {
    output += resolveTemplateExpression(expression);
    output += strings[index + 1] ?? "";
  }
  return output;
}

function resolveTemplateExpression(
  value: string | number | boolean | StepTemplateRef | TemplateBuilder
): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (isStepReference(value)) {
    return value.toTemplate();
  }

  return value.toString();
}

function validateDslRules(definition: WorkflowDefinition): string[] {
  const errors: string[] = [];
  validateForEachOutputs(definition.steps, errors);
  validateStepTemplateReferences(definition.steps, errors);
  return errors;
}

function validateForEachOutputs(steps: StepDefinition[], errors: string[]): void {
  for (const step of steps) {
    if (isForEachStep(step)) {
      if (!isForEachOutputCollisionSafe(step)) {
        const alias = step.for_each.as ?? "item";
        errors.push(
          `for_each step "${step.id}" uses non-directory output "${step.output}" without item-scoped interpolation. Use a directory output (ending in "/") or include \${{ item.* }} / \${{ ${alias}.* }} to avoid collisions.`
        );
      }
      continue;
    }

    if (isParallelGroupStep(step)) {
      continue;
    }

    if (isBranchStep(step)) {
      if (step.branch.then) {
        validateForEachOutputs(step.branch.then, errors);
      }
      if (step.branch.else) {
        validateForEachOutputs(step.branch.else, errors);
      }
      continue;
    }

    if (isLoopStep(step)) {
      validateForEachOutputs(step.loop.body, errors);
    }
  }
}

function isForEachOutputCollisionSafe(step: ForEachStep): boolean {
  if (step.output.endsWith("/")) {
    return true;
  }

  const alias = step.for_each.as ?? "item";
  const templateExpr = new RegExp(`\\$\\{\\{\\s*(?:item|${escapeRegExp(alias)})\\b`);
  return templateExpr.test(step.output);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateStepTemplateReferences(
  steps: StepDefinition[],
  errors: string[]
): void {
  const allStepIds = new Set<string>();
  const leafStepIds = new Set<string>();
  collectStepIdSets(steps, allStepIds, leafStepIds);
  validateStepTemplateReferencesInSteps(steps, allStepIds, leafStepIds, errors);
}

function collectStepIdSets(
  steps: StepDefinition[],
  allStepIds: Set<string>,
  leafStepIds: Set<string>
): void {
  for (const step of steps) {
    allStepIds.add(step.id);

    if (isLeafStep(step)) {
      leafStepIds.add(step.id);
      continue;
    }

    if (isParallelGroupStep(step)) {
      collectStepIdSets(step.parallel, allStepIds, leafStepIds);
      continue;
    }

    if (isBranchStep(step)) {
      if (step.branch.then) {
        collectStepIdSets(step.branch.then, allStepIds, leafStepIds);
      }
      if (step.branch.else) {
        collectStepIdSets(step.branch.else, allStepIds, leafStepIds);
      }
      continue;
    }

    if (isLoopStep(step)) {
      collectStepIdSets(step.loop.body, allStepIds, leafStepIds);
    }
  }
}

function validateStepTemplateReferencesInSteps(
  steps: StepDefinition[],
  allStepIds: Set<string>,
  leafStepIds: Set<string>,
  errors: string[]
): void {
  for (const step of steps) {
    if (isLeafStep(step)) {
      validateInputTemplateReferences(step.id, step.input, allStepIds, leafStepIds, errors);
      validateStepTemplateReferencesInString(
        step.output,
        `step "${step.id}" field "output"`,
        allStepIds,
        leafStepIds,
        errors
      );
      validateEnvTemplateReferences(step.id, step.env, allStepIds, leafStepIds, errors);

      if ("run" in step && typeof step.run === "string") {
        validateStepTemplateReferencesInString(
          step.run,
          `step "${step.id}" field "run"`,
          allStepIds,
          leafStepIds,
          errors
        );
      }

      if ("prompt" in step && typeof step.prompt === "string") {
        validateStepTemplateReferencesInString(
          step.prompt,
          `step "${step.id}" field "prompt"`,
          allStepIds,
          leafStepIds,
          errors
        );
      }

      if ("system_prompt" in step && typeof step.system_prompt === "string") {
        validateStepTemplateReferencesInString(
          step.system_prompt,
          `step "${step.id}" field "system_prompt"`,
          allStepIds,
          leafStepIds,
          errors
        );
      }
      continue;
    }

    if (isParallelGroupStep(step)) {
      validateStepTemplateReferencesInSteps(step.parallel, allStepIds, leafStepIds, errors);
      continue;
    }

    if (isForEachStep(step)) {
      validateStepTemplateReferencesInString(
        step.for_each.source,
        `step "${step.id}" field "for_each.source"`,
        allStepIds,
        leafStepIds,
        errors
      );
      validateInputTemplateReferences(step.id, step.input, allStepIds, leafStepIds, errors);
      validateStepTemplateReferencesInString(
        step.output,
        `step "${step.id}" field "output"`,
        allStepIds,
        leafStepIds,
        errors
      );
      validateEnvTemplateReferences(step.id, step.env, allStepIds, leafStepIds, errors);

      if (step.run) {
        validateStepTemplateReferencesInString(
          step.run,
          `step "${step.id}" field "run"`,
          allStepIds,
          leafStepIds,
          errors
        );
      }

      if (step.prompt) {
        validateStepTemplateReferencesInString(
          step.prompt,
          `step "${step.id}" field "prompt"`,
          allStepIds,
          leafStepIds,
          errors
        );
      }

      if (step.system_prompt) {
        validateStepTemplateReferencesInString(
          step.system_prompt,
          `step "${step.id}" field "system_prompt"`,
          allStepIds,
          leafStepIds,
          errors
        );
      }
      continue;
    }

    if (isBranchStep(step)) {
      validateStepTemplateReferencesInString(
        step.branch.source,
        `step "${step.id}" field "branch.source"`,
        allStepIds,
        leafStepIds,
        errors
      );
      validateStepTemplateReferencesInString(
        step.branch.condition,
        `step "${step.id}" field "branch.condition"`,
        allStepIds,
        leafStepIds,
        errors
      );

      if (step.branch.then) {
        validateStepTemplateReferencesInSteps(step.branch.then, allStepIds, leafStepIds, errors);
      }

      if (step.branch.else) {
        validateStepTemplateReferencesInSteps(step.branch.else, allStepIds, leafStepIds, errors);
      }
      continue;
    }

    if (isLoopStep(step)) {
      if (step.loop.source) {
        validateStepTemplateReferencesInString(
          step.loop.source,
          `step "${step.id}" field "loop.source"`,
          allStepIds,
          leafStepIds,
          errors
        );
      }

      validateStepTemplateReferencesInString(
        step.loop.condition,
        `step "${step.id}" field "loop.condition"`,
        allStepIds,
        leafStepIds,
        errors
      );

      validateStepTemplateReferencesInSteps(step.loop.body, allStepIds, leafStepIds, errors);
    }
  }
}

function validateInputTemplateReferences(
  stepId: string,
  input: string | string[] | undefined,
  allStepIds: Set<string>,
  leafStepIds: Set<string>,
  errors: string[]
): void {
  if (!input) {
    return;
  }

  if (Array.isArray(input)) {
    input.forEach((entry, index) => {
      validateStepTemplateReferencesInString(
        entry,
        `step "${stepId}" field "input[${index}]"`,
        allStepIds,
        leafStepIds,
        errors
      );
    });
    return;
  }

  validateStepTemplateReferencesInString(
    input,
    `step "${stepId}" field "input"`,
    allStepIds,
    leafStepIds,
    errors
  );
}

function validateEnvTemplateReferences(
  stepId: string,
  env: Record<string, string> | undefined,
  allStepIds: Set<string>,
  leafStepIds: Set<string>,
  errors: string[]
): void {
  if (!env) {
    return;
  }

  for (const [key, value] of Object.entries(env)) {
    validateStepTemplateReferencesInString(
      value,
      `step "${stepId}" field "env.${key}"`,
      allStepIds,
      leafStepIds,
      errors
    );
  }
}

function validateStepTemplateReferencesInString(
  value: string,
  path: string,
  allStepIds: Set<string>,
  leafStepIds: Set<string>,
  errors: string[]
): void {
  const templateRefRegex = /\$\{\{\s*steps\.([A-Za-z0-9_-]+)\.(output|structured_output)\s*\}\}/g;

  for (const match of value.matchAll(templateRefRegex)) {
    const stepId = match[1];
    const field = match[2];
    const reference = `steps.${stepId}.${field}`;

    if (!allStepIds.has(stepId)) {
      errors.push(`Unknown step template reference "${reference}" at ${path}.`);
      continue;
    }

    if (!leafStepIds.has(stepId)) {
      errors.push(
        `Step template reference "${reference}" at ${path} points to non-leaf step "${stepId}".`
      );
    }
  }
}
function toTemplatePath(root: string, path: string): string {
  const normalized = path.trim().replace(/^\.+/, "");
  if (normalized.length === 0) {
    return `\${{ ${root} }}`;
  }
  return `\${{ ${root}.${normalized} }}`;
}

export function workflow(name: string): WorkflowBuilder {
  return new WorkflowBuilderImpl(name);
}

export function ref(stepId: string): StepOutputRef {
  return new StepOutputReference(stepId);
}

export function refStructured(stepId: string): StepStructuredOutputRef {
  return new StepStructuredOutputReference(stepId);
}

export function loopVar(path: string): TemplateBuilder {
  return new StringExpressionBuilder(toTemplatePath("loop", path));
}

export function tmpl(
  strings: TemplateStringsArray,
  ...expr: Array<string | number | boolean | StepTemplateRef | TemplateBuilder>
): TemplateBuilder {
  return new StringExpressionBuilder(templateFromParts(strings, expr));
}

export function cond(
  strings: TemplateStringsArray,
  ...expr: Array<string | number | boolean | StepTemplateRef | TemplateBuilder>
): ConditionBuilder {
  return new StringExpressionBuilder(templateFromParts(strings, expr));
}
