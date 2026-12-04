import { Play, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { Engine } from "../types";
import { Kbd } from "../ui";
import { label } from "./params";
import { mod } from "../platform";

interface Props {
  names: string[];
  engine: Engine;
  values: Record<string, string | null>;
  running: boolean;
  onChange: (v: Record<string, string | null>) => void;
  onRun: () => void;
  onClose: () => void;
}

/** One input per placeholder; values are sent bound (never pasted into the SQL by the UI). */
export function ParamBar({ names, engine, values, running, onChange, onRun, onClose }: Props) {
  const first = useRef<HTMLInputElement>(null);
  const key = names.join("\u0000");
  useEffect(() => first.current?.focus(), [key]);

  const set = (name: string, value: string | null) => onChange({ ...values, [name]: value });
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Enter" && (mod(e) || !e.shiftKey)) {
      e.preventDefault();
      if (!running) onRun();
    }
  };

  return (
    <div className="param-bar" role="group" aria-label="Query parameters" onKeyDown={onKeyDown}>
      <span className="param-title">Parameters</span>
      {names.map((name, i) => {
        const v = name in values ? values[name] : "";
        const isNull = v === null;
        return (
          <label key={name} className={`param${isNull ? " null" : ""}`}>
            <span className="mono">{label(name, engine)}</span>
            <input
              ref={i === 0 ? first : undefined}
              className="mono"
              value={v ?? ""}
              placeholder={isNull ? "NULL" : "value"}
              disabled={isNull}
              aria-label={label(name, engine)}
              onChange={(e) => set(name, e.target.value)}
              spellCheck={false}
            />
            <button
              type="button"
              className={`param-null${isNull ? " on" : ""}`}
              aria-pressed={isNull}
              title="Send NULL"
              onClick={() => set(name, isNull ? "" : null)}
            >
              NULL
            </button>
          </label>
        );
      })}
      <span className="spacer" />
      <button className="btn primary sm" onClick={onRun} disabled={running}>
        <Play size={12} /> Run <Kbd>↵</Kbd>
      </button>
      <button className="icon-btn sm" onClick={onClose} aria-label="Close parameters">
        <X size={12} />
      </button>
    </div>
  );
}
