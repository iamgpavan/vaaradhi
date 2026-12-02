// Staged document changes for a Mongo collection page. Nothing is written until
// Save; then `toMongoEdits` builds the `applyEdits` request: `_id`, top-level
// fields to set/unset, and the loaded values of those fields (compare-and-set).

export type Doc = Record<string, unknown>;

export interface MongoStaged {
  /** Loaded document index → top-level field changes. */
  updates: Record<number, { set: Doc; unset: string[] }>;
  /** Loaded document indexes marked for delete. */
  deletes: number[];
  /** New documents, newest first. */
  inserts: Doc[];
}

export type MongoEdit =
  | { kind: "update"; id: unknown; set: Doc; unset: string[]; expect: Doc; missing: string[] }
  | { kind: "delete"; id: unknown }
  | { kind: "insert"; doc: Doc };

export const EMPTY_MONGO: MongoStaged = { updates: {}, deletes: [], inserts: [] };

/** Structural equality for extended-JSON values (key order ignored). */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as Doc);
  const kb = Object.keys(b as Doc);
  return ka.length === kb.length && ka.every((k) => same((a as Doc)[k], (b as Doc)[k]));
}

export function changeCount(s: MongoStaged): number {
  return Object.keys(s.updates).length + s.deletes.length + s.inserts.length;
}

function withUpdate(s: MongoStaged, i: number, u: { set: Doc; unset: string[] }): MongoStaged {
  const updates = { ...s.updates };
  if (Object.keys(u.set).length || u.unset.length) updates[i] = u;
  else delete updates[i];
  return { ...s, updates };
}

/** Stage one field: a value, or `undefined` to remove the field. Back to the loaded value drops the change. */
export function stageField(s: MongoStaged, i: number, field: string, value: unknown, loaded: Doc): MongoStaged {
  const cur = s.updates[i] ?? { set: {}, unset: [] };
  const set = { ...cur.set };
  let unset = cur.unset.filter((f) => f !== field);
  delete set[field];
  if (value === undefined) {
    if (field in loaded) unset = [...unset, field];
  } else if (!(field in loaded) || !same(value, loaded[field])) set[field] = value;
  return withUpdate(s, i, { set, unset });
}

/** Stage a whole edited document as the difference from the loaded one (`_id` must not change). */
export function stageDocument(s: MongoStaged, i: number, next: Doc, loaded: Doc): MongoStaged {
  const set: Doc = {};
  for (const [k, v] of Object.entries(next)) if (k !== "_id" && (!(k in loaded) || !same(v, loaded[k]))) set[k] = v;
  const unset = Object.keys(loaded).filter((k) => k !== "_id" && !(k in next));
  return withUpdate(s, i, { set, unset });
}

export const toggleDelete = (s: MongoStaged, i: number): MongoStaged => ({
  ...s,
  deletes: s.deletes.includes(i) ? s.deletes.filter((x) => x !== i) : [...s.deletes, i],
});
export const addInsert = (s: MongoStaged, doc: Doc): MongoStaged => ({ ...s, inserts: [doc, ...s.inserts] });
export const setInsert = (s: MongoStaged, i: number, doc: Doc): MongoStaged => ({ ...s, inserts: s.inserts.map((d, j) => (j === i ? doc : d)) });
export const dropInsert = (s: MongoStaged, i: number): MongoStaged => ({ ...s, inserts: s.inserts.filter((_, j) => j !== i) });

/** A loaded document with its staged changes applied (for display). */
export function applied(doc: Doc, u?: { set: Doc; unset: string[] }): Doc {
  if (!u) return doc;
  const out: Doc = { ...doc, ...u.set };
  for (const k of u.unset) delete out[k];
  return out;
}

