import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Database, Loader2, SquarePlus } from "lucide-react";
import { asApiError } from "../api";
import type { SessionClient } from "../session";
import { databaseLabel } from "../types";
import { Kbd } from "../ui";

interface DbEntry {
  name: string;
  current: boolean;
  keys?: number;
}

interface Props {
  client: SessionClient;
  current?: string;
  /** Only the visible tab listens for ⌘K. */
  active: boolean;
  onSwitched: (database: string) => void;
  onOpenInNewTab: (database: string) => void;
  /** If set, picking only reports the choice; the session itself is not switched. */
  onPick?: (database: string) => void | Promise<void>;
}

/** TablePlus-style database switcher (⌘K). */
export function DatabasePicker({ client, current, active, onSwitched, onOpenInNewTab, onPick }: Props) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<DbEntry[]>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const show = (name: string) => databaseLabel(client.engine, name);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.key === "k") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active]);

  const openInTab = (name: string) => {
    setOpen(false);
    onOpenInNewTab(name);
  };

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCursor(0);
    setError(undefined);
    client.call<DbEntry[]>({ op: "databases" })
      .then(setList)
      .catch((e) => setError(asApiError(e).message));
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open, client]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (list ?? []).filter((d) => !q || d.name.toLowerCase().includes(q) || show(d.name).toLowerCase().includes(q));
  }, [list, query, client.engine]);

  const pick = async (name: string) => {
    if (name === current) return setOpen(false);
    setBusy(name);
    setError(undefined);
    try {
      if (onPick) {
        await onPick(name);
      } else {
        const r = await client.call<{ database: string }>({ op: "useDatabase", name });
        onSwitched(r.database);
      }
      setOpen(false);
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setBusy(undefined);
    }
  };

  const label = current == null ? "Database" : show(current);

  return (
    <>
      <button className="db-btn" onClick={() => setOpen(true)} title="Switch database (⌘K)">
        <Database size={12} />
        <span>{label}</span>
        <ChevronDown size={12} />
      </button>
      {open && (
        <div className="overlay light" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
          <div className="palette" role="dialog" aria-label="Switch database">
            <div className="palette-search">
              <Database size={14} />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCursor(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setOpen(false);
                  else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setCursor((c) => Math.min(c + 1, shown.length - 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setCursor((c) => Math.max(c - 1, 0));
                  } else if (e.key === "Enter" && shown[cursor]) {
                    if (e.altKey || e.metaKey) openInTab(shown[cursor].name);
                    else pick(shown[cursor].name);
                  }
                }}
                placeholder="Switch database…"
                spellCheck={false}
              />
              <span className="palette-hint">↵ switch · ⌥↵ new tab</span>
              <Kbd>esc</Kbd>
            </div>
            <div className="palette-list">
              {!list && !error && (
                <div className="palette-msg">
                  <Loader2 size={13} className="spin" /> Loading databases…
                </div>
              )}
              {shown.map((d, i) => (
                <button
                  key={d.name}
                  className={`palette-item ${i === cursor ? "cursor" : ""}`}
                  onMouseEnter={() => setCursor(i)}
                  onClick={() => pick(d.name)}
                >
                  <Database size={13} className="muted" />
                  <span className="palette-name">{show(d.name)}</span>
                  {d.keys !== undefined && <span className="palette-meta">{d.keys ? `${d.keys.toLocaleString()} keys` : "empty"}</span>}
                  {busy === d.name ? <Loader2 size={13} className="spin" /> : d.name === current && <Check size={13} className="palette-check" />}
                  <span
                    role="button"
                    className="palette-newtab"
                    title="Open in new tab (⌥↵)"
                    onClick={(e) => {
                      e.stopPropagation();
                      openInTab(d.name);
                    }}
                  >
                    <SquarePlus size={13} />
                  </span>
                </button>
              ))}
              {list && shown.length === 0 && <div className="palette-msg muted">No databases match</div>}
              {error && <div className="palette-msg error">{error}</div>}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
