/** Shapes shared by the Mongo workspace views. */
export type Doc = Record<string, unknown>;
export interface FindResult {
  documents: Doc[];
  total: number | null;
  elapsedMs: number;
}
export interface Schema {
  sampled: number;
  fields: { path: string; types: string[]; frequency: number }[];
}
export interface IndexInfo {
  name: string | null;
  keys: Doc;
  unique: boolean;
  sparse: boolean;
  ttlSeconds: number | null;
}

export type Target = { db: string; collection: string };
