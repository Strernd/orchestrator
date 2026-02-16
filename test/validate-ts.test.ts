import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCLI } from "../src/cli/index.js";

describe("validate command (ts workflow)", () => {
  it("validates a TypeScript workflow module directly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orchestrator-validate-ts-test-"));
    const workflowPath = join(dir, "workflow.ts");
    const runTemplate = "${{ run_id }}";

    const source = [
      "export default {",
      "  validate() {",
      "    return { ok: true };",
      "  },",
      "  toYaml() {",
      "    return [",
      '      "name: TS Direct Validate",',
      '      "inputs: {}",',
      `      "workspace: ./.orchestrator-run/${runTemplate}",`,
      '      "steps:",',
      '      "  - id: write-output",',
      '      "    run: \\\"echo hi > $ORCHESTRATOR_OUTPUT\\\"",',
      '      "    output: result.txt",',
      '      ""',
      '    ].join("\\n");',
      "  }",
      "};",
      "",
    ].join("\n");

    await writeFile(workflowPath, source, "utf-8");

    const program = createCLI();
    await program.parseAsync([
      "node",
      "orchestrate",
      "validate",
      workflowPath,
    ]);
  });
});
