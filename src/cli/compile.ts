import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { pathToFileURL } from "node:url";
import type { Command } from "commander";
import chalk from "chalk";

interface WorkflowYamlEmitter {
  toYaml: () => string;
  validate?: () =>
    | { ok: true }
    | { ok: false; errors: string[] }
    | Promise<{ ok: true } | { ok: false; errors: string[] }>;
}

export function registerCompileCommand(program: Command): void {
  program
    .command("compile <workflow>")
    .description("Compile a TypeScript DSL workflow file to YAML")
    .requiredOption("--out <file>", "Output YAML file path")
    .action(async (workflowPath: string, options: { out: string }) => {
      const absWorkflowPath = resolve(workflowPath);
      const absOutPath = resolve(options.out);

      try {
        const yaml = await compileWorkflowFileToYaml(absWorkflowPath);
        await mkdir(dirname(absOutPath), { recursive: true });
        await writeFile(absOutPath, yaml, "utf-8");

        console.log(chalk.green("\n  Workflow compiled successfully.\n"));
        console.log(`  Source: ${absWorkflowPath}`);
        console.log(`  Output: ${absOutPath}`);
        console.log();
      } catch (error) {
        console.error(chalk.red("\n  Compile failed:\n"));
        console.error(chalk.red(`    ${(error as Error).message}`));
        console.error();
        process.exit(1);
      }
    });
}

export async function compileWorkflowFileToYaml(
  workflowPath: string
): Promise<string> {
  const { moduleNamespace, cleanup } = await loadWorkflowModule(workflowPath);

  try {
    const emitter = await resolveWorkflowEmitter(moduleNamespace, workflowPath);
    if (emitter.validate) {
      const result = await emitter.validate();
      if (!result.ok) {
        throw new Error(
          `DSL validation failed:\n${result.errors.map((e) => `  - ${e}`).join("\n")}`
        );
      }
    }

    return emitter.toYaml();
  } finally {
    await cleanup();
  }
}

async function loadWorkflowModule(
  workflowPath: string
): Promise<{
  moduleNamespace: Record<string, unknown>;
  cleanup: () => Promise<void>;
}> {
  const ext = extname(workflowPath).toLowerCase();
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
    return loadTranspiledTypeScriptModule(workflowPath);
  }

  const moduleNamespace = await importFresh(workflowPath);
  return {
    moduleNamespace: moduleNamespace as Record<string, unknown>,
    cleanup: async () => undefined,
  };
}

async function loadTranspiledTypeScriptModule(
  workflowPath: string
): Promise<{
  moduleNamespace: Record<string, unknown>;
  cleanup: () => Promise<void>;
}> {
  const ts = await loadTypeScriptModule();
  const outDir = await createCompileOutDir(workflowPath);
  const compilerOptions = getCompilerOptions(ts, workflowPath, outDir);

  const program = ts.createProgram([workflowPath], compilerOptions);
  const emitResult = program.emit();
  const diagnostics = [
    ...ts.getPreEmitDiagnostics(program),
    ...emitResult.diagnostics,
  ].filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);

  if (diagnostics.length > 0 || emitResult.emitSkipped) {
    await rm(outDir, { recursive: true, force: true });
    const formatted = ts.formatDiagnosticsWithColorAndContext(
      diagnostics,
      {
        getCurrentDirectory: () => process.cwd(),
        getCanonicalFileName: (fileName) => fileName,
        getNewLine: () => "\n",
      }
    ).trim();
    throw new Error(
      formatted.length > 0
        ? formatted
        : "TypeScript emit was skipped."
    );
  }

  const commonSourceDirectory = findCommonSourceDirectory(program);
  const emittedEntryPath = resolveEmittedEntryPath(
    workflowPath,
    commonSourceDirectory,
    outDir
  );

  const moduleNamespace = await importFresh(emittedEntryPath);
  return {
    moduleNamespace: moduleNamespace as Record<string, unknown>,
    cleanup: async () => {
      await rm(outDir, { recursive: true, force: true });
    },
  };
}

async function createCompileOutDir(workflowPath: string): Promise<string> {
  try {
    return await mkdtemp(join(dirname(workflowPath), ".orchestrator-compile-"));
  } catch {
    return mkdtemp(join(tmpdir(), "orchestrator-compile-"));
  }
}

