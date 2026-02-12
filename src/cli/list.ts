import { readdir, readFile } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import type { Command } from "commander";
import chalk from "chalk";
import { parse as parseYaml } from "yaml";

export function registerListCommand(program: Command): void {
  program
    .command("list [directory]")
    .description("List available workflow files")
    .action(async (directory?: string) => {
      const dir = resolve(directory ?? "workflows");

      let files: string[];
      try {
        files = await readdir(dir);
      } catch {
        console.error(chalk.red(`\n  Directory not found: ${dir}\n`));
        process.exit(1);
      }

      const yamlFiles = files.filter(
        (f) => extname(f) === ".yaml" || extname(f) === ".yml"
      );

      if (yamlFiles.length === 0) {
        console.log(chalk.dim("\n  No workflow files found.\n"));
        return;
      }

      console.log();
      console.log(chalk.bold("  Available Workflows"));
      console.log(chalk.dim("  ─────────────────────────────────────────"));
      console.log();

      for (const file of yamlFiles) {
        try {
          const content = await readFile(join(dir, file), "utf-8");
          const parsed = parseYaml(content);
          const name = parsed?.name ?? file;
          const desc = parsed?.description ?? "";

          console.log(`  ${chalk.bold(file)}`);
          console.log(`  ${chalk.dim(name)}`);
          if (desc) {
            console.log(`  ${chalk.dim(desc.trim().split("\n")[0])}`);
          }
          console.log();
        } catch {
          console.log(`  ${chalk.bold(file)} ${chalk.red("(parse error)")}`);
          console.log();
        }
      }
    });
}
