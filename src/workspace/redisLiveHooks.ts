import { useEffect, useRef, useState } from "react";
import { asApiError } from "../api";
import type { SessionClient } from "../session";
import { appendCapped, usePageVisible, useLive } from "../live";

/** Stream entry as rendered by the value view: id + flat fields. */
export type StreamEntry = [string, string[]];

/**
 * "Live tail" for a stream key: new entries are prepended above the ones
 * loaded with the key and highlighted briefly. `newestShown` is the newest
 * entry already on screen; the first start tails after it, so entries added
 * between opening the key and turning Live tail on are not skipped.
 */
export function useStreamTail(client: SessionClient, key: string, on: boolean, active: boolean, newestShown?: string) {
  const visible = usePageVisible();
  const [entries, setEntries] = useState<StreamEntry[]>([]);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  /** Entries received since the tail started, and when the last batch arrived. */
  const [received, setReceived] = useState(0);
  const [lastAt, setLastAt] = useState<number>();
  useEffect(() => {
    if (!on) (setReceived(0), setLastAt(undefined));
  }, [on]);
  const state = useLive(client, on ? { kind: "stream", key, from: newestShown } : null, active && visible, (m) => {
    const add = m.filter((x) => x.id).map((x) => [x.id!, (x.payload as string[]) ?? []] as StreamEntry);
    setEntries((prev) => appendCapped(prev, add));
    setFresh(new Set(add.map(([id]) => id)));
    if (add.length) {
      setReceived((n) => n + add.length);
      setLastAt(Date.now());
    }
  });
  return { state, entries, fresh, received, lastAt };
}

export interface WatchEvent {
  at: number;
  event: string;
}

/**
 * "Watch" for any key: keyspace events when the server already emits them,
 * else polling every 2 s. Each change calls `refresh` (at most once a second).
 */
export function useKeyWatch(client: SessionClient, key: string, on: boolean, active: boolean, refresh: () => void) {
  const visible = usePageVisible();
  const [events, setEvents] = useState<WatchEvent[]>([]);
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => () => clearTimeout(timer.current), []);
  const state = useLive(client, on ? { kind: "watch", key } : null, active && visible, (m) => {
    setEvents((prev) => appendCapped(prev, m.map((x) => ({ at: x.at, event: x.event ?? "changed" })), 50));
    // Throttled: leading call, then at most one trailing call per second.
    const wait = 1000 - (Date.now() - last.current);
    if (wait <= 0) {
      last.current = Date.now();
      refreshRef.current();
    } else if (!timer.current) {
      timer.current = setTimeout(() => {
        timer.current = undefined;
        last.current = Date.now();
        refreshRef.current();
      }, wait);
    }
  });
  return { state, events };
}

/**
 * The open key's value. Only the key the user asked for last may land: a
 * slower reply for another key (an earlier click, or a live refresh still in
 * flight) is dropped instead of replacing what is shown.
 */
export function useSelectedKey<V extends { key: string }>(client: SessionClient) {
  const [selected, setSelected] = useState<V>();
  const [valueError, setValueError] = useState<string>();
  const wanted = useRef<string>(undefined);

  const openKey = async (key: string) => {
    wanted.current = key;
    setValueError(undefined);
    try {
      const v = await client.call<V>({ op: "getKey", key });
      if (wanted.current === key) setSelected(v);
    } catch (e) {
      if (wanted.current !== key) return;
      setSelected(undefined);
      setValueError(asApiError(e).message);
    }
  };

  /** Re-read the open key after a live change, keeping it on screen if that fails. */
  const refreshKey = async (key: string) => {
    try {
      const v = await client.call<V>({ op: "getKey", key });
      if (wanted.current !== key) return;
      setSelected(v);
      setValueError(undefined);
    } catch (e) {
      if (wanted.current === key) setValueError(asApiError(e).message);
    }
  };

  /** Forget the open key (after it was deleted). */
  const clearKey = () => {
    wanted.current = undefined;
    setSelected(undefined);
    setValueError(undefined);
  };

  return { selected, valueError, openKey, refreshKey, clearKey };
}
