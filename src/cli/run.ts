import { resolve } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import { createWorkspace, generateRunId } from "../workspace/manager.js";
import { runWorkflow } from "../executor/runner.js";
import { TerminalReporter } from "../output/reporter.js";
import {
  normalizePrintOutputOption,
  resolvePrintOutput,
} from "./print-output.js";
import { loadWorkflowDefinition } from "./workflow-loader.js";
import type { RunContext, RunMetadata } from "../types.js";

export function registerRunCommand(program: Command): void {
  program
    .command("run <workflow>")
    .description("Execute a workflow run")
    .option(
      "--input <key=value>",
      "Provide workflow input (can be repeated)",
      collect,
      []
    )
    .option("--model <model>", "Override defaults.model for agent steps")
    .option(
      "--max-turns <count>",
      "Override defaults.max_turns for agent steps",
      parsePositiveInt
    )
    .option(
      "--max-budget-usd <amount>",
      "Override defaults.max_budget_usd for agent steps",
      parsePositiveNumber
    )
    .option(
      "--allowed-tools <tools>",
      "Override defaults.allowed_tools (comma-separated or repeated)",
      collect,
      []
    )
    .option("--resume-from <step-id>", "Resume from a specific step (reuses latest run)")
    .option("--run-dir <path>", "Resume from a specific run directory")
    .option("--approve-each", "Pause for approval before each step")
    .option(
      "--print-output [selector]",
      "Print resolved output to stdout after run (default selector: last-agent)"
    )
    .action(async (workflowPath: string, options) => {
      const absPath = resolve(workflowPath);

      let workflowLoadResult: Awaited<ReturnType<typeof loadWorkflowDefinition>>;
      try {
        workflowLoadResult = await loadWorkflowDefinition(absPath);
      } catch (error) {
        console.error(chalk.red("\n  Workflow load failed:\n"));
        console.error(chalk.red(`    ${(error as Error).message}`));
        console.error();
        process.exit(1);
      }

      const { workflow, errors, compiledYaml } = workflowLoadResult;
      if (errors.length > 0) {
        console.error(chalk.red("\n  Workflow validation failed:\n"));
        for (const err of errors) {
          console.error(chalk.red(`    - ${err}`));
        }
        console.error();
        process.exit(1);
      }

      // Parse inputs
      const inputs = parseInputs(
        options.input as string[],
        workflow.inputs
      );

      // Apply overrides
      const defaults = { ...workflow.defaults };
      if (options.model) defaults.model = options.model;
      if (options.maxTurns !== undefined) defaults.max_turns = options.maxTurns;
      if (options.maxBudgetUsd !== undefined) {
        defaults.max_budget_usd = options.maxBudgetUsd;
      }

      const allowedTools = normalizeAllowedTools(options.allowedTools as string[]);
      if (allowedTools.length > 0) {
        defaults.allowed_tools = allowedTools;
      }

      let runId: string;
      let workspacePath: string;

      if (options.resumeFrom) {
        // Resume mode: reuse an existing run's workspace
        const resolved = await resolveResumeWorkspace(
          workflow.workspace,
          options.runDir
        );

        if (!resolved) {
          console.error(
            chalk.red("\n  No previous run found to resume. Run without --resume-from first.\n")
          );
          process.exit(1);
        }

        runId = resolved.runId;
        workspacePath = resolved.workspacePath;
      } else {
        // Fresh run
        runId = generateRunId();
        workspacePath = await createWorkspace(
          workflow,
          absPath,
          inputs,
          runId,
          {
            compiledWorkflowYaml: compiledYaml,
            workflowSourcePath: absPath,
          }
        );
      }

      const ctx: RunContext = {
        runId,
        workspacePath,
        inputs,
        defaults: defaults ?? {},
        budget: workflow.budget,
        agentCommand: workflow.agent?.command,
        agentAdapter: workflow.agent?.adapter,
        mcpConfig: workflow.mcp_config,
        approveEach: options.approveEach ?? false,
        resumeFrom: options.resumeFrom,
        dangerouslySkipPermissions: false,
      };

      const reporter = new TerminalReporter(workflow.steps.length);
      reporter.workflowStarted(workflow.name, runId, workspacePath);

      try {
        await runWorkflow({ workflow, ctx, reporter });
        const printSelector = normalizePrintOutputOption(options.printOutput);
        if (printSelector) {
          const content = await resolvePrintOutput(workspacePath, printSelector);
          process.stdout.write(content);
        }
      } catch (err) {
        console.error(
          chalk.red(`\n  Fatal error: ${(err as Error).message}\n`)
        );
        process.exit(1);
      }
    });
}

