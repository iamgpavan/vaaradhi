import { useCallback, useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { asApiError } from "./api";
import type { SessionClient } from "./session";

export interface ConfirmRequest {
  title: string;
  message: string;
  detail?: string;
  action: string;
}

/** Promise-based confirm dialog. Cancel is the default and Esc cancels. */
export function useConfirm() {
  const [req, setReq] = useState<ConfirmRequest | null>(null);
  const resolver = useRef<(ok: boolean) => void>(undefined);

  const confirm = useCallback(
    (r: ConfirmRequest) =>
      new Promise<boolean>((resolve) => {
        resolver.current = resolve;
        setReq(r);
      }),
    [],
  );

  const close = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = undefined;
    setReq(null);
  };

  const dialog = req ? <ConfirmDialog req={req} onClose={close} /> : null;
  return { confirm, dialog };
}

function ConfirmDialog({ req, onClose }: { req: ConfirmRequest; onClose: (ok: boolean) => void }) {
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

/** Run a query; if the backend asks for confirmation, ask the user and resend. */
export async function queryWithConfirm<T>(
  client: SessionClient,
  text: string,
  confirm: (r: ConfirmRequest) => Promise<boolean>,
): Promise<T> {
  try {
    return await client.call<T>({ op: "query", text });
  } catch (e) {
    const err = asApiError(e);
    if (err.code !== "needs_confirmation") throw e;
    const ok = await confirm({ title: "Destructive statement", message: err.message, detail: text, action: "Run anyway" });
    if (!ok) throw { code: "cancelled", message: "Not run." };
    return client.call<T>({ op: "query", text, confirmed: true });
  }
}
