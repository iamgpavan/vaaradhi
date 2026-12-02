// Point-and-click Redis edits. Each action is saved right away as one atomic,
// compare-and-set change on the backend (`redisEdit`, see redis_edits.rs).

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Clock, MoreHorizontal, Pencil, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { ContextMenu } from "../ContextMenu";
import { asApiError } from "../api";
import { looksClipped } from "../grid/edits";
import { parseQuery } from "../mongo/relaxed";
import type { SessionClient } from "../session";
import { useConfirm } from "../useConfirm";
import { CopyButton } from "../CopyButton";

export type RedisAction = { action: string } & Record<string, unknown>;

/** Values the UI only has as shortened or lossy text can't be edited safely. */
export const editableText = (v: unknown): v is string => typeof v === "string" && !looksClipped(v) && !v.includes("�");

/** Run one edit on a key; reports errors inline. */
export function useRedisEdit(client: SessionClient, key: string, onDone: (result: Record<string, unknown>) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (a: RedisAction, target = key): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    try {
      onDone(await client.call<Record<string, unknown>>({ op: "redisEdit", key: target, ...a }));
      return true;
    } catch (e) {
      setError(asApiError(e).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error, setError };
}

/** Small inline form: inputs plus Save/Cancel; Enter saves, Escape cancels. */
function InlineForm({ children, onSave, onCancel, busy, saveLabel = "Save" }: { children: ReactNode; onSave: () => void; onCancel?: () => void; busy: boolean; saveLabel?: string }) {
  return (
    <form
      className="rx-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      onKeyDown={(e) => e.key === "Escape" && onCancel?.()}
    >
      {children}
      <button className="btn primary sm" disabled={busy} aria-label={saveLabel}>
        <Check size={12} /> {saveLabel}
      </button>
      {onCancel && (
        <button type="button" className="btn ghost sm" onClick={onCancel} aria-label="Cancel">
          <X size={12} />
        </button>
      )}
    </form>
  );
}

const Input = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input className="rx-input mono" spellCheck={false} {...p} />;

/** TTL, rename and delete in the key header. */
export function KeyActions({ client, keyName, ttl, onChanged, onRenamed, onDeleted }: {
  client: SessionClient;
  keyName: string;
  ttl: number;
  onChanged: () => void;
  onRenamed: (to: string) => void;
  onDeleted: () => void;
}) {
  const { confirm, dialog } = useConfirm();
  const [mode, setMode] = useState<"ttl" | "rename">();
  const [text, setText] = useState("");
  const { run, busy, error, setError } = useRedisEdit(client, keyName, () => {});
  const close = () => (setMode(undefined), setError(undefined));

  const saveTtl = async () => {
    const t = text.trim();
    const secs = Number(t);
    if (t && (!Number.isFinite(secs) || secs <= 0)) return setError("TTL is a number of seconds, or empty for no expiry");
    if (await run({ action: "expire", ttlMs: t ? Math.round(secs * 1000) : null })) (close(), onChanged());
  };
  const saveRename = async () => {
    const to = text.trim();
    if (!to || to === keyName) return close();
    if (!(await confirm({ title: "Rename key", message: `Rename “${keyName}” to “${to}”? Code that uses the old name will no longer find it.`, action: "Rename" }))) return;
    if (await run({ action: "rename", to })) (close(), onRenamed(to));
  };
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const [deleting, setDeleting] = useState(false);
  const del = async () => {
    if (await run({ action: "delete" })) (setDeleting(false), onDeleted());
  };

  return (
    <>
      {dialog}
      {mode ? (
        <InlineForm busy={busy} onSave={mode === "ttl" ? saveTtl : saveRename} onCancel={close} saveLabel={mode === "ttl" ? "Set TTL" : "Rename"}>
          <Input
            autoFocus
            aria-label={mode === "ttl" ? "TTL in seconds" : "New key name"}
            value={text}
            placeholder={mode === "ttl" ? "seconds (empty = no expiry)" : "new name"}
            onChange={(e) => setText(e.target.value)}
          />
        </InlineForm>
      ) : (
        <>
          <button className="btn ghost sm" onClick={() => (setMode("ttl"), setText(ttl > 0 ? String(Math.round(ttl / 1000)) : ""))} title="Change or remove the expiry" aria-label="TTL">
            <Clock size={12} /> TTL
          </button>
          <button className="btn ghost sm" onClick={() => (setMode("rename"), setText(keyName))} title="Rename (never over an existing key)">
            <Pencil size={12} /> Rename
          </button>
          <button
            className="icon-btn sm"
            aria-label="More key actions"
            title="More"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right - 200, y: r.bottom + 4 });
            }}
          >
            <MoreHorizontal size={14} />
          </button>
        </>
      )}
      {error && <span className="rx-err">{error}</span>}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={[{ label: "Delete key…", danger: true, onSelect: () => setDeleting(true) }]} onClose={() => setMenu(undefined)} />}
      {deleting && <TypeToDelete keyName={keyName} busy={busy} error={error} onConfirm={del} onCancel={() => (setDeleting(false), setError(undefined))} />}
    </>
  );
}

