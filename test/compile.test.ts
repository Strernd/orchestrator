import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCLI } from "../src/cli/index.js";
import { compileWorkflowFileToYaml } from "../src/cli/compile.js";

describe("compile command", () => {
  it("compiles a TypeScript workflow module to YAML output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orchestrator-compile-test-"));
    const workflowPath = join(dir, "workflow.ts");
    const outPath = join(dir, "workflow.yaml");

    await writeFile(
      workflowPath,
      `
const built = {
  validate() {
    return { ok: true };
  },
  toYaml() {
    return [
      "name: Compiled Workflow",
      "steps:",
      "  - id: step-one",
      "    run: \\"echo hi > $ORCHESTRATOR_OUTPUT\\"",
      "    output: out.txt",
      ""
    ].join("\\n");
  }
};

export default built;
`,
      "utf-8"
    );

    const program = createCLI();
    await program.parseAsync([
      "node",
      "orchestrate",
      "compile",
      workflowPath,
      "--out",
      outPath,
    ]);

    const yaml = await readFile(outPath, "utf-8");
    expect(yaml).toContain("name: Compiled Workflow");
    expect(yaml).toContain("step-one");
  });

  it("fails compile helper when DSL validation fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orchestrator-compile-test-"));
    const workflowPath = join(dir, "invalid-workflow.ts");

    await writeFile(
      workflowPath,
      `
export default {
  validate() {
    return { ok: false, errors: ["missing steps"] };
  },
  toYaml() {
    return "name: Invalid\\nsteps: []\\n";
  }
};
`,
      "utf-8"
    );

    await expect(compileWorkflowFileToYaml(workflowPath)).rejects.toThrow(
      "DSL validation failed"
    );
  });
});
