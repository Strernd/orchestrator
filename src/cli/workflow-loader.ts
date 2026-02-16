import { extname } from "node:path";
import { parseWorkflowFile, parseWorkflowString } from "../parser/parse.js";
import type { ParseResult } from "../parser/parse.js";
import { compileWorkflowFileToYaml } from "./compile.js";

const YAML_EXTENSIONS = new Set([".yaml", ".yml"]);

export interface LoadedWorkflowResult extends ParseResult {
  compiledYaml?: string;
}

export async function loadWorkflowDefinition(
  workflowPath: string
): Promise<LoadedWorkflowResult> {
  const extension = extname(workflowPath).toLowerCase();

  if (YAML_EXTENSIONS.has(extension)) {
    return parseWorkflowFile(workflowPath);
  }

  const compiledYaml = await compileWorkflowFileToYaml(workflowPath);
  const parsed = parseWorkflowString(compiledYaml);
  return {
    ...parsed,
    compiledYaml,
  };
}
