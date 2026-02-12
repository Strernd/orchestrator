import { runInNewContext } from "node:vm";

export function evaluateCondition(
  expression: string,
  context: Record<string, unknown>
): boolean {
  const transformed = transformExpression(expression);
  const result = runInNewContext(transformed, {
    __get: (path: string) => getPathValue(context, path),
  }, {
    timeout: 1000,
  });

  return Boolean(result);
}

function transformExpression(expression: string): string {
  const tokens: string[] = [];
  let index = 0;

  while (index < expression.length) {
    const remaining = expression.slice(index);

    const whitespace = remaining.match(/^\s+/);
    if (whitespace) {
      tokens.push(whitespace[0]);
      index += whitespace[0].length;
      continue;
    }

    const stringLiteral = remaining.match(/^"(?:[^"\\]|\\.)*"|^'(?:[^'\\]|\\.)*'/);
    if (stringLiteral) {
      tokens.push(stringLiteral[0]);
      index += stringLiteral[0].length;
      continue;
    }

    const operator = remaining.match(/^(===|!==|>=|<=|\|\||&&|>|<|!|\(|\))/);
    if (operator) {
      tokens.push(operator[0]);
      index += operator[0].length;
      continue;
    }

    const numberLiteral = remaining.match(/^-?\d+(?:\.\d+)?/);
    if (numberLiteral) {
      tokens.push(numberLiteral[0]);
      index += numberLiteral[0].length;
      continue;
    }

    const identifier = remaining.match(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/);
    if (identifier) {
      const value = identifier[0];
      if (value === "true" || value === "false" || value === "null") {
        tokens.push(value);
      } else {
        tokens.push(`__get("${value}")`);
      }
      index += value.length;
      continue;
    }

    throw new Error(`Invalid token in condition near: "${remaining.slice(0, 20)}"`);
  }

  return tokens.join("");
}

function getPathValue(context: Record<string, unknown>, path: string): unknown {
  const segments = path.split(".");
  let current: unknown = context;

  for (const segment of segments) {
    if (current == null || typeof current !== "object") {
      return null;
    }
    current = (current as Record<string, unknown>)[segment];
  }

  return current === undefined ? null : current;
}
