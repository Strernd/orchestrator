import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createCLI } from "../src/cli/index.js";

describe("run command (ts workflow)", () => {
  it("runs a TypeScript workflow module directly without pre-compiling YAML", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orchestrator-run-ts-test-"));
    const workflowPath = join(dir, "workflow.ts");
    const runsDir = join(dir, "runs");
    const runTemplate = "${{ run_id }}";

    const source = [
      "export default {",
      "  validate() {",
      "    return { ok: true };",
      "  },",
      "  toYaml() {",
      "    return [",
      '      "name: TS Direct Run",',
      '      "inputs: {}",',
      `      "workspace: ${runsDir}/${runTemplate}",`,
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
      "run",
      workflowPath,
    ]);

    const runEntries = await readdir(runsDir);
    expect(runEntries.length).toBe(1);

    const runWorkspace = join(runsDir, runEntries[0]);
    await expect(readFile(join(runWorkspace, "result.txt"), "utf-8")).resolves.toContain("hi");
    await expect(readFile(join(runWorkspace, "_meta", "workflow.yaml"), "utf-8")).resolves.toContain(
      "name: TS Direct Run"
    );

    const runMetaRaw = await readFile(join(runWorkspace, "_meta", "run.json"), "utf-8");
    const runMeta = JSON.parse(runMetaRaw) as { workflowFile: string };
    expect(runMeta.workflowFile).toBe(resolve(workflowPath));
  });
});
