export interface StreamField {
  key: string;
  value: string;
  /** Parsed value when it is a JSON object or array, for tree rendering. */
  json?: Record<string, unknown>;
}

/** Redis stream entry fields arrive flat: [k1, v1, k2, v2, …]. */
export function streamFields(flat: string[]): StreamField[] {
  const out: StreamField[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const value = flat[i + 1] ?? "";
    out.push({ key: flat[i], value, json: parseStructured(value) });
  }
  return out;
}

function parseStructured(v: string): Record<string, unknown> | undefined {
  const t = v.trimStart();
  if (t[0] !== "{" && t[0] !== "[") return undefined;
  try {
    const parsed: unknown = JSON.parse(v);
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
