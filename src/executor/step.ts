import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type {
  AgentAdapterConfig,
  AgentResponsePayload,
  LeafStep,
  RunContext,
  StepResult,
} from "../types.js";
import { isAgentStep, isRunStep } from "../types.js";
import { interpolate } from "../parser/interpolate.js";
import type { InterpolationContext } from "../parser/interpolate.js";
import {
  readWorkspaceFile,
  readWorkspaceInputFiles,
  removeWorkspaceFile,
  resolveWorkspaceInputPaths,
  structuredOutputPath,
  workspaceFileExists,
  writeWorkspaceFile,
} from "../workspace/files.js";
import { validateJsonSchema } from "./json-schema.js";

interface PreparedStep {
  step: LeafStep;
  outputPath: string;
  inputPaths: string[];
  inputFiles: Array<{ path: string; content: string }>;
  env: Record<string, string>;
  interpolationCtx: InterpolationContext;
}

interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface AdapterExecutionParams {
  promptText: string;
  outputFile: string;
  structuredOutputFile?: string;
  model?: string;
  maxTurns?: string;
  maxBudgetUsd?: string;
  systemPrompt?: string;
  allowedTools?: string;
  outputSchema?: string;
  outputSchemaFile?: string;
}

/**
 * Execute a single run/agent leaf step (single attempt).
 */
export async function executeStep(
  step: LeafStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext
): Promise<StepResult> {
  const startTime = Date.now();
  const templateStepId = step.template_id ?? step.id;

  let prepared: PreparedStep;
  try {
    prepared = await prepareStep(step, ctx, interpolationCtx);
  } catch (err) {
    return {
      stepId: step.id,
      templateStepId,
      status: "failed",
      stepType: isRunStep(step) ? "run" : "agent",
      error: (err as Error).message,
      durationMs: Date.now() - startTime,
    };
  }

  // Discard old attempt outputs before execution.
  await removeWorkspaceFile(ctx.workspacePath, prepared.outputPath);
  if (prepared.step.output_schema) {
    await removeWorkspaceFile(
      ctx.workspacePath,
      structuredOutputPath(prepared.outputPath)
    );
  }

  let safeResult: StepResult;
  try {
    safeResult = isRunStep(step)
      ? await executeRunStep(prepared, ctx, startTime)
      : await executeAgentStep(prepared, ctx, startTime);
  } catch (err) {
    safeResult = failureResult(
      step.id,
      templateStepId,
      isRunStep(step) ? "run" : "agent",
      prepared.outputPath,
      (err as Error).message,
      startTime
    );
  }

  if (safeResult.status === "failed" && step.on_failure === "continue") {
    const fallback = {
      _failed: true,
      _error: safeResult.error ?? "Unknown step error",
      _step_id: templateStepId,
    };
    await writeFallbackOutput(
      ctx.workspacePath,
      prepared.outputPath,
      fallback
    );

    if (step.output_schema) {
      const structuredPath = structuredOutputPath(prepared.outputPath);
      if (structuredPath !== prepared.outputPath) {
        await writeFallbackOutput(ctx.workspacePath, structuredPath, fallback);
      }

      return {
        ...safeResult,
        status: "failed-continued",
        structuredOutputPath: structuredPath,
      };
    }

    return { ...safeResult, status: "failed-continued" };
  }

  return safeResult;
}

async function prepareStep(
  step: LeafStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext
): Promise<PreparedStep> {
  const outputPath = interpolate(step.output, interpolationCtx);
  const interpolatedInput = await interpolateInput(step.input, interpolationCtx);
  const inputPaths = await resolveWorkspaceInputPaths(
    ctx.workspacePath,
    interpolatedInput
  );
  const inputFiles = await readWorkspaceInputFiles(ctx.workspacePath, inputPaths);
  const env = await buildStepEnvironment(
    step,
    ctx,
    interpolationCtx,
    outputPath,
    inputPaths
  );

  return {
    step,
    outputPath,
    inputPaths,
    inputFiles,
    env,
    interpolationCtx,
  };
}

