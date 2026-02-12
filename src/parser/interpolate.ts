/**
 * Template interpolation for ${{ }} expressions.
 *
 * Supports:
 * - ${{ inputs.customer_id }}
 * - ${{ item.title }}
 * - ${{ steps.o11y.output }}
 * - ${{ run_id }}
 * - ${{ timestamp }}
 */

export interface InterpolationContext {
  inputs: Record<string, string | number | boolean>;
  item?: Record<string, unknown>;
  loop?: {
    iteration: number;
    max_iterations: number;
  };
  aliases?: Record<string, Record<string, unknown>>;
  steps?: Record<string, { output: string; structured_output?: string }>;
  leaf_step_ids?: Set<string>;
  all_step_ids?: Set<string>;
  run_id: string;
  timestamp: string;
}

const TEMPLATE_RE = /\$\{\{\s*(.+?)\s*\}\}/g;

export function interpolate(
  template: string,
  ctx: InterpolationContext
): string {
  return template.replace(TEMPLATE_RE, (_match, expr: string) => {
    const value = resolveExpression(expr.trim(), ctx);
    if (value === undefined) {
      throw new Error(`Unresolved template expression: $\{{ ${expr} }}`);
    }
    return String(value);
  });
}

function resolveExpression(
  expr: string,
  ctx: InterpolationContext
): unknown {
  // Direct top-level variables
  if (expr === "run_id") return ctx.run_id;
  if (expr === "timestamp") return ctx.timestamp;

  // Dot-path traversal
  const parts = expr.split(".");
  const root = parts[0];
  const path = parts.slice(1);

  let value: unknown;

  switch (root) {
    case "inputs":
      value = ctx.inputs;
      break;
    case "item":
      value = ctx.item;
      break;
    case "loop":
      value = ctx.loop;
      break;
    case "steps":
      if (path.length === 0) {
        return undefined;
      }

      const stepId = path[0];
      if (ctx.all_step_ids?.has(stepId) && !ctx.leaf_step_ids?.has(stepId)) {
        return undefined;
      }

      value = ctx.steps?.[stepId];
      path.shift();
      break;
    default:
      value = ctx.aliases?.[root];
      if (value === undefined) {
        return undefined;
      }
  }

  for (const part of path) {
    if (value == null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[part];
  }

  return value;
}

/**
 * Check if a string contains any template expressions.
 */
export function hasTemplateExpressions(str: string): boolean {
  TEMPLATE_RE.lastIndex = 0;
  return TEMPLATE_RE.test(str);
}
