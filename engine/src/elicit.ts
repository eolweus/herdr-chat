import type { Field } from "./items";

type Schema = Record<string, any>;

const choices = (s: Schema): Field["options"] => {
  if (Array.isArray(s.oneOf ?? s.anyOf)) return (s.oneOf ?? s.anyOf).filter((o: Schema) => o?.const !== undefined).map((o: Schema) => ({ value: String(o.const), label: String(o.title ?? o.const) }));
  if (Array.isArray(s.enum)) return s.enum.map((v: unknown, i: number) => ({ value: String(v), label: String(s.enumNames?.[i] ?? v) }));
  return undefined;
};

// MCP limits elicitation forms to a flat object of primitives, single choices and multi-choice arrays.
export function fieldsOf(schema: Schema | undefined): Field[] {
  const required = new Set<string>(Array.isArray(schema?.required) ? schema!.required : []);
  return Object.entries((schema?.properties ?? {}) as Record<string, Schema>).map(([key, s]) => {
    const base = { key, label: String(s.title ?? key), description: s.description, required: required.has(key), default: s.default };
    if (s.type === "array") return { ...base, type: "multi", options: choices(s.items ?? {}) ?? [], min: s.minItems, max: s.maxItems };
    const options = choices(s);
    if (options) return { ...base, type: "choice", options };
    if (s.type === "boolean") return { ...base, type: "boolean" };
    if (s.type === "number" || s.type === "integer") return { ...base, type: s.type, min: s.minimum, max: s.maximum };
    return { ...base, type: "string", format: s.format, min: s.minLength, max: s.maxLength };
  });
}

// The pane sends what was typed; numbers come back as numbers and blank optional fields are left out.
export function contentOf(fields: Field[], raw: Record<string, unknown>): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  for (const f of fields) {
    const v = raw[f.key];
    if (v === undefined || v === null || v === "") continue;
    if (f.type === "boolean") out[f.key] = v === true || v === "true";
    else if (f.type === "multi") out[f.key] = (Array.isArray(v) ? v : [v]).map(String);
    else if (f.type === "number" || f.type === "integer") {
      const n = Number(v);
      if (Number.isFinite(n)) out[f.key] = f.type === "integer" ? Math.trunc(n) : n;
    } else out[f.key] = String(v);
  }
  return out;
}
