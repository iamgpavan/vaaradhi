import { Channel } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { api, asApiError, type LiveEvent, type LiveMode, type LiveMsg, type LiveSpec } from "./api";
import type { SessionClient } from "./session";

/** Messages kept on screen per live view (matches the backend ring). */
export const LIVE_CAP = 1000;

/** Add a batch to a capped list. Newest first by default; the oldest fall off. */
export function appendCapped<T>(prev: T[], add: T[], cap = LIVE_CAP, newestFirst = true): T[] {
  if (!add.length) return prev;
  const next = newestFirst ? [...add].reverse().concat(prev) : prev.concat(add);
  if (next.length <= cap) return next;
  return newestFirst ? next.slice(0, cap) : next.slice(next.length - cap);
}

export type LiveStatus = "off" | "starting" | "live" | "paused" | "error";

export interface LiveState {
  status: LiveStatus;
  mode?: LiveMode;
  error?: string;
  /** Messages the backend dropped because the UI could not keep up. */
  dropped: number;
}

/** False while the app window is hidden or minimised. */
export function usePageVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/**
 * Run a backend live subscription while `spec` is set and `running` is true.
 *
 * Off by default: nothing reaches the server until the caller passes a spec.
 * Stopping (spec cleared, `running` false, unmount, or the session being
 * replaced on reconnect) always calls `live_stop`, also for a start still in
 * flight, so no subscription outlives its view. A stream resumes after the
 * last entry it saw, so a pause never skips entries.
 */
export function useLive(client: SessionClient, spec: LiveSpec | null, running: boolean, onMessages: (m: LiveMsg[]) => void): LiveState {
  const [state, setState] = useState<LiveState>({ status: "off", dropped: 0 });
  const onRef = useRef(onMessages);
  onRef.current = onMessages;
  // Identity of what is followed; `from` is internal resume state, not identity.
  const key = spec ? JSON.stringify({ ...spec, from: undefined }) : "";
  const resume = useRef<{ key: string; id?: string }>({ key: "" });
  if (resume.current.key !== key) resume.current = { key };
  const sessionId = client.info.sessionId;

  useEffect(() => {
    if (!spec) {
      setState({ status: "off", dropped: 0 });
      return;
    }
    if (!running) {
      setState((s) => ({ ...s, status: "paused" }));
      return;
    }
    let done = false;
    let id: string | undefined;
    setState((s) => ({ ...s, status: "starting", error: undefined }));
    const channel = new Channel<LiveEvent>();
    const mine = resume.current;
    channel.onmessage = (e) => {
      if (done) return;
      if (e.type === "started") {
        // The id a stream tails after: resume from it even if no entry arrives before a pause.
        if (e.from && !mine.id) mine.id = e.from;
        setState((s) => ({ ...s, status: "live", mode: e.mode, error: undefined }));
      } else if (e.type === "batch") {
        const last = e.messages[e.messages.length - 1]?.id;
        if (last) mine.id = last;
        if (e.dropped) setState((s) => ({ ...s, dropped: s.dropped + e.dropped }));
        if (e.messages.length) onRef.current(e.messages);
      } else {
        setState((s) => ({ ...s, status: "error", error: e.message }));
      }
    };
    const start = spec.kind === "stream" && mine.id ? { ...spec, from: mine.id } : spec;
    api.liveStart(sessionId, client.database, start, channel).then(
      (started) => {
        if (done) void api.liveStop(started).catch(() => {});
        else id = started;
      },
      (e) => {
        if (!done) setState((s) => ({ ...s, status: "error", error: asApiError(e).message }));
      },
    );
    return () => {
      done = true;
      if (id) void api.liveStop(id).catch(() => {});
    };
    // `spec` is captured through `key`; a new object with the same content must not restart.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, key, running]);

  return state;
}

/** What poll-mode Watch can and cannot see. */
export const POLL_HINT =
  "Polling every 2 s compares type, size, TTL and the part of the value shown (first 256 KB or first page of items). An in-place change beyond that which keeps the size the same is not noticed.";

/** Marks where a subscription was off, so missed Pub/Sub messages are never silent. */
export interface GapRow {
  gap: true;
  /** When receiving stopped. */
  from: number;
  /** When it resumed. */
  at: number;
}

export interface GapTrack {
  wasLive: boolean;
  offSince?: number;
}

/**
 * Follow status changes of a live view. Once it has been live, leaving
 * "live" (paused, hidden, reconnecting, error) starts a gap; returning to
 * "live" ends it. "off" (stopped by the user) forgets everything.
 */
export function trackGap(t: GapTrack, status: LiveStatus, now: number): { track: GapTrack; gap?: GapRow } {
  if (status === "live") return { track: { wasLive: true }, gap: t.offSince !== undefined ? { gap: true, from: t.offSince, at: now } : undefined };
  if (status === "off") return { track: { wasLive: false } };
  if (t.wasLive && t.offSince === undefined) return { track: { ...t, offSince: now } };
  return { track: t };
}

/** Split "orders, events.*" into exact channels and glob patterns. */
export function parseTopics(text: string): { channels: string[]; patterns: string[] } {
  const channels: string[] = [];
  const patterns: string[] = [];
  for (const t of text.split(/[\s,]+/).filter(Boolean)) {
    if (/[*?[]/.test(t)) {
      if (!patterns.includes(t)) patterns.push(t);
    } else if (!channels.includes(t)) channels.push(t);
  }
  return { channels, patterns };
}

/** HH:MM:SS.mmm in local time. */
export function clockTime(ms: number) {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
