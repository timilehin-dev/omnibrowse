export type PropertySchema = {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description: string;
  enum?: string[];
  items?: PropertySchema;
  minimum?: number;
  maximum?: number;
  default?: unknown;
};

export type ObjectSchema = {
  type: "object";
  properties: Record<string, PropertySchema>;
  required?: string[];
  additionalProperties?: boolean;
};

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

function coerce(prop: PropertySchema, raw: unknown): unknown {
  if (prop.type === "number" || prop.type === "integer") {
    if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
    return raw;
  }
  if (prop.type === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    return raw;
  }
  if (prop.type === "array" && typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return raw.split(",").map((item) => item.trim());
    }
  }
  return raw;
}

function typeMatches(prop: PropertySchema, value: unknown): boolean {
  switch (prop.type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

export function validateArgs(schema: ObjectSchema, raw: unknown): ValidationResult {
  if (raw === null || raw === undefined) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Arguments must be a JSON object." };
  }

  const input = raw as Record<string, unknown>;
  const value: Record<string, unknown> = {};
  const problems: string[] = [];

  for (const key of schema.required ?? []) {
    if (!(key in input) || input[key] === null || input[key] === undefined) {
      problems.push(`missing required "${key}"`);
    }
  }

  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!(key in input) || input[key] === null || input[key] === undefined) {
      if (prop.default !== undefined) value[key] = prop.default;
      continue;
    }
    const coerced = coerce(prop, input[key]);
    if (!typeMatches(prop, coerced)) {
      problems.push(`"${key}" must be a ${prop.type}, received ${typeof coerced}`);
      continue;
    }
    if (prop.enum && typeof coerced === "string" && !prop.enum.includes(coerced)) {
      problems.push(`"${key}" must be one of: ${prop.enum.join(", ")}`);
      continue;
    }
    if (typeof coerced === "number") {
      if (prop.minimum !== undefined && coerced < prop.minimum) {
        problems.push(`"${key}" must be >= ${prop.minimum}`);
        continue;
      }
      if (prop.maximum !== undefined && coerced > prop.maximum) {
        problems.push(`"${key}" must be <= ${prop.maximum}`);
        continue;
      }
    }
    if (prop.type === "array" && prop.items) {
      const items = coerced as unknown[];
      const itemSchema = prop.items;
      const badIndex = items.findIndex((item) => !typeMatches(itemSchema, item));
      if (badIndex >= 0) {
        problems.push(`"${key}[${badIndex}]" must be a ${itemSchema.type}`);
        continue;
      }
    }
    value[key] = coerced;
  }

  if (problems.length > 0) {
    return { ok: false, error: `Invalid arguments: ${problems.join("; ")}.` };
  }
  return { ok: true, value };
}

export function schemaToPrompt(name: string, description: string, schema: ObjectSchema): string {
  const props = Object.entries(schema.properties).map(([key, prop]) => {
    const required = schema.required?.includes(key) ? "" : "?";
    const options = prop.enum ? ` one of ${prop.enum.join("|")}` : "";
    return `${key}${required}: ${prop.type}${options} — ${prop.description}`;
  });
  return `- ${name}(${props.join("; ")}) — ${description}`;
}
