import { useEffect, useState } from "react";
import { api } from "./api";

let authCheck: Promise<boolean | undefined> | undefined;

/**
 * Whether production connections can open here (Touch ID / Windows Hello /
 * polkit present). `undefined` while checking or when the check failed: the
 * backend refuses anyway, so the UI only uses `false` to explain it up front.
 */
export function useAuthAvailable(enabled: boolean): boolean | undefined {
  const [ok, setOk] = useState<boolean | undefined>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    authCheck ??= api.platformInfo().then(
      (i) => i.authAvailable,
      () => undefined,
    );
    authCheck.then((v) => live && setOk(v));
    return () => {
      live = false;
    };
  }, [enabled]);
  return enabled ? ok : undefined;
}