/**
 * Find the workspace to resume from.
 * If --run-dir is given, use that directly.
 * Otherwise, find the most recent run in .orchestrator-run/.
 */
async function resolveResumeWorkspace(
  workspaceTemplate: string,
  explicitRunDir?: string
): Promise<{ runId: string; workspacePath: string } | null> {
  if (explicitRunDir) {
    const absDir = resolve(explicitRunDir);
    try {
      const metaContent = await readFile(
        resolve(absDir, "_meta", "run.json"),
        "utf-8"
      );
      const meta: RunMetadata = JSON.parse(metaContent);
      return { runId: meta.runId, workspacePath: absDir };
    } catch {
      return null;
    }
  }

  // Find the base directory from the workspace template
  // e.g., "./.orchestrator-run/${{ run_id }}" -> "./.orchestrator-run"
  const baseDir = workspaceTemplate.replace(/\/\$\{\{.*\}\}.*$/, "");
  const absBaseDir = resolve(baseDir);

  let entries: string[];
  try {
    entries = await readdir(absBaseDir);
  } catch {
    return null;
  }

  // Sort descending (most recent timestamp first)
  entries.sort().reverse();

  // Find the most recent run that has actual step outputs
  // (skip empty workspaces from previously failed resumes)
  for (const entry of entries) {
    const candidatePath = resolve(absBaseDir, entry);
    try {
      const metaContent = await readFile(
        resolve(candidatePath, "_meta", "run.json"),
        "utf-8"
      );
      const meta: RunMetadata = JSON.parse(metaContent);

      // Check that the run has output files (not just _meta/)
      const files = await readdir(candidatePath);
      const hasOutputs = files.some(
        (f) => f !== "_meta" && !f.startsWith(".")
      );
      if (!hasOutputs) continue;

      return { runId: meta.runId, workspacePath: candidatePath };
    } catch {
      continue;
    }
  }

  return null;
}

function parseInputs(
  rawInputs: string[],
  inputDefs: Record<string, { type: string; required?: boolean; default?: unknown }>
): Record<string, string | number | boolean> {
  const inputs: Record<string, string | number | boolean> = {};

  // Apply defaults first
  for (const [name, def] of Object.entries(inputDefs)) {
    if (def.default !== undefined) {
      inputs[name] = def.default as string | number | boolean;
    }
  }

  // Apply provided inputs
  for (const raw of rawInputs) {
    const eqIndex = raw.indexOf("=");
    if (eqIndex === -1) {
      console.error(chalk.red(`  Invalid input format: "${raw}" (expected key=value)`));
      process.exit(1);
    }

    const key = raw.slice(0, eqIndex);
    const value = raw.slice(eqIndex + 1);

    if (!key) {
      console.error(chalk.red(`  Invalid input format: "${raw}" (missing key before '=')`));
      process.exit(1);
    }

    const def = inputDefs[key];

    if (!def) {
      console.error(chalk.red(`  Unknown input: "${key}"`));
      process.exit(1);
    }

    switch (def.type) {
      case "number":
        {
          const parsed = Number(value);
          if (!Number.isFinite(parsed)) {
            console.error(chalk.red(`  Invalid number for input "${key}": "${value}"`));
            process.exit(1);
          }
          inputs[key] = parsed;
        }
        break;
      case "boolean":
        {
          const normalized = value.toLowerCase();
          if (normalized !== "true" && normalized !== "false") {
            console.error(
              chalk.red(`  Invalid boolean for input "${key}": "${value}" (expected true or false)`)
            );
            process.exit(1);
          }
          inputs[key] = normalized === "true";
        }
        break;
      default:
        inputs[key] = value;
    }
  }

  // Validate required inputs
  for (const [name, def] of Object.entries(inputDefs)) {
    if (def.required !== false && inputs[name] === undefined) {
      console.error(chalk.red(`  Missing required input: "${name}"`));
      process.exit(1);
    }
  }

  return inputs;
}

function collect(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

function normalizeAllowedTools(rawValues: string[]): string[] {
  return rawValues
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function parsePositiveNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`expected a positive number, got "${value}"`);
  }
  return parsed;
}

function parsePositiveInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`expected a positive integer, got "${value}"`);
  }
  return parsed;
}
