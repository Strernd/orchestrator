import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";

interface CachedValidator {
  validator?: ValidateFunction<unknown>;
  schemaError?: string;
}

const ajv = new Ajv({
  allErrors: true,
  strict: false,
});

const validatorCache = new WeakMap<Record<string, unknown>, CachedValidator>();
const identifierPattern = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

export function validateJsonSchema(value: unknown, schema: Record<string, unknown>): string[] {
  const cached = compileSchema(schema);
  if (cached.schemaError) {
    return [cached.schemaError];
  }

  const validator = cached.validator;
  if (!validator) {
    return ["$: invalid JSON Schema"];
  }

  const valid = validator(value);
  if (valid) {
    return [];
  }

  return formatErrors(validator.errors ?? []);
}

function compileSchema(schema: Record<string, unknown>): CachedValidator {
  const cached = validatorCache.get(schema);
  if (cached) {
    return cached;
  }

  try {
    const compiled = { validator: ajv.compile(schema) };
    validatorCache.set(schema, compiled);
    return compiled;
  } catch (err) {
    const failed = {
      schemaError: `$: invalid JSON Schema: ${(err as Error).message}`,
    };
    validatorCache.set(schema, failed);
    return failed;
  }
}

function formatErrors(errors: ErrorObject[]): string[] {
  return errors.map((error) => {
    const path = formatErrorPath(error);
    return `${path}: ${error.message ?? "validation failed"}`;
  });
}

function formatErrorPath(error: ErrorObject): string {
  let path = pointerToPath(error.instancePath);

  if (error.keyword === "required") {
    const missingProperty = (error.params as { missingProperty?: unknown }).missingProperty;
    if (typeof missingProperty === "string") {
      path = appendProperty(path, missingProperty);
    }
  }

  if (error.keyword === "additionalProperties") {
    const additionalProperty = (error.params as { additionalProperty?: unknown }).additionalProperty;
    if (typeof additionalProperty === "string") {
      path = appendProperty(path, additionalProperty);
    }
  }

  return path;
}

function pointerToPath(instancePath: string): string {
  if (!instancePath) {
    return "$";
  }

  const segments = instancePath
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));

  let path = "$";
  for (const segment of segments) {
    if (/^\d+$/.test(segment)) {
      path += `[${segment}]`;
      continue;
    }
    path = appendProperty(path, segment);
  }

  return path;
}

function appendProperty(path: string, property: string): string {
  if (identifierPattern.test(property)) {
    return `${path}.${property}`;
  }
  return `${path}[${JSON.stringify(property)}]`;
}
