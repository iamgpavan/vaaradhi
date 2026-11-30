import { fmtBytes } from "../format";

export const num = (v: string) => (v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

function duration(secs: number) {
  if (secs < 60) return `${secs.toFixed(secs < 10 && secs % 1 ? 1 : 0)} s`;
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min ${Math.floor(secs % 60)} s`;
}
export const micros = (us: number) => (us < 1000 ? `${us.toFixed(us < 10 ? 2 : 1)} µs` : us < 1e6 ? `${(us / 1000).toFixed(1)} ms` : `${(us / 1e6).toFixed(2)} s`);

/** A human reading of a raw value, when one helps. */
export function humanize(key: string, value: string, siblings: Record<string, string>): string | undefined {
  const n = num(value);
  if (n === undefined) return undefined;
  if (key.endsWith("_human") || `${key}_human` in siblings) return undefined;
  if (/_in_seconds$|_sec$|^uptime$/.test(key)) return duration(n);
  if (/_usec$/.test(key)) return micros(n);
  if (/_ms$|_msec$/.test(key)) return duration(n / 1000);
  // Unix timestamps (seconds), e.g. rdb_last_save_time.
  if (/_time$|_timestamp$/.test(key) && n > 1e9 && n < 1e10) return new Date(n * 1000).toLocaleString();
  if (/bytes|memory|_size$|_rss$|_buffer/.test(key) && n >= 1024) return fmtBytes(n);
  return undefined;
}

/** `calls=4,usec=1102` → { calls: "4", usec: "1102" }. */
export function unpack(v: string): Record<string, string> {
  return Object.fromEntries(v.split(",").map((p) => p.split("=") as [string, string]).filter((p) => p.length === 2));
}

/** "10 ms" / "500 µs" for a slowlog-log-slower-than value in microseconds. */
export function slowThreshold(micros: number | null | undefined): string {
  if (micros == null) return "the server’s slowlog-log-slower-than setting (not readable here)";
  if (micros < 0) return "nothing (slow log disabled)";
  if (micros === 0) return "0 µs (every command is logged)";
  return micros >= 1000 ? `${+(micros / 1000).toFixed(2)} ms` : `${micros} µs`;
}
