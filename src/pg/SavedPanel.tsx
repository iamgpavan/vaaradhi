import { useRef, useState } from "react";
import { Bookmark, ChevronDown, ChevronRight, FolderInput, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { api, type SavedQuery } from "../api";
import type { Engine } from "../types";
import { SNIPPETS } from "./snippets";
import { keys } from "../platform";

interface Props {
  saved: SavedQuery[];
  engine: Engine;
  /** Replace the editor text with a saved query. */
  onOpen: (sql: string) => void;
  /** Insert at the cursor (snippets), undoable. */
  onInsert: (sql: string) => void;
  /** Something changed on disk: reload the list. */
  onChanged: () => void;
}

/** Saved queries grouped by folder, plus the engine's built-in snippets. */
export function SavedPanel({ saved, engine, onOpen, onInsert, onChanged }: Props) {
  const [closed, setClosed] = useState<Set<string>>(new Set(["\u0000snippets"]));
  const [editing, setEditing] = useState<{ id: string; field: "name" | "folder"; value: string }>();
  const [error, setError] = useState<string>();
  // Enter and blur both end an edit; only the first one saves.
  const done = useRef(false);
  const startEdit = (id: string, field: "name" | "folder", value: string) => {
    done.current = false;
    setEditing({ id, field, value });
  };
  const snippets = SNIPPETS[engine] ?? [];

  const groups = new Map<string, SavedQuery[]>();
  for (const s of saved) {
    const key = s.folder ?? "";
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  // Folders alphabetically, loose queries last.
  const order = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  const folders = order.filter((f) => f);

  const toggle = (key: string) =>
    setClosed((c) => {
      const next = new Set(c);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const commit = async (save = true) => {
    if (!editing || done.current) return;
    done.current = true;
    const s = saved.find((x) => x.id === editing.id);
    setEditing(undefined);
    if (!s || !save) return;
    const value = editing.value.trim();
    if (editing.field === "name" && (!value || value === s.name)) return;
    if (editing.field === "folder" && value === (s.folder ?? "")) return;
    try {
      await api.savedUpsert({ ...s, ...(editing.field === "name" ? { name: value } : { folder: value || null }) });
      setError(undefined);
    } catch (e) {
      setError((e as { message?: string }).message ?? "Could not save");
    }
    onChanged();
  };

  const header = (key: string, label: string, count: number, icon?: React.ReactNode) => (
    <button className="saved-folder" onClick={() => toggle(key)} aria-expanded={!closed.has(key)}>
      {closed.has(key) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
      {icon}
      <span>{label}</span>
      <span className="muted">{count}</span>
    </button>
  );

  return (
    <div className="history">
      <datalist id="saved-folders">
        {folders.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
      {error && <div className="status error small">{error}</div>}
      {saved.length === 0 && <div className="result-empty muted">No saved queries. Press {keys("⌘S")} in the editor to save one.</div>}
      {order.map((folder) => {
        const items = groups.get(folder)!;
        const key = `folder:${folder}`;
        return (
          <div key={key} className="saved-group">
            {folder && header(key, folder, items.length)}
            {!closed.has(key) &&
              items.map((s) => (
                <div key={s.id} className="history-item saved" onClick={() => onOpen(s.sql)} role="button" tabIndex={0}>
                  <Bookmark size={12} />
                  <div className="saved-body">
                    {editing?.id === s.id ? (
                      <input
                        autoFocus
                        className="saved-edit"
                        aria-label={editing.field === "name" ? "Query name" : "Folder"}
                        list={editing.field === "folder" ? "saved-folders" : undefined}
                        placeholder={editing.field === "folder" ? "Folder (empty for none)" : undefined}
                        value={editing.value}
                        maxLength={editing.field === "name" ? 120 : 60}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") void commit();
                          if (e.key === "Escape") void commit(false);
                        }}
                        onBlur={() => void commit()}
                      />
                    ) : (
                      <b>{s.name}</b>
                    )}
                    <code>{s.sql}</code>
                  </div>
                  <button
                    className="icon-btn sm"
                    aria-label="Rename saved query"
                    title="Rename"
                    onClick={(e) => (e.stopPropagation(), startEdit(s.id, "name", s.name))}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    className="icon-btn sm"
                    aria-label="Move to folder"
                    title="Move to folder…"
                    onClick={(e) => (e.stopPropagation(), startEdit(s.id, "folder", s.folder ?? ""))}
                  >
                    <FolderInput size={12} />
                  </button>
                  <button
                    className="icon-btn sm"
                    aria-label="Delete saved query"
                    onClick={async (e) => {
                      e.stopPropagation();
                      await api.savedDelete(s.id).catch(() => {});
                      onChanged();
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
          </div>
        );
      })}
      {snippets.length > 0 && (
        <div className="saved-group">
          {header("\u0000snippets", "Snippets", snippets.length, <Sparkles size={12} />)}
          {!closed.has("\u0000snippets") &&
            snippets.map((s) => (
              <div key={s.name} className="history-item saved snippet" onClick={() => onInsert(s.sql)} role="button" tabIndex={0} title="Insert at the cursor">
                <Plus size={12} />
                <div className="saved-body">
                  <b>{s.name}</b>
                  <code>{s.sql}</code>
                </div>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
