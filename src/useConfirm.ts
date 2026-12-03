import { createElement, useCallback, useRef, useState } from "react";
import { asApiError } from "./api";
import { ConfirmDialog } from "./Confirm";
import type { SessionClient } from "./session";
import type { QueryParam } from "./pg/params";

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

  const dialog = req ? createElement(ConfirmDialog, { req, onClose: close }) : null;
  return { confirm, dialog };
}

/** Run a query; if the backend asks for confirmation, ask the user and resend. */
export async function queryWithConfirm<T>(
  client: SessionClient,
  text: string,
  confirm: (r: ConfirmRequest) => Promise<boolean>,
  opts: { maxRows?: number; params?: QueryParam[] } = {},
): Promise<T> {
  const extra = { ...(opts.maxRows ? { maxRows: opts.maxRows } : {}), ...(opts.params ? { params: opts.params } : {}) };
  try {
    return await client.call<T>({ op: "query", text, ...extra });
  } catch (e) {
    const err = asApiError(e);
    if (err.code !== "needs_confirmation") throw e;
    const ok = await confirm({ title: "Destructive statement", message: err.message, detail: text, action: "Run anyway" });
    if (!ok) throw { code: "cancelled", message: "Not run." };
    return client.call<T>({ op: "query", text, confirmed: true, ...extra });
  }
}
