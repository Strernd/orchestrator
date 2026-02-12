import { createInterface } from "node:readline";
import type { ForEachStep, LeafStep, RunContext } from "../types.js";
import { isRunStep } from "../types.js";
import chalk from "chalk";

export type ApprovalResult = "approve" | "skip" | "abort";

export interface ApprovalContext {
  templateStepId: string;
  concreteStepId: string;
  forEachIndex?: number;
  loopIteration?: number;
}

/**
 * Prompt the user for approval before running a step.
 */
export async function requestApproval(
  step: LeafStep | ForEachStep,
  ctx: RunContext,
  preview: string,
  approvalCtx?: ApprovalContext
): Promise<ApprovalResult> {
  const resolvedCtx: ApprovalContext = approvalCtx ?? {
    templateStepId:
      ("template_id" in step ? step.template_id : undefined) ?? step.id,
    concreteStepId: step.id,
  };

  console.log();
  console.log(chalk.yellow("─".repeat(60)));
  console.log(chalk.yellow.bold("  Approval Required"));
  console.log(chalk.yellow("─".repeat(60)));
  console.log();
  console.log(`  ${chalk.bold("Step:")} ${formatApprovalIdentity(resolvedCtx)}`);
  if (resolvedCtx.concreteStepId !== resolvedCtx.templateStepId) {
    console.log(`  ${chalk.bold("Concrete:")} ${resolvedCtx.concreteStepId}`);
  }
  if (!isRunStep(step)) {
    console.log(
      `  ${chalk.bold("Model:")} ${step.model ?? ctx.defaults.model ?? "default"}`
    );
    console.log(
      `  ${chalk.bold("Budget:")} $${step.max_budget_usd ?? ctx.defaults.max_budget_usd ?? "∞"}`
    );
  }
  console.log(`  ${chalk.bold("Output:")} ${step.output}`);
  console.log();
  console.log(chalk.dim(`  ${isRunStep(step) ? "Command" : "Prompt"}:`));
  const previewText = preview.slice(0, 500);
  for (const line of previewText.split("\n")) {
    console.log(chalk.dim(`    ${line}`));
  }
  if (preview.length > 500) {
    console.log(chalk.dim(`    ... (${preview.length} chars total)`));
  }
  console.log();

  const answer = await ask(
    `  ${chalk.bold("[a]pprove")} / ${chalk.bold("[s]kip")} / ${chalk.bold("[q]uit")}: `
  );

  switch (answer.toLowerCase().trim()) {
    case "a":
    case "approve":
    case "y":
    case "yes":
    case "":
      return "approve";
    case "s":
    case "skip":
      return "skip";
    case "q":
    case "quit":
    case "abort":
      return "abort";
    default:
      return "approve";
  }
}

export function formatApprovalIdentity(ctx: ApprovalContext): string {
  const disambiguators: string[] = [];
  if (ctx.forEachIndex !== undefined) {
    disambiguators.push(`for_each.index=${ctx.forEachIndex}`);
  }
  if (ctx.loopIteration !== undefined) {
    disambiguators.push(`loop.iteration=${ctx.loopIteration}`);
  }
  if (disambiguators.length === 0) {
    return ctx.templateStepId;
  }
  return `${ctx.templateStepId} (${disambiguators.join(", ")})`;
}

function ask(prompt: string): Promise<string> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}
