import { Command } from "commander";
import { registerRunCommand } from "./run.js";
import { registerPlanCommand } from "./plan.js";
import { registerValidateCommand } from "./validate.js";
import { registerListCommand } from "./list.js";
import { registerHistoryCommand } from "./history.js";
import { registerInspectCommand } from "./inspect.js";
import { registerCompileCommand } from "./compile.js";

export function createCLI(): Command {
  const program = new Command();

  program
    .name("orchestrate")
    .description("Deterministic runner for RFC workflow definitions (Conformance: Level 3; optional observability profile unsupported)")
    .version("0.1.0");

  registerRunCommand(program);
  registerPlanCommand(program);
  registerValidateCommand(program);
  registerCompileCommand(program);
  registerListCommand(program);
  registerHistoryCommand(program);
  registerInspectCommand(program);

  return program;
}
