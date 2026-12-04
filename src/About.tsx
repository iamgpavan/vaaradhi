import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, asApiError, type UpdateCheck } from "./api";
import { loadUpdatePrefs, saveUpdatePrefs } from "./updates";

/** Version, the update-check choice, and a manual "Check now". */
export function About({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [version, setVersion] = useState("");
  const [enabled, setEnabled] = useState(() => loadUpdatePrefs().enabled === true);
  const [state, setState] = useState<{ kind: "idle" } | { kind: "checking" } | { kind: "done"; r: UpdateCheck } | { kind: "error"; message: string }>({ kind: "idle" });

  useEffect(() => {
    api.appVersion().then(setVersion).catch(() => {});
  }, []);
  useEffect(() => {
    const away = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [onClose]);

  const toggle = (on: boolean) => {
    setEnabled(on);
    saveUpdatePrefs({ ...loadUpdatePrefs(), enabled: on });
  };
  const checkNow = async () => {
    setState({ kind: "checking" });
    try {
      const r = await api.checkUpdate();
      saveUpdatePrefs({ ...loadUpdatePrefs(), lastCheck: Date.now() });
      setState({ kind: "done", r });
    } catch (e) {
      setState({ kind: "error", message: asApiError(e).message });
    }
  };

  const a = state.kind === "done" ? state.r.available : null;
  return (
    <div ref={ref} className="about-pop" role="dialog" aria-label="About Vaaradhi">
      <h3>Vaaradhi {version}</h3>
      <label>
        <input type="checkbox" checked={enabled} onChange={(e) => toggle(e.target.checked)} /> Check for updates when Vaaradhi opens
      </label>
      <div className="muted small">Asks GitHub for the latest release, at most once a day. Nothing about you or your connections is sent.</div>
      <div>
        <button className="btn sm" onClick={() => void checkNow()} disabled={state.kind === "checking"}>
          {state.kind === "checking" && <Loader2 size={12} className="spin" />} Check now
        </button>
      </div>
      {state.kind === "done" && (
        <div role="status">
          {a ? (
            <>
              Vaaradhi <b>{a.version}</b> is available. Update with <code>{a.upgradeCommand}</code>{" "}
              <button className="btn ghost sm" onClick={() => void api.openRelease(a.url).catch(() => {})}>
                Release notes
              </button>
            </>
          ) : (
            "You have the latest version."
          )}
        </div>
      )}
      {state.kind === "error" && (
        <div className="status error" role="status">
          {state.message}
        </div>
      )}
    </div>
  );
}
