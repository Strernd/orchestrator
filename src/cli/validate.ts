import { resolve } from "node:path";
import type { Command } from "commander";
import chalk from "chalk";
import { parseWorkflowFile } from "../parser/parse.js";

export function registerValidateCommand(program: Command): void {
  program
    .command("validate <workflow>")
    .description("Validate a workflow file without running it")
    .action(async (workflowPath: string) => {
      const absPath = resolve(workflowPath);
      const { workflow, errors } = await parseWorkflowFile(absPath);

      if (errors.length > 0) {
        console.error(chalk.red("\n  Validation failed:\n"));
        for (const err of errors) {
          console.error(chalk.red(`    - ${err}`));
        }
        console.error();
        process.exit(1);
      }

      console.log(chalk.green("\n  Workflow is valid.\n"));
      console.log(`  Name:   ${workflow.name}`);
      console.log(`  Steps:  ${workflow.steps.length}`);
      console.log(
        `  Inputs: ${Object.keys(workflow.inputs).join(", ") || "(none)"}`
      );
      console.log();
    });
}