async function executeRunStep(
  prepared: PreparedStep,
  ctx: RunContext,
  startTime: number
): Promise<StepResult> {
  const step = prepared.step;
  const templateStepId = step.template_id ?? step.id;
  if (!isRunStep(step)) {
    throw new Error("executeRunStep called with non-run step");
  }

  const command = interpolate(step.run, prepared.interpolationCtx);

  const proc = await spawnCommand(command, [], {
    cwd: ctx.workspacePath,
    env: prepared.env,
    timeoutSec: step.timeout ?? 120,
    shell: true,
  });

  if (proc.timedOut) {
    return failureResult(
      step.id,
      templateStepId,
      "run",
      prepared.outputPath,
      `Step timed out after ${step.timeout ?? 120}s`,
      startTime
    );
  }

  if (proc.exitCode !== 0) {
    return failureResult(
      step.id,
      templateStepId,
      "run",
      prepared.outputPath,
      proc.stderr.trim() || `Command exited with code ${proc.exitCode}`,
      startTime
    );
  }

  if (!(await workspaceFileExists(ctx.workspacePath, prepared.outputPath))) {
    return failureResult(
      step.id,
      templateStepId,
      "run",
      prepared.outputPath,
      `Run step did not produce required output file: ${prepared.outputPath}`,
      startTime
    );
  }

  const outputText = await readWorkspaceFile(ctx.workspacePath, prepared.outputPath);
  const durationMs = Date.now() - startTime;

  if (!step.output_schema) {
    return {
      stepId: step.id,
      templateStepId,
      status: "completed",
      stepType: "run",
      output: outputText,
      outputPath: prepared.outputPath,
      durationMs,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(outputText);
  } catch (err) {
    return failureResult(
      step.id,
      templateStepId,
      "run",
      prepared.outputPath,
      `Run step output is not valid JSON: ${(err as Error).message}`,
      startTime
    );
  }

  const validationErrors = validateJsonSchema(parsedJson, step.output_schema);
  if (validationErrors.length > 0) {
    return failureResult(
      step.id,
      templateStepId,
      "run",
      prepared.outputPath,
      `Run step output_schema validation failed: ${validationErrors.join("; ")}`,
      startTime
    );
  }

  const structuredPath = structuredOutputPath(prepared.outputPath);
  if (structuredPath !== prepared.outputPath) {
    await writeWorkspaceFile(
      ctx.workspacePath,
      structuredPath,
      JSON.stringify(parsedJson, null, 2)
    );
  }

  return {
    stepId: step.id,
    templateStepId,
    status: "completed",
    stepType: "run",
    output: outputText,
    outputPath: prepared.outputPath,
    structuredOutput: parsedJson,
    structuredOutputPath: structuredPath,
    durationMs,
  };
}

async function executeAgentStep(
  prepared: PreparedStep,
  ctx: RunContext,
  startTime: number
): Promise<StepResult> {
  const step = prepared.step;
  const templateStepId = step.template_id ?? step.id;
  if (!isAgentStep(step)) {
    throw new Error("executeAgentStep called with non-agent step");
  }

  const prompt = interpolate(step.prompt, prepared.interpolationCtx);
  const assembledPrompt = assemblePrompt(prepared.inputFiles, prompt);

  const tmpDir = await mkdtemp(join(tmpdir(), "orchestrator-agent-"));
  const promptFile = join(tmpDir, `${step.id}.prompt.txt`);
  const fallbackOutputFile = join(tmpDir, `${step.id}.payload.txt`);
  const structuredOutputFile = step.output_schema
    ? join(tmpDir, `${step.id}.structured.json`)
    : undefined;
  const promptWithStructuredTarget =
    structuredOutputFile && step.output_schema
      ? `${assembledPrompt}

---

Structured output requirements:
- In addition to your normal answer, write JSON that matches the required schema to this exact file path:
  ${structuredOutputFile}
- Write raw JSON only (no markdown fences) to that file.`
      : assembledPrompt;
  await writeFileSafe(promptFile, promptWithStructuredTarget);
  await writeFileSafe(fallbackOutputFile, "");

  const model = step.model ?? ctx.defaults.model;
  const maxTurns = step.max_turns ?? ctx.defaults.max_turns;
  const maxBudgetUsd = step.max_budget_usd ?? ctx.defaults.max_budget_usd;
  const allowedTools = (step.allowed_tools ?? ctx.defaults.allowed_tools)?.join(",");
  const outputSchema = step.output_schema ? JSON.stringify(step.output_schema) : undefined;
  const outputSchemaFile = ctx.agentAdapter?.name === "codex" && outputSchema
    ? join(tmpDir, `${step.id}.schema.json`)
    : undefined;
  if (outputSchemaFile && outputSchema) {
    await writeFileSafe(outputSchemaFile, outputSchema);
  }

  const env = {
    ...prepared.env,
    AGENT_PROMPT_FILE: promptFile,
    AGENT_OUTPUT: fallbackOutputFile,
    ...(model ? { AGENT_MODEL: model } : {}),
    ...(maxTurns != null ? { AGENT_MAX_TURNS: String(maxTurns) } : {}),
    ...(maxBudgetUsd != null ? { AGENT_MAX_BUDGET_USD: String(maxBudgetUsd) } : {}),
    ...(step.system_prompt ? { AGENT_SYSTEM_PROMPT: step.system_prompt } : {}),
    ...(allowedTools ? { AGENT_ALLOWED_TOOLS: allowedTools } : {}),
    ...(outputSchema ? { AGENT_OUTPUT_SCHEMA: outputSchema } : {}),
    ...(structuredOutputFile
      ? { AGENT_STRUCTURED_OUTPUT: structuredOutputFile }
      : {}),
  };

  let command: string;
  let args: string[];
  try {
    if (ctx.agentAdapter) {
      ({ command, args } = buildAgentAdapterCommand(ctx.agentAdapter, {
        promptText: promptWithStructuredTarget,
        outputFile: fallbackOutputFile,
        structuredOutputFile,
        model: model != null ? String(model) : undefined,
        maxTurns: maxTurns != null ? String(maxTurns) : undefined,
        maxBudgetUsd: maxBudgetUsd != null ? String(maxBudgetUsd) : undefined,
        systemPrompt: step.system_prompt,
        allowedTools,
        outputSchema,
        outputSchemaFile,
      }));
    } else {
      if (!ctx.agentCommand) {
        return failureResult(
          step.id,
          templateStepId,
          "agent",
          prepared.outputPath,
          "No `agent.command` or `agent.adapter` configured for agent step",
          startTime
        );
      }

      ({ command, args } = buildAgentCommand(ctx.agentCommand, {
        prompt_file: promptFile,
        output: fallbackOutputFile,
        model: model != null ? String(model) : undefined,
        max_turns: maxTurns != null ? String(maxTurns) : undefined,
        max_budget_usd: maxBudgetUsd != null ? String(maxBudgetUsd) : undefined,
        system_prompt: step.system_prompt,
        allowed_tools: allowedTools,
        output_schema: outputSchema,
      }));
    }
  } catch (err) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      (err as Error).message,
      startTime
    );
  }

  const proc = await spawnCommand(command, args, {
    cwd: ctx.workspacePath,
    env,
    timeoutSec: step.timeout ?? 120,
  });

  if (proc.timedOut) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      `Step timed out after ${step.timeout ?? 120}s`,
      startTime
    );
  }

  if (proc.exitCode !== 0) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      proc.stderr.trim() || `Agent command exited with code ${proc.exitCode}`,
      startTime
    );
  }

  const payload = await resolveAgentPayload(
    ctx.agentAdapter?.name === "codex" ? "" : proc.stdout,
    fallbackOutputFile
  );
  if (!payload) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      "Agent produced no output on stdout or AGENT_OUTPUT",
      startTime
    );
  }

  const durationMs = Date.now() - startTime;
  const parsed = parseAgentPayload(payload);
  if (step.output_schema) {
    return handleStructuredOutputStep({
      parsed,
      payload,
      structuredOutputFile,
      step,
      ctx,
      prepared,
      templateStepId,
      startTime,
      durationMs,
    });
  }

  if (!parsed.isJson) {
    await writeWorkspaceFile(ctx.workspacePath, prepared.outputPath, parsed.rawText);
    return {
      stepId: step.id,
      templateStepId,
      status: "completed",
      stepType: "agent",
      output: parsed.rawText,
      outputPath: prepared.outputPath,
      durationMs,
      costUsd: 0,
    };
  }

  const json = parsed.jsonPayload;
  if (!isAgentResponsePayload(json)) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      "Agent payload is valid JSON but missing required `result` field",
      startTime
    );
  }

  if (json.is_error === true) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      json.result,
      startTime
    );
  }

  await writeWorkspaceFile(ctx.workspacePath, prepared.outputPath, json.result);

  return {
    stepId: step.id,
    templateStepId,
    status: "completed",
    stepType: "agent",
    output: json.result,
    outputPath: prepared.outputPath,
    durationMs,
    costUsd: resolveAgentCostUsd(json),
    numTurns: resolveAgentNumTurns(json),
  };
}

