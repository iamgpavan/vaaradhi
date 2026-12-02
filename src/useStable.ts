import { useMemo, useRef } from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fns = Record<string, (...args: any[]) => any>;

/**
 * An object of callbacks whose identity never changes, while each call runs the
 * latest implementation passed in. Lets memoized children skip re-rendering
 * without reading stale state.
 */
export function useStable<T extends Fns>(impl: T): T {
  const ref = useRef(impl);
  ref.current = impl;
  return useMemo(() => {
    const out = {} as Fns;
    for (const k of Object.keys(impl)) out[k] = (...args: unknown[]) => ref.current[k](...args);
    return out as T;
    // Keys are fixed for the component's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Changes whenever anything a view reads from a (mutable) session client changes. */
export function clientRev(c: { info: { sessionId: string }; status: string; readOnly: boolean; writeUntil?: number; searchPath?: string[]; database?: string } | undefined): string {
  return c ? `${c.info.sessionId}|${c.status}|${c.readOnly}|${c.writeUntil ?? ""}|${c.searchPath?.join(",") ?? ""}|${c.database ?? ""}` : "";
}
