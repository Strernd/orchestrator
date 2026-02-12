import { z } from "zod";

// ── Input Definition ──────────────────────────────────────────────

const inputDefinitionSchema = z.object({
  type: z.enum(["string", "number", "boolean"]).default("string"),
  required: z.boolean().default(true),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  description: z.string().optional(),
}).strict();

// ── Retry Config ──────────────────────────────────────────────────

const retryConfigSchema = z.object({
  max_attempts: z.number().int().min(1).max(10).default(1),
  backoff: z.enum(["exponential", "linear", "fixed"]).default("exponential"),
}).strict();

// ── Output Schema (JSON Schema passthrough) ───────────────────────

const outputSchemaSchema = z.record(z.string(), z.unknown());

const commonLeafFields = {
  id: z.string().regex(
    /^[a-z0-9_-]+$/,
    "Step ID must be lowercase alphanumeric with hyphens/underscores"
  ),
  input: z.union([z.string(), z.array(z.string())]).optional(),
  output: z.string().min(1),
  output_schema: outputSchemaSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeout: z.number().positive().optional(),
  approve: z.boolean().optional(),
  retry: retryConfigSchema.optional(),
  on_failure: z.enum(["stop", "continue"]).optional(),
} as const;

const agentStepSettings = {
  model: z.string().optional(),
  max_turns: z.number().int().min(1).optional(),
  max_budget_usd: z.number().positive().optional(),
  allowed_tools: z.array(z.string()).optional(),
  system_prompt: z.string().optional(),
} as const;

// ── Leaf Step ─────────────────────────────────────────────────────

const leafStepSchema = z.object({
  ...commonLeafFields,
  ...agentStepSettings,
  run: z.string().optional(),
  prompt: z.string().optional(),
}).strict().superRefine((step, ctx) => {
  const hasRun = typeof step.run === "string";
  const hasPrompt = typeof step.prompt === "string";

  if (hasRun === hasPrompt) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Leaf step must contain exactly one of `run` or `prompt`",
    });
  }
});

// ── For-Each Config ───────────────────────────────────────────────

const forEachConfigSchema = z.object({
  source: z.string().min(1),
  items: z.string().min(1),
  as: z.string().min(1).optional().default("item"),
}).strict();

const forEachStepSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  for_each: forEachConfigSchema,
  parallel: z.union([z.boolean(), z.number().int().min(1)]).default(true),
  run: z.string().optional(),
  prompt: z.string().optional(),
  input: z.union([z.string(), z.array(z.string())]).optional(),
  output: z.string().min(1),
  output_schema: outputSchemaSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeout: z.number().positive().optional(),
  approve: z.boolean().optional(),
  retry: retryConfigSchema.optional(),
  on_failure: z.enum(["stop", "continue"]).optional(),
  ...agentStepSettings,
}).strict().superRefine((step, ctx) => {
  const hasRun = typeof step.run === "string";
  const hasPrompt = typeof step.prompt === "string";

  if (hasRun === hasPrompt) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "For-each step must contain exactly one of `run` or `prompt`",
    });
  }
});

const parallelGroupStepSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  parallel: z.array(leafStepSchema).min(1),
}).strict();

// ── Branch + Recursive Step Schema ────────────────────────────────

type StepSchemaT = z.ZodTypeAny;

const stepSchema: StepSchemaT = z.lazy(() =>
  z.union([
    parallelGroupStepSchema,
    forEachStepSchema,
    z.object({
      id: z.string().regex(/^[a-z0-9_-]+$/),
      branch: z.object({
        source: z.string().min(1),
        condition: z.string().min(1),
        then: z.array(stepSchema).optional(),
        else: z.array(stepSchema).optional(),
      }).strict().superRefine((branch, ctx) => {
        if (!branch.then && !branch.else) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Branch must define at least one of `then` or `else`",
          });
        }
      }),
    }).strict(),
    z.object({
      id: z.string().regex(/^[a-z0-9_-]+$/),
      loop: z.object({
        source: z.string().min(1).optional(),
        condition: z.string().min(1),
        max_iterations: z.number().int().min(1).max(1000),
        body: z.array(stepSchema).min(1),
      }).strict(),
    }).strict(),
    leafStepSchema,
  ])
);

// ── Step Defaults ─────────────────────────────────────────────────

const stepDefaultsSchema = z.object({
  model: z.string().optional(),
  max_turns: z.number().int().min(1).optional(),
  max_budget_usd: z.number().positive().optional(),
  allowed_tools: z.array(z.string()).optional(),
}).strict();

// ── Budget Config ─────────────────────────────────────────────────

const budgetConfigSchema = z.object({
  max_total_usd: z.number().positive().optional(),
  warn_at_usd: z.number().positive().optional(),
}).strict();

const observabilityConfigSchema = z.object({
  persist_agent_steps: z.boolean().default(false),
  path: z.string().optional(),
}).strict();

const agentAdapterSchema = z.object({
  name: z.enum(["claude-code", "codex"]),
  bin: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
}).strict();

const agentConfigSchema = z.object({
  command: z.string().min(1).optional(),
  adapter: agentAdapterSchema.optional(),
}).strict().superRefine((agent, ctx) => {
  if (!agent.command && !agent.adapter) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Agent config must define exactly one of `command` or `adapter`",
    });
  }

  if (agent.command && agent.adapter) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Agent config cannot define both `command` and `adapter`",
    });
  }
});

// ── Workflow Definition ───────────────────────────────────────────

export const workflowSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputs: z.record(z.string(), inputDefinitionSchema).default({}),
  workspace: z.string().default("./.orchestrator-run/${{ run_id }}"),
  agent: agentConfigSchema.optional(),
  defaults: stepDefaultsSchema.optional(),
  budget: budgetConfigSchema.optional(),
  observability: observabilityConfigSchema.optional(),
  mcp_config: z.string().optional(),
  steps: z.array(stepSchema).min(1),
}).strict();

export type WorkflowSchemaType = z.infer<typeof workflowSchema>;
export type StepSchemaType = z.infer<typeof stepSchema>;
export type LeafStepSchemaType = z.infer<typeof leafStepSchema>;
