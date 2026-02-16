import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";

describe("dsl type misuse", () => {
  it("reports compile-time misuse diagnostics", () => {
    const fixturePath = join(process.cwd(), "test/fixtures/dsl-type-misuse.ts");

    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: ["node"],
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    };

    const program = ts.createProgram([fixturePath], compilerOptions);
    const diagnostics = ts.getPreEmitDiagnostics(program);

    const messages = diagnostics.map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
    );

    expect(messages.some((message) => message.includes("not assignable to parameter of type 'string'"))).toBe(true);
    expect(messages.some((message) => message.includes("Property 'run' is missing"))).toBe(true);
    expect(messages.some((message) => message.includes("'prompt' does not exist in type 'RunStepOptions'"))).toBe(true);
    expect(messages.some((message) => message.includes("Type 'StepDefinition' is not assignable to type 'LeafStep'"))).toBe(true);
  });
});