function resolveEmittedEntryPath(
  sourcePath: string,
  commonSourceDirectory: string,
  outDir: string
): string {
  const relativeSourcePath = relative(commonSourceDirectory, sourcePath);
  const extension = extname(sourcePath).toLowerCase();
  const emittedExtension = extension === ".mts"
    ? ".mjs"
    : extension === ".cts"
      ? ".cjs"
      : ".js";
  const emittedPath = relativeSourcePath.replace(
    /\.(?:ts|tsx|mts|cts)$/i,
    emittedExtension
  );
  return join(outDir, emittedPath);
}

function findCommonSourceDirectory(
  program: import("typescript").Program
): string {
  const sourceDirs = program
    .getSourceFiles()
    .filter((sourceFile) => !sourceFile.isDeclarationFile)
    .map((sourceFile) => dirname(sourceFile.fileName));

  if (sourceDirs.length === 0) {
    return dirname(program.getRootFileNames()[0] ?? process.cwd());
  }

  let commonDir = sourceDirs[0];
  for (const dir of sourceDirs.slice(1)) {
    while (!isSameOrSubPath(commonDir, dir)) {
      const parent = dirname(commonDir);
      if (parent === commonDir) {
        return commonDir;
      }
      commonDir = parent;
    }
  }

  return commonDir;
}

function isSameOrSubPath(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveWorkflowEmitter(
  moduleNamespace: Record<string, unknown>,
  workflowPath: string
): Promise<WorkflowYamlEmitter> {
  const candidates = collectExportCandidates(moduleNamespace);

  for (const candidate of candidates) {
    const resolved = await evaluateCandidate(candidate);
    if (isWorkflowYamlEmitter(resolved)) {
      return resolved;
    }
  }

  throw new Error(
    `No workflow builder export found in ${workflowPath}. Export a default value with toYaml()/validate(), or a zero-arg factory returning that value.`
  );
}

function collectExportCandidates(moduleNamespace: Record<string, unknown>): unknown[] {
  const exports: unknown[] = [];

  if ("default" in moduleNamespace) {
    exports.push(moduleNamespace.default);
  }

  if ("workflow" in moduleNamespace && moduleNamespace.workflow !== moduleNamespace.default) {
    exports.push(moduleNamespace.workflow);
  }

  for (const value of Object.values(moduleNamespace)) {
    if (!exports.includes(value)) {
      exports.push(value);
    }
  }

  return exports;
}

async function evaluateCandidate(value: unknown): Promise<unknown> {
  if (typeof value !== "function") {
    return value;
  }

  // Support `export default () => workflow(...)...` style authoring.
  if (value.length === 0) {
    return await Promise.resolve(value());
  }

  return undefined;
}

function isWorkflowYamlEmitter(value: unknown): value is WorkflowYamlEmitter {
  return (
    typeof value === "object"
    && value !== null
    && typeof (value as WorkflowYamlEmitter).toYaml === "function"
  );
}

async function importFresh(modulePath: string): Promise<unknown> {
  const moduleUrl = pathToFileURL(modulePath).href;
  return import(`${moduleUrl}?t=${Date.now()}`);
}

function getCompilerOptions(
  ts: TypeScriptModule,
  workflowPath: string,
  outDir: string
): import("typescript").CompilerOptions {
  const configPath = ts.findConfigFile(
    dirname(workflowPath),
    ts.sys.fileExists,
    "tsconfig.json"
  );

  let configOptions: import("typescript").CompilerOptions = {};
  if (configPath) {
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    if (config.error) {
      throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
    }

    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      dirname(configPath)
    );
    configOptions = parsed.options;
  }

  const {
    outDir: _outDir,
    declaration: _declaration,
    declarationMap: _declarationMap,
    emitDeclarationOnly: _emitDeclarationOnly,
    noEmit: _noEmit,
    sourceMap: _sourceMap,
    inlineSourceMap: _inlineSourceMap,
    rootDir: _rootDir,
    ...rest
  } = configOptions;

  return {
    ...rest,
    outDir,
    noEmit: false,
    declaration: false,
    declarationMap: false,
    emitDeclarationOnly: false,
    sourceMap: false,
    inlineSourceMap: false,
    noEmitOnError: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    rewriteRelativeImportExtensions: true,
  };
}

type TypeScriptModule = typeof import("typescript");

async function loadTypeScriptModule(): Promise<TypeScriptModule> {
  try {
    const tsImport = await import("typescript");
    return (tsImport as { default?: TypeScriptModule }).default
      ?? (tsImport as TypeScriptModule);
  } catch {
    throw new Error(
      "TypeScript is required for `orchestrate compile`. Install it in this environment (npm i -D typescript)."
    );
  }
}