async function handleStructuredOutputStep({
  parsed,
  payload,
  structuredOutputFile,
  step,
  ctx,
  prepared,
  templateStepId,
  startTime,
  durationMs,
}: {
  parsed:
    | { isJson: false; rawText: string }
    | { isJson: true; jsonPayload: unknown };
  payload: string;
  structuredOutputFile: string | undefined;
  step: LeafStep;
  ctx: RunContext;
  prepared: PreparedStep;
  templateStepId: string;
  startTime: number;
  durationMs: number;
}): Promise<StepResult> {
  const structuredResult = await readStructuredOutputFile(structuredOutputFile);
  if (structuredResult.value === undefined) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      `Agent step with output_schema requires valid JSON in AGENT_STRUCTURED_OUTPUT (${structuredResult.reason})`,
      startTime
    );
  }

  const normalized = normalizeStructuredForSchema(
    structuredResult.value,
    step.output_schema as Record<string, unknown>
  );
  const schemaErrors = validateJsonSchema(
    normalized,
    step.output_schema as Record<string, unknown>
  );
  if (schemaErrors.length > 0) {
    return failureResult(
      step.id,
      templateStepId,
      "agent",
      prepared.outputPath,
      `Agent structured output_schema validation failed: ${schemaErrors.join("; ")}`,
      startTime
    );
  }

  let outputText = payload;
  let costUsd = 0;
  let numTurns: number | undefined;

  if (!parsed.isJson) {
    outputText = parsed.rawText;
  } else {
    if (!isAgentResponsePayload(parsed.jsonPayload)) {
      return failureResult(
        step.id,
        templateStepId,
        "agent",
        prepared.outputPath,
        "Agent payload is valid JSON but missing required `result` field",
        startTime
      );
    }
    if (parsed.jsonPayload.is_error === true) {
      return failureResult(
        step.id,
        templateStepId,
        "agent",
        prepared.outputPath,
        parsed.jsonPayload.result,
        startTime
      );
    }
    outputText = parsed.jsonPayload.result;
    costUsd = resolveAgentCostUsd(parsed.jsonPayload);
    numTurns = resolveAgentNumTurns(parsed.jsonPayload);
  }

  const structuredPath = structuredOutputPath(prepared.outputPath);
  await writeWorkspaceFile(
    ctx.workspacePath,
    structuredPath,
    JSON.stringify(normalized, null, 2)
  );
  await writeWorkspaceFile(ctx.workspacePath, prepared.outputPath, outputText);

  return {
    stepId: step.id,
    templateStepId,
    status: "completed",
    stepType: "agent",
    output: outputText,
    outputPath: prepared.outputPath,
    structuredOutput: normalized,
    structuredOutputPath: structuredPath,
    durationMs,
    costUsd,
    numTurns,
  };
}

