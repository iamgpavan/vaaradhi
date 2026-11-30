import { useEffect, useRef } from "react";
import { TriangleAlert } from "lucide-react";
import type { ConfirmRequest } from "./useConfirm";

export function ConfirmDialog({ req, onClose }: { req: ConfirmRequest; onClose: (ok: boolean) => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose(false)}>
      <div className="confirm" role="alertdialog" aria-labelledby="confirm-title">
        <div className="confirm-head">
          <TriangleAlert size={18} />
          <h3 id="confirm-title">{req.title}</h3>
        </div>
        <p>{req.message}</p>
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
