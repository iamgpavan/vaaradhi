import { useEffect, useRef } from "react";
import { TriangleAlert } from "lucide-react";
import type { ConfirmRequest } from "./useConfirm";

export function ConfirmDialog({ req, onClose }: { req: ConfirmRequest; onClose: (ok: boolean) => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        return onClose(false);
      }
      // Keep Tab inside the dialog.
      if (e.key !== "Tab") return;
      const all = [...(boxRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])];
      if (!all.length) return;
      const i = all.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      all[(i + (e.shiftKey ? -1 : 1) + all.length) % all.length].focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      // Back to where the user was (a grid cell, the editor) once the dialog closes.
      if (before?.isConnected) before.focus();
    };
  }, [onClose]);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose(false)}>
      <div ref={boxRef} className="confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message">
        <div className="confirm-head">
          <TriangleAlert size={18} />
          <h3 id="confirm-title">{req.title}</h3>
        </div>
        <p id="confirm-message">{req.message}</p>
        {req.detail && <pre className="confirm-detail">{req.detail}</pre>}
        <div className="confirm-actions">
          <button ref={cancelRef} className="btn" onClick={() => onClose(false)}>
            Cancel
          </button>
          <button className="btn danger-solid" onClick={() => onClose(true)}>
            {req.action}
          </button>
        </div>
      </div>
    </div>
  );
}