async function interpolateInput(
  input: string | string[] | undefined,
  ctx: InterpolationContext
): Promise<string | string[] | undefined> {
  if (!input) return undefined;
  if (Array.isArray(input)) {
    return input.map((entry) => interpolate(entry, ctx)).filter((entry) => entry !== "");
  }
  const single = interpolate(input, ctx);
  return single === "" ? undefined : single;
}

async function buildStepEnvironment(
  step: LeafStep,
  ctx: RunContext,
  interpolationCtx: InterpolationContext,
  outputPath: string,
  inputPaths: string[]
): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    ...process.env,
    ORCHESTRATOR_WORKSPACE: ctx.workspacePath,
    ORCHESTRATOR_OUTPUT: outputPath,
    ORCHESTRATOR_RUN_ID: ctx.runId,
    ORCHESTRATOR_STEP_ID: step.template_id ?? step.id,
    ORCHESTRATOR_INPUT_FILES_JSON: JSON.stringify(inputPaths),
    ORCHESTRATOR_INPUT_FILES: inputPaths.join("\n"),
  } as Record<string, string>;

  if (step.env) {
    for (const [key, value] of Object.entries(step.env)) {
      env[key] = interpolate(value, interpolationCtx);
    }
  }

  return env;
}

function assemblePrompt(
  inputs: Array<{ path: string; content: string }>,
  prompt: string
): string {
  if (inputs.length === 0) {
    return prompt;
  }

  const sections: string[] = [];
  for (const input of inputs) {
    sections.push(`--- ${input.path} ---\n${input.content}`);
  }

  return `${sections.join("\n\n")}\n\n---\n\n${prompt}`;
}

