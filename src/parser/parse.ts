import { readFile } from "node:fs/promises";
import { isAbsolute, win32 } from "node:path";
import { parse as parseYaml } from "yaml";
import { workflowSchema } from "./schema.js";
import type {
  WorkflowDefinition,
  StepDefinition,
  LeafStep,
  ForEachStep,
} from "../types.js";
import {
  isBranchStep,
  isForEachStep,
  isParallelGroupStep,
  isLeafStep,
  isAgentStep,
  isLoopStep,
} from "../types.js";

export interface ParseResult {
  workflow: WorkflowDefinition;
  errors: string[];
}

/**
 * Parse a YAML workflow file into a validated WorkflowDefinition.
 */
export async function parseWorkflowFile(
  filePath: string
): Promise<ParseResult> {
  const content = await readFile(filePath, "utf-8");
  return parseWorkflowString(content);
}

/**
 * Parse a YAML string into a validated WorkflowDefinition.
 */
export function parseWorkflowString(content: string): ParseResult {
  const errors: string[] = [];

  // Parse YAML
  let raw: unknown;
  try {
    raw = parseYaml(content);
  } catch (err) {
    return {
      workflow: null as unknown as WorkflowDefinition,
      errors: [`YAML parse error: ${(err as Error).message}`],
    };
  }

  if (!raw || typeof raw !== "object") {
    return {
      workflow: null as unknown as WorkflowDefinition,
      errors: ["Workflow file is empty or not a YAML object"],
    };
  }

  // Normalize "for-each" → "for_each" in steps (YAML uses hyphens)
  const normalized = normalizeKeys(raw as Record<string, unknown>);

  // Validate with zod
  const result = workflowSchema.safeParse(normalized);

  if (!result.success) {
    const zodErrors = result.error.issues.map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`
    );
    return {
      workflow: null as unknown as WorkflowDefinition,
      errors: zodErrors,
    };
  }

  const workflow = result.data as unknown as WorkflowDefinition;

  // Validate step ID uniqueness
  const allIds = collectStepIds(workflow.steps);
  const seen = new Set<string>();
  for (const id of allIds) {
    if (seen.has(id)) {
      errors.push(`Duplicate step ID: "${id}"`);
    }
    seen.add(id);
  }

  // RFC semantic validation rules
  validateSemanticRules(workflow, errors);

  return { workflow, errors };
}

/**
 * Recursively normalize "for-each" keys to "for_each" in objects.
 */
function normalizeKeys(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(normalizeKeys);
  }
  if (obj && typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const normalizedKey = key === "for-each" ? "for_each" : key;
      result[normalizedKey] = normalizeKeys(value);
    }
    return result;
  }
  return obj;
}

/**
 * Collect all step IDs from a workflow, including nested steps.
 */
function collectStepIds(steps: StepDefinition[]): string[] {
  const ids: string[] = [];
  for (const step of steps) {
    ids.push(step.id);
    if (isParallelGroupStep(step)) {
      for (const sub of step.parallel) {
        ids.push(sub.id);
      }
    }
    if (isBranchStep(step)) {
      if (step.branch.then) ids.push(...collectStepIds(step.branch.then));
      if (step.branch.else) ids.push(...collectStepIds(step.branch.else));
    }
    if (isLoopStep(step)) {
      ids.push(...collectStepIds(step.loop.body));
    }
  }
  return ids;
}

/**
 * RFC semantic validation rules that are not covered by shape/schema parsing.
 */
function validateSemanticRules(
  workflow: WorkflowDefinition,
  errors: string[]
): void {
  const agentSteps = collectAgentSteps(workflow.steps);
  const hasAgentRuntime = Boolean(workflow.agent?.command || workflow.agent?.adapter);
  if (agentSteps.length > 0 && !hasAgentRuntime) {
    errors.push("Workflow has agent steps but no `agent.command` or `agent.adapter` is defined");
  }

  for (const step of agentSteps) {
    if (step.output_schema && step.output.endsWith(".json")) {
      errors.push(
        `Agent step "${step.id}" has output_schema and output path ending in .json. Use a non-.json text output path with JSON sidecar.`
      );
    }
  }

  for (const [name, input] of Object.entries(workflow.inputs)) {
    if (input.default === undefined) continue;

    if (
      (input.type === "string" && typeof input.default !== "string") ||
      (input.type === "number" && typeof input.default !== "number") ||
      (input.type === "boolean" && typeof input.default !== "boolean")
    ) {
      errors.push(
        `Input "${name}" has default value with mismatched type (expected ${input.type})`
      );
    }
  }

  if (workflow.observability?.path && isAbsolutePath(workflow.observability.path)) {
    errors.push("observability.path must be workspace-relative (absolute paths are not allowed)");
  }

  if (workflow.observability?.persist_agent_steps) {
    errors.push(
      "observability.persist_agent_steps is not supported by this runner; disable it or remove observability."
    );
  }

  validateStepPathRules(workflow.steps, errors);
}

function collectAgentSteps(steps: StepDefinition[]): Array<LeafStep | ForEachStep> {
  const results: Array<LeafStep | ForEachStep> = [];

  for (const step of steps) {
    if (isLeafStep(step) && isAgentStep(step)) {
      results.push(step);
      continue;
    }

    if (isParallelGroupStep(step)) {
      for (const subStep of step.parallel) {
        if (isAgentStep(subStep)) {
          results.push(subStep);
        }
      }
      continue;
    }

    if (isForEachStep(step) && isAgentStep(step)) {
      results.push(step);
      continue;
    }

    if (isBranchStep(step)) {
      if (step.branch.then) {
        results.push(...collectAgentSteps(step.branch.then));
      }
      if (step.branch.else) {
        results.push(...collectAgentSteps(step.branch.else));
      }
      continue;
    }

    if (isLoopStep(step)) {
      results.push(...collectAgentSteps(step.loop.body));
    }
  }

  return results;
}

function validateStepPathRules(steps: StepDefinition[], errors: string[]): void {
  for (const step of steps) {
    if (isLeafStep(step)) {
      validateInputPathField(step.id, step.input, errors);
      validatePathField(step.id, "output", step.output, errors);
      continue;
    }

    if (isParallelGroupStep(step)) {
      validateStepPathRules(step.parallel, errors);
      continue;
    }

    if (isForEachStep(step)) {
      validatePathField(step.id, "for_each.source", step.for_each.source, errors);
      validateInputPathField(step.id, step.input, errors);
      validatePathField(step.id, "output", step.output, errors);
      continue;
    }

    if (isBranchStep(step)) {
      validatePathField(step.id, "branch.source", step.branch.source, errors);
      if (step.branch.then) {
        validateStepPathRules(step.branch.then, errors);
      }
      if (step.branch.else) {
        validateStepPathRules(step.branch.else, errors);
      }
      continue;
    }

    if (isLoopStep(step)) {
      if (step.loop.source) {
        validatePathField(step.id, "loop.source", step.loop.source, errors);
      }
      validateStepPathRules(step.loop.body, errors);
    }
  }
}

function validateInputPathField(
  stepId: string,
  input: string | string[] | undefined,
  errors: string[]
): void {
  if (!input) return;

  if (Array.isArray(input)) {
    input.forEach((entry, index) => {
      validatePathField(stepId, `input[${index}]`, entry, errors);
    });
    return;
  }

  validatePathField(stepId, "input", input, errors);
}

function validatePathField(
  stepId: string,
  fieldName: string,
  value: string,
  errors: string[]
): void {
  if (!isAbsolutePath(value)) return;

  errors.push(
    `Step "${stepId}" field "${fieldName}" must be workspace-relative (absolute paths are not allowed): "${value}"`
  );
}

function isAbsolutePath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value);
}