export function toMongoEdits(s: MongoStaged, docs: Doc[]): MongoEdit[] {
  const out: MongoEdit[] = [];
  for (const [k, u] of Object.entries(s.updates)) {
    const i = Number(k);
    if (s.deletes.includes(i)) continue;
    const loaded = docs[i];
    const changed = [...Object.keys(u.set), ...u.unset];
    const expect: Doc = {};
    const missing: string[] = [];
    for (const f of changed) {
      if (f in loaded) expect[f] = loaded[f];
      else missing.push(f);
    }
    out.push({ kind: "update", id: loaded._id, set: u.set, unset: u.unset, expect, missing });
  }
  for (const i of s.deletes) out.push({ kind: "delete", id: docs[i]._id });
  for (const doc of s.inserts) out.push({ kind: "insert", doc });
  return out;
}

const shell = (v: unknown) => JSON.stringify(v);

/** mongosh-style text for the review dialog. Display only. */
export function previewEdits(collection: string, edits: MongoEdit[]): string {
  const c = `db.${collection}`;
  return edits
    .map((e) => {
      if (e.kind === "delete") return `${c}.deleteOne({ _id: ${shell(e.id)} })`;
      if (e.kind === "insert") return `${c}.insertOne(${shell(e.doc)})`;
      const parts = [];
      if (Object.keys(e.set).length) parts.push(`$set: ${shell(e.set)}`);
      if (e.unset.length) parts.push(`$unset: ${shell(Object.fromEntries(e.unset.map((f) => [f, ""])))}`);
      return `${c}.updateOne({ _id: ${shell(e.id)} }, { ${parts.join(", ")} })`;
    })
    .join("\n");
}

export type Typed = { ok: true; value: unknown } | { ok: false; error: string };

/** Kind of a value that can be edited as one line of text. */
export function scalarKind(v: unknown): "string" | "number" | "bool" | "null" | "missing" | "date" | "oid" | "long" | "decimal" | undefined {
  if (v === undefined) return "missing";
  if (v === null) return "null";
  if (typeof v === "string") return "string";
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Doc;
    const keys = Object.keys(o);
    if (keys.length === 1) {
      if (typeof o.$oid === "string") return "oid";
      if (typeof o.$date === "string") return "date";
      if (typeof o.$numberLong === "string") return "long";
      if (typeof o.$numberDecimal === "string") return "decimal";
    }
  }
  return undefined;
}

/** Text typed into a cell → a value of the field's current type. */
export function typedFromText(text: string, loaded: unknown): Typed {
  const t = text.trim();
  switch (scalarKind(loaded)) {
    case "string":
      return { ok: true, value: text };
    case "number":
      return t !== "" && Number.isFinite(Number(t)) ? { ok: true, value: Number(t) } : { ok: false, error: "Not a number" };
    case "long":
      return /^-?\d+$/.test(t) ? { ok: true, value: { $numberLong: t } } : { ok: false, error: "Not a whole number" };
    case "decimal":
      return t !== "" && Number.isFinite(Number(t)) ? { ok: true, value: { $numberDecimal: t } } : { ok: false, error: "Not a number" };
    case "bool":
      return t === "true" || t === "false" ? { ok: true, value: t === "true" } : { ok: false, error: "Type true or false" };
    case "date":
      return !Number.isNaN(Date.parse(t)) ? { ok: true, value: { $date: /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00Z` : t } } : { ok: false, error: "Not a date" };
    case "oid":
      return /^[0-9a-f]{24}$/i.test(t) ? { ok: true, value: { $oid: t.toLowerCase() } } : { ok: false, error: "An ObjectId is 24 hex characters" };
    case "null":
    case "missing":
      // No type to keep: numbers, true/false and null are read as such, anything else is text.
      if (t === "null") return { ok: true, value: null };
      if (t === "true" || t === "false") return { ok: true, value: t === "true" };
      if (/^-?\d+(\.\d+)?$/.test(t) && t.length < 16) return { ok: true, value: Number(t) };
      return { ok: true, value: text };
    default:
      return { ok: false, error: "Edit objects and arrays with Edit document" };
  }
}
