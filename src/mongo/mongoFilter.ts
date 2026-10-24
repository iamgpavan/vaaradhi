import type { AppliedFilters } from "../pg/FilterBar";

/** Field path → sampled BSON type names, most common first. */
export type FieldTypes = Record<string, string[]>;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Coerce a typed-in value to the field's sampled type, as extended JSON. */
export function typedValue(raw: string, types: string[] = []): unknown {
  const v = raw.trim();
  const t = types[0];
  if (v === "null") return null;
  if (t === "number" && v !== "" && !Number.isNaN(Number(v))) return Number(v);
  if (t === "bool" && (v === "true" || v === "false")) return v === "true";
  if (t === "objectId" && /^[0-9a-f]{24}$/i.test(v)) return { $oid: v };
  if (t === "date" && !Number.isNaN(Date.parse(v))) return { $date: new Date(v).toISOString() };
  return raw;
}

/** Translate the shared filter-bar model into a Mongo query document. */
export function toMongoFilter(applied: AppliedFilters, types: FieldTypes): Record<string, unknown> {
  const conds = applied.filters.map((f): Record<string, unknown> => {
    const ty = types[f.column];
    const val = () => typedValue(f.value ?? "", ty);
    const vals = () => (f.values ?? []).map((v) => typedValue(v, ty));
    switch (f.op) {
      case "eq":
        return { [f.column]: val() };
      case "ne":
        return { [f.column]: { $ne: val() } };
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        return { [f.column]: { [`$${f.op}`]: val() } };
      case "contains":
        return { [f.column]: { $regex: escapeRegex(f.value ?? ""), $options: "i" } };
      case "not_contains":
        return { [f.column]: { $not: { $regex: escapeRegex(f.value ?? ""), $options: "i" } } };
      case "starts_with":
        return { [f.column]: { $regex: `^${escapeRegex(f.value ?? "")}`, $options: "i" } };
      case "ends_with":
        return { [f.column]: { $regex: `${escapeRegex(f.value ?? "")}$`, $options: "i" } };
      case "in":
        return { [f.column]: { $in: vals() } };
      case "not_in":
        return { [f.column]: { $nin: vals() } };
      case "between": {
        const [lo, hi] = vals();
        return { [f.column]: { $gte: lo, $lte: hi } };
      }
      case "is_null":
        return { [f.column]: null };
      case "not_null":
        return { [f.column]: { $ne: null } };
    }
  });
  if (conds.length === 0) return {};
  if (conds.length === 1) return conds[0];
  return { [applied.any ? "$or" : "$and"]: conds };
}

/** Render a relaxed-extended-JSON value compactly for a grid cell. */
export function cellText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object") return String(v);
  const o = v as Record<string, unknown>;
  if (typeof o.$oid === "string") return o.$oid;
  if (o.$date !== undefined) return typeof o.$date === "string" ? o.$date : JSON.stringify(o.$date);
  if (o.$numberDecimal !== undefined) return String(o.$numberDecimal);
  if (o.$numberLong !== undefined) return String(o.$numberLong);
  return JSON.stringify(v);
}

/** Documents → grid columns (union of top-level keys, `_id` first) and rows. */
export function documentsToGrid(docs: Record<string, unknown>[]) {
  const seen = new Set<string>();
  for (const d of docs) for (const k of Object.keys(d)) seen.add(k);
  const columns = [...seen].sort((a, b) => (a === "_id" ? -1 : b === "_id" ? 1 : 0));
  return { columns: columns.map((name) => ({ name })), rows: docs.map((d) => columns.map((c) => cellText(d[c]))) };
}
