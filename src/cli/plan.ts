import { resolve } from "node:path";
import type { Command } from "commander";
import chalk from "chalk";
import { parseWorkflowFile } from "../parser/parse.js";
import { buildDAG } from "../dag/build.js";
import {
  isParallelGroupStep,
  isForEachStep,
  isBranchStep,
  isLoopStep,
  isLeafStep,
  isRunStep,
} from "../types.js";

export function registerPlanCommand(program: Command): void {
  program
    .command("plan <workflow>")
    .description("Show execution plan without running (dry-run)")
    .action(async (workflowPath: string) => {
      const absPath = resolve(workflowPath);
      const { workflow, errors } = await parseWorkflowFile(absPath);

      if (errors.length > 0) {
        console.error(chalk.red("\n  Validation failed:\n"));
        for (const err of errors) {
          console.error(chalk.red(`    - ${err}`));
        }
        process.exit(1);
      }

      const dag = buildDAG(workflow.steps);

      console.log();
      console.log(chalk.bold(`  Execution Plan: ${workflow.name}`));
      console.log(chalk.dim(`  ─────────────────────────────────────────`));
      console.log();

      for (let i = 0; i < dag.executionLevels.length; i++) {
        const level = dag.executionLevels[i];
        console.log(chalk.dim(`  Phase ${i + 1}:`));

        for (const stepId of level) {
          const node = dag.nodes.get(stepId)!;
          const step = node.step;
          let typeLabel = "";
          let details = "";

          if (isParallelGroupStep(step)) {
            typeLabel = chalk.cyan("[parallel]");
            details = step.parallel.map((s) => s.id).join(", ");
          } else if (isForEachStep(step)) {
            typeLabel = chalk.magenta("[for-each]");
            const mode = isRunStep(step) ? "run" : "agent";
            details = `${mode} source: ${step.for_each.source} → ${step.output}`;
          } else if (isBranchStep(step)) {
            typeLabel = chalk.yellow("[branch]");
            details = `condition on: ${step.branch.source}`;
          } else if (isLoopStep(step)) {
            typeLabel = chalk.yellow("[loop]");
            details = `max_iterations: ${step.loop.max_iterations}`;
          } else if (isLeafStep(step)) {
            typeLabel = isRunStep(step) ? chalk.green("[run]") : chalk.blue("[agent]");
            details = `→ ${step.output}`;
          } else {
            typeLabel = chalk.blue("[step]");
            details = "";
          }

          const deps =
            node.dependencies.length > 0
              ? chalk.dim(` (after: ${node.dependencies.join(", ")})`)
              : "";

          console.log(`    ${stepId} ${typeLabel} ${chalk.dim(details)}${deps}`);
        }
        console.log();
      }

      // Summary
      const model = workflow.defaults?.model ?? "default";
      const maxTurns = workflow.defaults?.max_turns ?? "default";
      const maxBudget = workflow.defaults?.max_budget_usd
        ? `$${workflow.defaults.max_budget_usd}/step`
        : "unlimited";

      console.log(chalk.dim(`  Defaults: model=${model}, max_turns=${maxTurns}, budget=${maxBudget}`));
      if (workflow.budget?.max_total_usd) {
        console.log(chalk.dim(`  Total budget: $${workflow.budget.max_total_usd}`));
      }
      console.log();
    });
}