/** Deleting a whole key needs its name typed back, so a stray click or Enter can't do it. */
function TypeToDelete({ keyName, busy, error, onConfirm, onCancel }: { keyName: string; busy: boolean; error?: string; onConfirm: () => void; onCancel: () => void }) {
  const [typed, setTyped] = useState("");
  const match = typed === keyName;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="confirm" role="alertdialog" aria-labelledby="del-title">
        <div className="confirm-head">
          <TriangleAlert size={18} />
          <h3 id="del-title">Delete key</h3>
        </div>
        <p>
          This removes <b className="mono">{keyName}</b> and everything in it. It can't be undone.
        </p>
        <p className="muted small">Type the key name to confirm:</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (match) onConfirm();
          }}
        >
          <input className="rx-input mono del-input" autoFocus aria-label="Type the key name" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={keyName} spellCheck={false} autoComplete="off" />
          {error && <p className="rx-err">{error}</p>}
          <div className="confirm-actions">
            <button type="button" className="btn" onClick={onCancel}>
              Cancel
            </button>
            <button className="btn danger-solid" disabled={!match || busy}>
              Delete key
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** String value with an Edit button. */
export function StringEdit({ client, keyName, value, size, onChanged, children }: { client: SessionClient; keyName: string; value: string; size: number | null; onChanged: () => void; children?: ReactNode }) {
  const whole = editableText(value) && (size == null || size <= 262144);
  const [text, setText] = useState<string>();
  const ref = useRef<HTMLTextAreaElement>(null);
  const { run, busy, error } = useRedisEdit(client, keyName, () => {});
  useEffect(() => {
    if (text !== undefined) ref.current?.focus();
  }, [text !== undefined]); // eslint-disable-line react-hooks/exhaustive-deps
  if (text === undefined)
    return (
      <>
        <div className="rx-bar">
          {whole ? (
            <button className="btn sm" onClick={() => setText(value)}>
              <Pencil size={12} /> Edit value
            </button>
          ) : (
            <span className="muted small">Only part of this value is shown (or it isn't text), so it can't be edited here.</span>
          )}
          <span className="spacer" />
          <CopyButton text={value} label="Copy" className="btn ghost sm" />
        </div>
        {children}
      </>
    );
  return (
    <div className="rx-string">
      <textarea ref={ref} className="rx-textarea mono" aria-label="Value" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
      <div className="rx-bar">
        {error && <span className="rx-err">{error}</span>}
        <span className="spacer" />
        <button className="btn ghost sm" onClick={() => setText(undefined)}>
          Cancel
        </button>
        <button className="btn primary sm" disabled={busy} onClick={async () => (await run({ action: "setString", value: text, expect: value })) && (setText(undefined), onChanged())}>
          Save
        </button>
      </div>
    </div>
  );
}

type Row = { a: string; b?: string; index: number };

/** Hash, sorted set, list and set rows with edit/delete and an add form. */
export function CollectionEdit({ client, keyName, type, value, onChanged }: { client: SessionClient; keyName: string; type: string; value: unknown; onChanged: () => void }) {
  const { confirm, dialog } = useConfirm();
  const { run, busy, error } = useRedisEdit(client, keyName, () => {});
  const [editing, setEditing] = useState<{ index: number; a: string; b: string }>();
  const [add, setAdd] = useState({ a: "", b: "" });
  const pairs = type === "hash" || type === "zset";
  const rows: Row[] = pairs
    ? ((value as [string, string][]) ?? []).map(([a, b], index) => ({ a, b, index }))
    : ((value as string[]) ?? []).map((a, index) => ({ a, index }));
  const done = (ok: boolean) => ok && (setEditing(undefined), onChanged());
  const heads = type === "hash" ? ["Field", "Value"] : type === "zset" ? ["Member", "Score"] : type === "list" ? ["Index", "Value"] : ["#", "Member"];

  const save = async (r: Row) => {
    if (!editing) return;
    if (type === "hash") return done(await run({ action: "hashSet", field: r.a, value: editing.b, expect: r.b }));
    if (type === "zset") return done(await run({ action: "zsetScore", member: r.a, score: editing.b, expect: r.b }));
    if (type === "list") return done(await run({ action: "listSet", index: r.index, value: editing.a, expect: r.a }));
    return done(await run({ action: "setReplace", from: r.a, to: editing.a }));
  };
  const remove = async (r: Row) => {
    const what = type === "hash" ? `field “${r.a}”` : type === "list" ? `item ${r.index}` : `member “${r.a}”`;
    if (!(await confirm({ title: "Remove", message: `Remove ${what} from ${keyName}?`, action: "Remove" }))) return;
    const a: RedisAction =
      type === "hash"
        ? { action: "hashDel", field: r.a, expect: r.b }
        : type === "zset"
          ? { action: "zsetRemove", member: r.a }
          : type === "list"
            ? { action: "listRemove", index: r.index, expect: r.a }
            : { action: "setRemove", member: r.a };
    done(await run(a));
  };
  const addOne = async (head = false) => {
    const a: RedisAction =
      type === "hash"
        ? { action: "hashSet", field: add.a, value: add.b, expect: null }
        : type === "zset"
          ? { action: "zsetAdd", member: add.a, score: add.b }
          : type === "list"
            ? { action: "listPush", value: add.a, head }
            : { action: "setAdd", member: add.a };
    if (!add.a && type !== "list") return;
    if (await run(a)) (setAdd({ a: "", b: "" }), onChanged());
  };
  const canTouch = (r: Row) => editableText(r.a) && (r.b === undefined || editableText(r.b));

  return (
    <>
      {dialog}
      <div className="rx-bar">
        <InlineForm busy={busy} onSave={() => addOne(false)} saveLabel={type === "list" ? "Add to end" : "Add"}>
          <Input
            aria-label={type === "hash" ? "New field" : type === "list" ? "New item" : "New member"}
            placeholder={type === "hash" ? "field" : type === "list" ? "value" : "member"}
            value={add.a}
            onChange={(e) => setAdd({ ...add, a: e.target.value })}
          />
          {pairs && <Input aria-label={type === "hash" ? "New value" : "New score"} placeholder={type === "hash" ? "value" : "score"} value={add.b} onChange={(e) => setAdd({ ...add, b: e.target.value })} />}
        </InlineForm>
        {type === "list" && (
          <button className="btn ghost sm" disabled={busy} onClick={() => addOne(true)}>
            <Plus size={12} /> Add to start
          </button>
        )}
        {error && <span className="rx-err">{error}</span>}
      </div>
      <div className="kv-card">
      <table className="grid kv">
        <thead>
          <tr>
            <th className={pairs ? undefined : "rownum"}>{heads[0]}</th>
            <th>{heads[1]}</th>
            <th className="rx-act" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const on = editing?.index === r.index;
            return (
              <tr key={r.index} className={on ? "rx-editing" : undefined}>
                <td className={pairs ? undefined : "rownum"}>{pairs ? r.a : r.index}</td>
                <td>
                  {on ? (
                    <InlineForm busy={busy} onSave={() => save(r)} onCancel={() => setEditing(undefined)}>
                      <Input autoFocus aria-label="Edit value" value={pairs ? editing.b : editing.a} onChange={(e) => setEditing(pairs ? { ...editing, b: e.target.value } : { ...editing, a: e.target.value })} />
                    </InlineForm>
                  ) : pairs ? (
                    r.b
                  ) : (
                    r.a
                  )}
                </td>
                <td className="rx-act">
                  {!on && canTouch(r) && (
                    <>
                      <button className="icon-btn sm" aria-label="Edit" title="Edit" onClick={() => setEditing({ index: r.index, a: r.a, b: r.b ?? "" })}>
                        <Pencil size={11} />
                      </button>
                      <button className="icon-btn sm" aria-label="Remove" title="Remove" onClick={() => remove(r)}>
                        <Trash2 size={11} />
                      </button>
                    </>
                  )}
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && (
            <tr>
              <td colSpan={3} className="muted kv-empty">
                Empty
              </td>
            </tr>
          )}
        </tbody>
      </table>
      </div>
    </>
  );
}

/** Stream: add an entry from a JSON object of fields. */
export function StreamAdd({ client, keyName, onChanged }: { client: SessionClient; keyName: string; onChanged: () => void }) {
  const [text, setText] = useState("");
  const { run, busy, error, setError } = useRedisEdit(client, keyName, () => {});
  const save = async () => {
    const p = parseQuery(text);
    if (!p.ok || !Object.keys(p.value).length) return setError(p.ok ? "Add at least one field" : p.error);
    const fields = Object.entries(p.value).flatMap(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
    if (await run({ action: "streamAdd", fields })) (setText(""), onChanged());
  };
  return (
    <div className="rx-bar end">
      {error && <span className="rx-err">{error}</span>}
      <span className="spacer" />
      <InlineForm busy={busy} onSave={save} saveLabel="Add entry">
        <Input aria-label="New entry" placeholder="{ event: 'signup', user: 42 }" value={text} onChange={(e) => setText(e.target.value)} style={{ minWidth: 320 }} />
      </InlineForm>
    </div>
  );
}

/** New key: name, type and first value. */
export function NewKey({ client, onCreated, onClose }: { client: SessionClient; onCreated: (key: string) => void; onClose: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("string");
  const [text, setText] = useState("");
  const { run, busy, error, setError } = useRedisEdit(client, name, () => {});
  const hint: Record<string, string> = {
    string: "value",
    hash: "{ field: 'value', other: 'value' }",
    list: "one item per line",
    set: "one member per line",
    zset: "{ member: 1, other: 2.5 }",
    stream: "{ field: 'value' }",
  };
  const save = async () => {
    if (!name.trim()) return setError("Name the key");
    let values: string[];
    if (kind === "string") values = [text];
    else if (kind === "list" || kind === "set") values = text.split("\n").filter((l) => l.length);
    else {
      const p = parseQuery(text);
      if (!p.ok) return setError(p.error);
      const entries = Object.entries(p.value);
      values = kind === "zset" ? entries.flatMap(([m, s]) => [String(s), m]) : entries.flatMap(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
    }
    if (await run({ action: "create", kind, values }, name.trim())) (onCreated(name.trim()), onClose());
  };
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="doc-editor rx-new" role="dialog" aria-label="New key">
        <header className="doc-editor-head">
          <Plus size={14} />
          <h3>New key</h3>
        </header>
        <div className="rx-new-body">
          <label>
            <span>Name</span>
            <Input autoFocus aria-label="Key name" value={name} onChange={(e) => setName(e.target.value)} placeholder="user:42" />
          </label>
          <label>
            <span>Type</span>
            <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Key type">
              {Object.keys(hint).map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <textarea className="doc-editor-text" aria-label="First value" placeholder={hint[kind]} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
        </div>
        <footer className="doc-editor-foot">
          {error ? <span className="doc-editor-err">{error}</span> : <span className="muted small">Saved right away; never replaces an existing key.</span>}
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={busy}>
            Create
          </button>
        </footer>
      </div>
    </div>
  );
}
