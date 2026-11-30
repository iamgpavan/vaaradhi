import { useEffect, useRef, useState } from "react";
import type { SessionClient } from "../session";
import { appendCapped, usePageVisible, useLive } from "../live";

/** Stream entry as rendered by the value view: id + flat fields. */
export type StreamEntry = [string, string[]];

/**
 * "Live tail" for a stream key: new entries are prepended above the ones
 * loaded with the key and highlighted briefly.
 */
export function useStreamTail(client: SessionClient, key: string, on: boolean, active: boolean) {
  const visible = usePageVisible();
  const [entries, setEntries] = useState<StreamEntry[]>([]);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const state = useLive(client, on ? { kind: "stream", key } : null, active && visible, (m) => {
    const add = m.filter((x) => x.id).map((x) => [x.id!, (x.payload as string[]) ?? []] as StreamEntry);
    setEntries((prev) => appendCapped(prev, add));
    setFresh(new Set(add.map(([id]) => id)));
  });
  return { state, entries, fresh };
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