function buildAgentAdapterCommand(
  adapter: AgentAdapterConfig,
  params: AdapterExecutionParams
): { command: string; args: string[] } {
  switch (adapter.name) {
    case "claude-code":
      return buildClaudeCodeAdapterCommand(adapter, params);
    case "codex":
      return buildCodexAdapterCommand(adapter, params);
    default:
      throw new Error(`Unsupported agent adapter: ${(adapter as { name: string }).name}`);
  }
}

function buildClaudeCodeAdapterCommand(
  adapter: AgentAdapterConfig,
  params: AdapterExecutionParams
): { command: string; args: string[] } {
  const command = adapter.bin ?? "claude";
  const args: string[] = [
    ...(adapter.args ?? []),
    "--dangerously-skip-permissions",
    "--print",
    "--output-format",
    "json",
  ];

  if (params.model) args.push("--model", params.model);
  if (params.maxTurns) args.push("--max-turns", params.maxTurns);
  if (params.maxBudgetUsd) args.push("--max-budget-usd", params.maxBudgetUsd);
  if (params.systemPrompt) args.push("--system-prompt", params.systemPrompt);
  if (params.allowedTools) args.push("--allowed-tools", params.allowedTools);
  if (params.outputSchema) args.push("--json-schema", params.outputSchema);

  args.push("--", params.promptText);
  return { command, args };
}

function buildCodexAdapterCommand(
  adapter: AgentAdapterConfig,
  params: AdapterExecutionParams
): { command: string; args: string[] } {
  const command = adapter.bin ?? "codex";
  const args: string[] = [
    ...(adapter.args ?? []),
    "exec",
    "--dangerously-bypass-approvals-and-sandbox",
    "--skip-git-repo-check",
    "--color",
    "never",
    "--output-last-message",
    params.outputFile,
  ];

  if (params.model) args.push("--model", params.model);
  if (params.outputSchemaFile) args.push("--output-schema", params.outputSchemaFile);

  args.push("--", params.promptText);
  return { command, args };
}

function buildAgentCommand(
  template: string,
  values: Record<string, string | undefined>
): { command: string; args: string[] } {
  const optionalPlaceholders = new Set([
    "system_prompt",
    "allowed_tools",
    "output_schema",
    "model",
    "max_turns",
    "max_budget_usd",
  ]);
  const supportedPlaceholders = new Set([
    "prompt_file",
    "output",
    ...optionalPlaceholders,
  ]);

  const tokens = tokenizeCommand(template);
  const resolved: string[] = [];

  for (const token of tokens) {
    const placeholderMatches = [...token.matchAll(/\{([a-z_]+)\}/g)];
    if (placeholderMatches.length === 0) {
      resolved.push(token);
      continue;
    }

    let nextToken = token;
    let removeToken = false;

    for (const match of placeholderMatches) {
      const name = match[1];
      if (!supportedPlaceholders.has(name)) {
        throw new Error(`Unsupported agent.command placeholder: {${name}}`);
      }

      const value = values[name];
      const isOptional = optionalPlaceholders.has(name);

      if (isOptional && token !== `{${name}}`) {
        throw new Error(
          `Optional placeholder {${name}} must be a standalone token in agent.command`
        );
      }

      if (isOptional && value === undefined) {
        removeToken = true;
        break;
      }

      if (value === undefined) {
        throw new Error(`Required agent.command placeholder is unset: {${name}}`);
      }

      nextToken = nextToken.replace(`{${name}}`, value);
    }

    if (removeToken) {
      if (resolved.length > 0 && /^-/.test(resolved[resolved.length - 1])) {
        resolved.pop();
      }
      continue;
    }

    if (nextToken !== "") {
      resolved.push(nextToken);
    }
  }

  if (resolved.length === 0) {
    throw new Error("agent.command resolved to an empty command");
  }

  return {
    command: resolved[0],
    args: resolved.slice(1),
  };
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const char = command[i];

    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        current += command[i];
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    if (char === "\\" && i + 1 < command.length) {
      i += 1;
      current += command[i];
      continue;
    }

    current += char;
  }

  if (quote) {
    throw new Error("Unterminated quote in agent.command");
  }

  if (current !== "") {
    tokens.push(current);
  }

  return tokens;
}

