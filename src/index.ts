// Library entry point — everything needed to use the orchestrator programmatically.

export { parseWorkflowFile, parseWorkflowString } from "./parser/parse.js";
export { workflowSchema } from "./parser/schema.js";
export { interpolate, hasTemplateExpressions } from "./parser/interpolate.js";

export { buildDAG } from "./dag/build.js";
export {
  getReadySteps,
  getSkippedSteps,
  getStepsToSkip,
} from "./dag/resolve.js";

export { runWorkflow } from "./executor/runner.js";
export { executeStep } from "./executor/step.js";

export {
  createWorkspace,
  generateRunId,
} from "./workspace/manager.js";
export {
  readWorkspaceFile,
  writeWorkspaceFile,
  readWorkspaceGlob,
  readStructuredOutput,
} from "./workspace/files.js";
export {
  readRunMetadata,
  updateRunMetadata,
} from "./workspace/metadata.js";

export { BudgetTracker } from "./budget/tracker.js";
export { TerminalReporter, SilentReporter } from "./output/reporter.js";
export { workflow, ref, refStructured, loopVar, tmpl, cond } from "./dsl/index.js";

export type {
  WorkflowDefinition,
  StepDefinition,
  LeafStep,
  RunStep,
  AgentStep,
  ParallelGroupStep,
  ForEachStep,
  BranchStep,
  LoopStep,
  RunContext,
  RunMetadata,
  StepResult,
  AgentResponsePayload,
} from "./types.js";
export type { Reporter } from "./output/reporter.js";
export type { InterpolationContext } from "./parser/interpolate.js";
export type { DAG, DAGNode } from "./dag/types.js";
export type {
  PrimitiveInputType,
  InputSpec,
  WorkflowInputs,
  AgentConfig as DSLAgentConfig,
  AgentCommandConfig,
  AgentAdapterConfig as DSLAgentAdapterConfig,
  DefaultsConfig,
  BudgetConfig as DSLBudgetConfig,
  ObservabilityConfig as DSLObservabilityConfig,
  StepStructuredOutputRef,
  CommonStepOptions,
  RunStepOptions,
  AgentStepOptions,
  ForEachSourceRef,
  ForEachItemContext,
  ForEachRunOptions,
  ForEachAgentOptions,
  ForEachBuilder,
  BranchBuilder,
  LoopBuilder,
  StepBuilderResult,
  LeafStepBuilderResult,
  StepFactory,
  WorkflowBuilder,
  StepOutputRef,
  TemplateBuilder,
  ConditionBuilder,
} from "./dsl/index.js";
