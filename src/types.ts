/**
 * Core type definitions for the orchestrator.
 * These are the runtime types used throughout the system.
 * For schema validation, see parser/schema.ts.
 */

// ── Workflow Definition ───────────────────────────────────────────

export interface WorkflowDefinition {
  name: string;
  description?: string;
  inputs: Record<string, InputDefinition>;
  workspace: string;
  agent?: AgentConfig;
  defaults?: StepDefaults;
  budget?: BudgetConfig;
  observability?: ObservabilityConfig;
  mcp_config?: string;
  steps: StepDefinition[];
}

export type AgentAdapterName = "claude-code" | "codex";

export interface AgentAdapterConfig {
  name: AgentAdapterName;
  bin?: string;
  args?: string[];
}

export interface AgentConfig {
  command?: string;
  adapter?: AgentAdapterConfig;
}

export interface InputDefinition {
  type: "string" | "number" | "boolean";
  required?: boolean;
  default?: string | number | boolean;
  description?: string;
}

export interface StepDefaults {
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

// ── Step Definitions ──────────────────────────────────────────────

export type StepDefinition =
  | LeafStep
  | ParallelGroupStep
  | ForEachStep
  | BranchStep
  | LoopStep;

export interface RetryConfig {
  max_attempts: number;
  backoff?: "exponential" | "linear" | "fixed";
}

export interface StepBase {
  id: string;
  template_id?: string;
  input?: string | string[];
  output: string;
  output_schema?: Record<string, unknown>;
  env?: Record<string, string>;
  timeout?: number;
  approve?: boolean;
  retry?: RetryConfig;
  on_failure?: "stop" | "continue";
}

export interface AgentStep extends StepBase {
  prompt: string;
  run?: never;
  model?: string;
  max_turns?: number;
  max_budget_usd?: number;
  allowed_tools?: string[];
  system_prompt?: string;
}

export interface RunStep extends StepBase {
  run: string;
  prompt?: never;
}

export type LeafStep = AgentStep | RunStep;

export interface ForEachStep {
  id: string;
  for_each: {
    source: string;
    items: string;
    as?: string;
  };
  parallel: boolean | number;
  prompt?: string;
  run?: string;
  input?: string | string[];
  output: string;
  output_schema?: Record<string, unknown>;
  env?: Record<string, string>;
  timeout?: number;
  model?: string;
  max_turns?: number;
  max_budget_usd?: number;
  allowed_tools?: string[];
  system_prompt?: string;
  approve?: boolean;
  retry?: RetryConfig;
  on_failure?: "stop" | "continue";
}

export interface BranchStep {
  id: string;
  branch: {
    source: string;
    condition: string;
    then?: StepDefinition[];
    else?: StepDefinition[];
  };
}

export interface ParallelGroupStep {
  id: string;
  parallel: LeafStep[];
}

export interface LoopStep {
  id: string;
  loop: {
    source?: string;
    condition: string;
    max_iterations: number;
    body: StepDefinition[];
  };
}

// ── Type Guards ───────────────────────────────────────────────────

export function isParallelGroupStep(
  step: StepDefinition
): step is ParallelGroupStep {
  return "parallel" in step && Array.isArray((step as ParallelGroupStep).parallel);
}

export function isForEachStep(step: StepDefinition): step is ForEachStep {
  return "for_each" in step;
}

export function isBranchStep(step: StepDefinition): step is BranchStep {
  return "branch" in step && typeof (step as BranchStep).branch === "object" && "condition" in ((step as BranchStep).branch);
}

export function isLoopStep(step: StepDefinition): step is LoopStep {
  return "loop" in step && typeof (step as LoopStep).loop === "object";
}

export function isLeafStep(step: StepDefinition): step is LeafStep {
  return !isParallelGroupStep(step) && !isForEachStep(step) && !isBranchStep(step) && !isLoopStep(step);
}

export function isAgentStep(step: LeafStep | ForEachStep): step is AgentStep | (ForEachStep & { prompt: string; run?: undefined }) {
  return "prompt" in step && typeof step.prompt === "string";
}

export function isRunStep(step: LeafStep | ForEachStep): step is RunStep | (ForEachStep & { run: string; prompt?: undefined }) {
  return "run" in step && typeof step.run === "string";
}

// ── Runtime Types ─────────────────────────────────────────────────

export type StepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "failed-continued"
  | "skipped";

export interface StepResult {
  stepId: string;
  status: StepStatus;
  templateStepId?: string;
  stepType?: "run" | "agent" | "parallel" | "for_each" | "branch" | "loop";
  output?: string;
  outputPath?: string;
  structuredOutput?: unknown;
  structuredOutputPath?: string;
  error?: string;
  durationMs: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  numTurns?: number;
  for_each?: {
    index: number;
  };
  loop?: {
    iteration: number;
  };
}

export interface RunMetadata {
  runId: string;
  workflowName: string;
  workflowFile: string;
  inputs: Record<string, string | number | boolean>;
  startedAt: string;
  completedAt?: string;
  status: "running" | "completed" | "partial" | "failed" | "aborted";
  totalCostUsd: number;
  steps: Record<string, StepResult>;
}

export interface RunContext {
  runId: string;
  workspacePath: string;
  inputs: Record<string, string | number | boolean>;
  defaults: StepDefaults;
  budget?: BudgetConfig;
  agentCommand?: string;
  agentAdapter?: AgentAdapterConfig;
  mcpConfig?: string;
  approveEach: boolean;
  resumeFrom?: string;
  dangerouslySkipPermissions: boolean;
}

// ── Agent Response ────────────────────────────────────────────────

export interface AgentResponsePayload {
  result: string;
  structured?: unknown;
  cost_usd?: number;
  total_cost_usd?: number;
  costUsd?: number;
  totalCostUsd?: number;
  duration_ms?: number;
  is_error?: boolean;
  num_turns?: number;
  numTurns?: number;
}