async function spawnCommand(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutSec: number; shell?: boolean }
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: options.shell ?? false,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 500);
    }, options.timeoutSec * 1000);

    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString();
    });

    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn command "${command}": ${err.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

async function resolveAgentPayload(
  stdout: string,
  fallbackPath: string
): Promise<string | null> {
  const trimmedStdout = stdout.replace(/\s+$/g, "");
  if (trimmedStdout.trim() !== "") {
    return trimmedStdout;
  }

  try {
    const fallback = await readFile(fallbackPath, "utf-8");
    if (fallback.trim() !== "") {
      return fallback;
    }
  } catch {
    // Ignore missing fallback file.
  }

  return null;
}

function parseAgentPayload(payload: string): {
  isJson: false;
  rawText: string;
} | {
  isJson: true;
  jsonPayload: unknown;
} {
  try {
    return { isJson: true, jsonPayload: JSON.parse(payload) };
  } catch {
    return { isJson: false, rawText: payload };
  }
}

function resolveAgentCostUsd(payload: AgentResponsePayload): number {
  const direct = toFiniteNumber(payload.cost_usd);
  if (direct !== undefined) return direct;

  const total = toFiniteNumber(payload.total_cost_usd);
  if (total !== undefined) return total;

  const camel = toFiniteNumber(payload.costUsd);
  if (camel !== undefined) return camel;

  const camelTotal = toFiniteNumber(payload.totalCostUsd);
  if (camelTotal !== undefined) return camelTotal;

  return 0;
}

function resolveAgentNumTurns(payload: AgentResponsePayload): number | undefined {
  const snake = toFiniteNumber(payload.num_turns);
  if (snake !== undefined) return snake;

  const camel = toFiniteNumber(payload.numTurns);
  if (camel !== undefined) return camel;

  return undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

async function readStructuredOutputFile(path: string | undefined): Promise<{
  value: unknown | undefined;
  reason: string;
}> {
  if (!path) {
    return { value: undefined, reason: "AGENT_STRUCTURED_OUTPUT path was not set" };
  }

  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (err) {
    return {
      value: undefined,
      reason: `could not read file "${path}": ${(err as Error).message}`,
    };
  }

  if (text.trim() === "") {
    return { value: undefined, reason: `file "${path}" was empty` };
  }

  try {
    return { value: JSON.parse(text), reason: "ok" };
  } catch (err) {
    return {
      value: undefined,
      reason: `file "${path}" did not contain valid JSON: ${(err as Error).message}`,
    };
  }
}

function normalizeStructuredForSchema(
  candidate: unknown,
  schema: Record<string, unknown>
): unknown {
  if (
    !Array.isArray(candidate) ||
    typeof schema.type !== "string" ||
    schema.type !== "object" ||
    schema.properties == null ||
    typeof schema.properties !== "object"
  ) {
    return candidate;
  }

  const propertyEntries = Object.entries(
    schema.properties as Record<string, unknown>
  );
  if (propertyEntries.length === 0) {
    return candidate;
  }

  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string")
    : [];
  const preferredKeys = required.length === 1
    ? [required[0]]
    : propertyEntries.length === 1
      ? [propertyEntries[0][0]]
      : [];

  if (preferredKeys.length === 0) {
    return candidate;
  }

  const key = preferredKeys[0];
  const propertySchema = (schema.properties as Record<string, unknown>)[key];
  if (
    propertySchema == null ||
    typeof propertySchema !== "object" ||
    !isArrayType(
      (propertySchema as { type?: unknown }).type
    )
  ) {
    return candidate;
  }

  return { [key]: candidate };
}

function isArrayType(type: unknown): boolean {
  if (type === "array") {
    return true;
  }

  if (Array.isArray(type)) {
    return type.some((entry) => entry === "array");
  }

  return false;
}

function isAgentResponsePayload(value: unknown): value is AgentResponsePayload {
  return (
    value != null &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).result === "string"
  );
}

async function writeFileSafe(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf-8");
}

async function writeFallbackOutput(
  workspacePath: string,
  outputPath: string,
  fallback: {
    _failed: boolean;
    _error: string;
    _step_id: string;
  }
): Promise<void> {
  await writeWorkspaceFile(workspacePath, outputPath, JSON.stringify(fallback, null, 2));
}

function failureResult(
  stepId: string,
  templateStepId: string,
  stepType: "run" | "agent",
  outputPath: string,
  error: string,
  startTime: number
): StepResult {
  return {
    stepId,
    templateStepId,
    status: "failed",
    stepType,
    outputPath,
    error,
    durationMs: Date.now() - startTime,
  };
}
