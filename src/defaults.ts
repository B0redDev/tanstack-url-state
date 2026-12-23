// No zod, React or router import: the hooks read defaults without pulling any of them in.
// Mirrors the shapes the router's own `validateSearch` accepts; arktype schemas are functions.
type Schema = {
  "~standard"?: { validate(input: unknown): unknown };
  parse?: (input: unknown) => unknown;
  partial?: () => unknown;
};

const defaultsCache = new WeakMap<object, Record<string, unknown>>();

const ignore = () => {};

/** What the router would validate `{}` to; undefined when it reports issues, throws or is async. */
function validateEmpty(schema: Schema): unknown {
  try {
    let value: unknown;
    if ("~standard" in schema) {
      const result = schema["~standard"]!.validate({}) as { value?: unknown; issues?: unknown };
      if (result instanceof Promise) {
        result.catch(ignore);
        return undefined;
      }
      value = result.issues ? undefined : result.value;
    } else if ("parse" in schema) {
      value = schema.parse!({});
    } else if (typeof schema === "function") {
      value = (schema as (input: unknown) => unknown)({});
    }
    if (value instanceof Promise) {
      value.catch(ignore);
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

function emptySearch(schema: Schema): unknown {
  const value = validateEmpty(schema);
  if (value !== undefined || typeof schema.partial !== "function") {
    return value;
  }
  // A required key fails on `{}`; a partial copy reports just the keys that have a fallback.
  // zod's `partial()` throws on refined objects.
  try {
    return validateEmpty(schema.partial() as Schema);
  } catch {
    return undefined;
  }
}

/** Values a route search schema falls back to when a key is missing from the URL. */
export function searchDefaults(schema: unknown): Record<string, unknown> {
  if (schema === null || (typeof schema !== "object" && typeof schema !== "function")) {
    return {};
  }
  let defaults = defaultsCache.get(schema);
  if (!defaults) {
    const value = emptySearch(schema);
    defaults =
      typeof value === "object" && value !== null
        ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined))
        : {};
    defaultsCache.set(schema, defaults);
  }
  return defaults;
}
