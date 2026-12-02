import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Search, Table2 } from "lucide-react";
import type { SessionClient } from "../session";
import { Kbd } from "../ui";
import { schemaFor } from "./schemaCache";

export interface QuickSource {
  /** Session key (database). */
  db: string;
  label: string;
  client: SessionClient;
}

interface Entry {
  db: string;
  label: string;
  schema: string;
  table: string;
}

/** Rank a match: name prefix beats name substring beats a scattered subsequence; -1 = no match. */
export function score(query: string, schema: string, table: string): number {
  const q = query.toLowerCase();
  const name = table.toLowerCase();
  const full = `${schema}.${table}`.toLowerCase();
  if (!q) return 1;
  if (name === q) return 1000;
  if (name.startsWith(q)) return 800 - name.length;
  if (name.includes(q)) return 600 - name.indexOf(q);
  if (full.includes(q)) return 400;
  let i = 0;
  for (const ch of full) if (ch === q[i]) i++;
  return i === q.length ? 200 - full.length : -1;
}

const LIMIT = 80;

/** ⌘P: jump to any table in the connected databases. */
export function QuickOpen({ sources, onPick, onClose }: { sources: QuickSource[]; onPick: (db: string, schema: string, table: string) => void; onClose: () => void }) {
  const [entries, setEntries] = useState<Entry[]>();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    Promise.all(sources.map((s) => schemaFor(s.client).then((ts) => ts.map((t) => ({ db: s.db, label: s.label, schema: t.schema, table: t.name }))))).then(
      (all) => live && setEntries(all.flat()),
    );
    return () => {
      live = false;
    };
    // Sources are read once per open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shown = useMemo(() => {
    const scored = (entries ?? []).map((e) => ({ e, s: score(query.trim(), e.schema, e.table) })).filter((x) => x.s >= 0);
    scored.sort((a, b) => b.s - a.s || a.e.table.localeCompare(b.e.table));
    return scored.slice(0, LIMIT).map((x) => x.e);
  }, [entries, query]);

  useEffect(() => {
    listRef.current?.querySelector(".cursor")?.scrollIntoView?.({ block: "nearest" });
  }, [cursor]);

  const pick = (e: Entry | undefined) => {
    if (!e) return;
    onClose();
    onPick(e.db, e.schema, e.table);
  };
  const manyDbs = new Set(sources.map((s) => s.db)).size > 1;

  return (
    <div className="overlay light" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Open table">
        <div className="palette-search">
          <Search size={14} />
          <input
            autoFocus
            value={query}
            placeholder="Open table…"
            spellCheck={false}
            onChange={(e) => (setQuery(e.target.value), setCursor(0))}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") (e.preventDefault(), setCursor((c) => Math.min(c + 1, shown.length - 1)));
              else if (e.key === "ArrowUp") (e.preventDefault(), setCursor((c) => Math.max(c - 1, 0)));
              else if (e.key === "Enter") pick(shown[cursor]);
            }}
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="palette-list" ref={listRef}>
          {!entries && (
            <div className="palette-msg">
              <Loader2 size={13} className="spin" /> Loading tables…
            </div>
          )}
          {shown.map((e, i) => (
            <button key={`${e.db}\u0000${e.schema}\u0000${e.table}`} className={`palette-item ${i === cursor ? "cursor" : ""}`} onMouseEnter={() => setCursor(i)} onClick={() => pick(e)}>
              <Table2 size={13} className="muted" />
              <span className="palette-name">
                {e.table}
                <span className="palette-sub"> {e.schema}</span>
              </span>
              {manyDbs && <span className="palette-meta">{e.label}</span>}
            </button>
          ))}
          {entries && !shown.length && <div className="palette-msg muted">{entries.length ? "No tables match" : "No tables in the connected databases"}</div>}
        </div>
        {sources.length > 0 && <div className="palette-foot">Searching {manyDbs ? `${sources.length} connected databases` : sources[0].label} · expand a database in the sidebar to include it</div>}
      </div>
    </div>
  );
}
