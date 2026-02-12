import { readdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import type { Command } from "commander";
import chalk from "chalk";
import type { RunMetadata } from "../types.js";

export function registerHistoryCommand(program: Command): void {
  program
    .command("history")
    .description("Show run history")
    .option("--dir <path>", "Orchestrator run directory", ".orchestrator-run")
    .action(async (options) => {
      const runDir = resolve(options.dir);

      let entries: string[];
      try {
        entries = await readdir(runDir);
      } catch {
        console.log(chalk.dim("\n  No runs found.\n"));
        return;
      }

      // Sort by name (timestamp-based) descending
      entries.sort().reverse();

      console.log();
      console.log(chalk.bold("  Run History"));
      console.log(chalk.dim("  ─────────────────────────────────────────"));
      console.log();

      for (const entry of entries.slice(0, 20)) {
        try {
          const metaPath = join(runDir, entry, "_meta", "run.json");
          const content = await readFile(metaPath, "utf-8");
          const meta: RunMetadata = JSON.parse(content);

          const statusColor =
            meta.status === "completed"
              ? chalk.green
              : meta.status === "partial"
                ? chalk.yellow
                : chalk.red;

          console.log(`  ${chalk.bold(entry)}`);
          console.log(
            `  ${meta.workflowName} ${statusColor(meta.status)} $${meta.totalCostUsd.toFixed(4)}`
          );
          console.log(chalk.dim(`  Started: ${meta.startedAt}`));
          if (meta.completedAt) {
            console.log(chalk.dim(`  Completed: ${meta.completedAt}`));
          }
          console.log();
        } catch {
          console.log(`  ${chalk.dim(entry)} ${chalk.red("(no metadata)")}`);
          console.log();
        }
      }
    });
}
