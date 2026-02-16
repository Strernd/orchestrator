import { workflow } from "../../src/dsl/index.js";
import type {
  WorkflowBuilder,
  StepFactory,
  StepBuilderResult,
  LeafStepBuilderResult,
  CommonStepOptions,
} from "../../src/dsl/index.js";
import type {
  WorkflowDefinition,
  StepDefinition,
  LeafStep,
  StepBase,
  AgentConfig,
} from "../../src/types.js";
import {
  isAgentStep,
  isBranchStep,
  isForEachStep,
  isLoopStep,
  isParallelGroupStep,
  isRunStep,
} from "../../src/types.js";

interface CommonStepShape {
  input?: StepBase["input"];
  output: StepBase["output"];
  output_schema?: StepBase["output_schema"];
  env?: StepBase["env"];
  timeout?: StepBase["timeout"];
  approve?: StepBase["approve"];
  retry?: StepBase["retry"];
  on_failure?: StepBase["on_failure"];
}

export function buildDslFromDefinition(definition: WorkflowDefinition): WorkflowBuilder {
  const builder = workflow(definition.name)
    .inputs(definition.inputs)
    .workspace(definition.workspace);

  if (definition.description !== undefined) {
    builder.description(definition.description);
  }

  if (definition.agent) {
    builder.agent(toDslAgentConfig(definition.agent));
  }

  if (definition.defaults) {
    builder.defaults(definition.defaults);
  }

  if (definition.budget) {
    builder.budget(definition.budget);
  }

  if (definition.observability) {
    builder.observability(definition.observability);
  }

  if (definition.mcp_config) {
    builder.mcpConfig(definition.mcp_config);
  }

  builder.steps((s) => definition.steps.map((step) => buildStep(step, s)));

  return builder;
}

function toDslAgentConfig(agent: AgentConfig): { command: string } | { adapter: NonNullable<AgentConfig["adapter"]> } {
  if (agent.command) {
    return { command: agent.command };
  }

  if (agent.adapter) {
    return {
      adapter: {
        name: agent.adapter.name,
        bin: agent.adapter.bin,
        args: agent.adapter.args,
      },
    };
  }

  throw new Error("Agent config must include command or adapter.");
}

function buildStep(step: StepDefinition, s: StepFactory): StepBuilderResult {
  if (isParallelGroupStep(step)) {
    return s.parallel(step.id, step.parallel.map((leaf) => buildLeafStep(leaf, s)));
  }

  if (isForEachStep(step)) {
    const forEach = s.forEach(step.id)
      .source({
        source: step.for_each.source,
        items: step.for_each.items,
        as: step.for_each.as,
      })
      .parallel(step.parallel);

    const common = extractCommonStepOptions(step);

    if (isRunStep(step)) {
      return forEach.run({
        ...common,
        run: step.run,
      });
    }

    if (isAgentStep(step)) {
      return forEach.agent({
        ...common,
        prompt: step.prompt,
        model: step.model,
        max_turns: step.max_turns,
        max_budget_usd: step.max_budget_usd,
        allowed_tools: step.allowed_tools,
        system_prompt: step.system_prompt,
      });
    }

    throw new Error(`ForEach step "${step.id}" must define run or prompt.`);
  }

  if (isBranchStep(step)) {
    let branch = s.branch(step.id)
      .source(step.branch.source)
      .condition(step.branch.condition);

    if (step.branch.then) {
      branch = branch.then((nested) => step.branch.then!.map((child) => buildStep(child, nested)));
    }

    if (step.branch.else) {
      branch = branch.else((nested) => step.branch.else!.map((child) => buildStep(child, nested)));
    }

    return branch.done();
  }

  if (isLoopStep(step)) {
    let loop = s.loop(step.id);

    if (step.loop.source !== undefined) {
      loop = loop.source(step.loop.source);
    }

    loop = loop
      .condition(step.loop.condition)
      .maxIterations(step.loop.max_iterations)
      .body((nested) => step.loop.body.map((child) => buildStep(child, nested)));

    return loop.done();
  }

  return buildLeafStep(step, s);
}

function buildLeafStep(step: LeafStep, s: StepFactory): LeafStepBuilderResult {
  const common = extractCommonStepOptions(step);

  if (isRunStep(step)) {
    return s.run(step.id, {
      ...common,
      run: step.run,
    });
  }

  return s.agent(step.id, {
    ...common,
    prompt: step.prompt,
    model: step.model,
    max_turns: step.max_turns,
    max_budget_usd: step.max_budget_usd,
    allowed_tools: step.allowed_tools,
    system_prompt: step.system_prompt,
  });
}

function extractCommonStepOptions(step: CommonStepShape): CommonStepOptions {
  return {
    input: step.input,
    output: step.output,
    output_schema: step.output_schema,
    env: step.env,
    timeout: step.timeout,
    approve: step.approve,
    retry: step.retry,
    on_failure: step.on_failure,
  };
}
