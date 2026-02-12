import { readdir, readFile, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import type { Command } from "commander";
import chalk from "chalk";
import type { RunMetadata, StepResult } from "../types.js";

export function registerInspectCommand(program: Command): void {
  program
    .command("inspect <run-path>")
    .description("Inspect a completed run's workspace")
    .action(async (runPath: string) => {
      const absPath = resolve(runPath);

      // Read run metadata
      let meta: RunMetadata;
      try {
        const content = await readFile(
          join(absPath, "_meta", "run.json"),
          "utf-8"
        );
        meta = JSON.parse(content);
      } catch {
        console.error(chalk.red(`\n  Not a valid run directory: ${absPath}\n`));
        process.exit(1);
      }

      // Print run info
      console.log();
      console.log(chalk.bold(`  ${meta.workflowName}`));
      console.log(chalk.dim(`  Run: ${meta.runId}`));
      console.log(chalk.dim(`  Status: ${meta.status}`));
      console.log(chalk.dim(`  Started: ${meta.startedAt}`));
      if (meta.completedAt) {
        console.log(chalk.dim(`  Completed: ${meta.completedAt}`));
      }
      console.log(chalk.dim(`  Cost: $${meta.totalCostUsd.toFixed(4)}`));
      console.log(chalk.dim(`  Inputs: ${JSON.stringify(meta.inputs)}`));
      console.log();

      // List step metadata
      console.log(chalk.bold("  Steps"));
      console.log(chalk.dim("  ─────────────────────────────────────────"));

      let stepFiles: string[];
      try {
        stepFiles = await readdir(join(absPath, "_meta", "steps"));
      } catch {
        stepFiles = [];
      }

      for (const file of stepFiles.sort()) {
        try {
          const content = await readFile(
            join(absPath, "_meta", "steps", file),
            "utf-8"
          );
          const step: StepResult = JSON.parse(content);
          const statusColor =
            step.status === "completed"
              ? chalk.green
              : step.status === "failed-continued"
                ? chalk.yellow
              : step.status === "failed"
                ? chalk.red
                : chalk.dim;
          const dur = `${(step.durationMs / 1000).toFixed(1)}s`;
          const cost = step.costUsd ? `$${step.costUsd.toFixed(4)}` : "";

          console.log(
            `  ${statusColor(step.status.padEnd(10))} ${step.stepId.padEnd(25)} ${dur.padStart(8)} ${cost.padStart(10)}`
          );
          if (step.error) {
            console.log(chalk.red(`    ${step.error}`));
          }
        } catch {
          console.log(chalk.dim(`  ${file} (unreadable)`));
        }
      }

      // List output files
      console.log();
      console.log(chalk.bold("  Output Files"));
      console.log(chalk.dim("  ─────────────────────────────────────────"));

      const allFiles = await listFilesRecursive(absPath);
      const outputFiles = allFiles.filter((f) => !f.startsWith("_meta/"));

      for (const file of outputFiles) {
        const fileStat = await stat(join(absPath, file));
        const size = formatBytes(fileStat.size);
        console.log(`  ${file.padEnd(35)} ${chalk.dim(size)}`);
      }
      console.log();
    });
}

async function listFilesRecursive(
  dir: string,
  prefix = ""
): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(join(dir, entry.name), relPath)));
    } else {
      files.push(relPath);
    }
  }

  return files;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
