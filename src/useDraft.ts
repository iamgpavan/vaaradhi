import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { SessionClient } from "./session";

/**
 * `useState` whose value is mirrored into `client.drafts[key]` (memory only),
 * so unsaved text comes back when an unmounted view is mounted again.
 */
export function useDraft<T>(client: SessionClient, key: string, init: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() =>
    client.drafts.has(key) ? (client.drafts.get(key) as T) : typeof init === "function" ? (init as () => T)() : init,
  );
  useEffect(() => {
    client.drafts.set(key, value);
  }, [client, key, value]);
  return [value, setValue];
}
