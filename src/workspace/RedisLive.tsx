import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Eraser, Pause, Play, Radio, Square } from "lucide-react";
import type { LiveMsg, LiveSpec } from "../api";
import { JsonTree } from "../mongo/JsonTree";
import type { SessionClient } from "../session";
import { useDraft } from "../useDraft";
import { appendCapped, clockTime, parseTopics, POLL_HINT, trackGap, usePageVisible, useLive, type GapRow, type GapTrack, type LiveState } from "../live";

/** "● Live" / "Paused" / "Connecting…" plus the mode and any dropped messages. */
export function LiveBadge({ state }: { state: LiveState }) {
  if (state.status === "off") return null;
  const mode =
    state.mode === "push" ? "push" : state.mode === "poll" ? "polling every 2s" : undefined;
  return (
    <span className={`live-badge ${state.status}`} role="status" title={state.error ?? (state.mode === "poll" ? POLL_HINT : undefined)}>
      {state.status === "live" && <span className="live-dot" aria-hidden />}
      {state.status === "live" ? "Live" : state.status === "paused" ? "Paused" : state.status === "starting" ? "Connecting…" : "Stopped"}
      {mode && state.status === "live" && <span className="muted">· {mode}</span>}
      {state.dropped > 0 && <span className="live-dropped">· {state.dropped.toLocaleString()} dropped</span>}
      {state.status === "error" && state.error && <span className="live-error">· {state.error}</span>}
    </span>
  );
}

const ROW_H = 26;

type Row = LiveMsg | GapRow;
const isGap = (r: Row): r is GapRow => "gap" in r;

function preview(payload: unknown) {
  const s = typeof payload === "string" ? payload : JSON.stringify(payload);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

function parseJson(s: unknown): Record<string, unknown> | undefined {
  if (typeof s !== "string") return undefined;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pub/Sub viewer. Subscribing uses its own server connection; messages are
 * pushed by Redis (nothing is polled). Pauses while the connection's tab or
 * the window is hidden, and stops when the view unmounts.
 */
export function PubSub({ client, active, onLive }: { client: SessionClient; active: boolean; onLive?: (live: boolean) => void }) {
  const [text, setText] = useDraft(client, "redis:pubsub", "");
  const [spec, setSpec] = useState<LiveSpec | null>(null);
  const [paused, setPaused] = useState(false);
  const [messages, setMessages] = useState<Row[]>([]);
  const [selected, setSelected] = useState<LiveMsg>();
  const visible = usePageVisible();
  const state = useLive(client, spec, !paused && active && visible, (m) => setMessages((prev) => appendCapped<Row>(prev, m)));

  useEffect(() => onLive?.(state.status === "live"), [state.status, onLive]);

  // Pausing (by hand, hidden window or another connection in front)
  // unsubscribes; mark the gap on resume so missed messages are visible.
  const gapTrack = useRef<GapTrack>({ wasLive: false });
  useEffect(() => {
    const { track, gap } = trackGap(gapTrack.current, state.status, Date.now());
    gapTrack.current = track;
    if (gap) setMessages((prev) => appendCapped<Row>(prev, [gap]));
  }, [state.status]);

  const subscribe = () => {
    const topics = parseTopics(text);
    if (!topics.channels.length && !topics.patterns.length) return;
    setSpec({ kind: "pubSub", ...topics });
    setPaused(false);
  };

  const shown = useMemo(() => messages.filter((m) => !isGap(m)).length, [messages]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({ count: messages.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_H, overscan: 10 });
  const detailJson = useMemo(() => parseJson(selected?.payload), [selected]);

  return (
    <div className="pubsub">
      <form
        className="doc-toolbar pubsub-bar"
        onSubmit={(e) => {
          e.preventDefault();
          subscribe();
        }}
      >
        <Radio size={13} className="muted" aria-hidden />
        <input
          className="pubsub-topics"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Channels or patterns, e.g. orders events.*"
          aria-label="Channels or patterns"
          spellCheck={false}
        />
        {spec ? (
          <>
            <button type="button" className="btn sm" onClick={() => setPaused((p) => !p)} title={paused ? "Resume" : "Pause (unsubscribes until resumed)"}>
              {paused ? <Play size={12} /> : <Pause size={12} />} {paused ? "Resume" : "Pause"}
            </button>
            <button type="button" className="btn sm" onClick={() => setSpec(null)} title="Unsubscribe">
              <Square size={12} /> Stop
            </button>
          </>
        ) : (
          <button type="submit" className="btn sm primary" disabled={!text.trim()}>
            Subscribe
          </button>
        )}
        <button type="button" className="icon-btn sm" onClick={() => (setMessages([]), setSelected(undefined))} title="Clear messages" aria-label="Clear messages" disabled={!messages.length}>
          <Eraser size={12} />
        </button>
        <span className="spacer" />
        <LiveBadge state={state} />
        {shown > 0 && <span className="muted small">{shown.toLocaleString()} shown</span>}
      </form>
      {messages.length === 0 ? (
        <div className="result-empty muted live-empty">
          {spec
            ? "Waiting for messages…"
            : "Subscribe to channels or patterns (* ? [ ] make a pattern). Redis pushes each message as it is published; nothing is polled. Up to 1,000 recent messages are kept."}
        </div>
      ) : (
        <div className="pubsub-list" ref={scrollRef} role="list" aria-label="Messages">
          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virt.getVirtualItems().map((row) => {
              const m = messages[row.index];
              if (isGap(m))
                return (
                  <div key={row.key} role="listitem" className="pubsub-row pubsub-gap muted small" style={{ transform: `translateY(${row.start}px)`, height: ROW_H }}>
                    Paused · messages published {clockTime(m.from)} – {clockTime(m.at)} were not received
                  </div>
                );
              return (
                <button
                  key={row.key}
                  role="listitem"
                  className={`pubsub-row ${selected === m ? "active" : ""}`}
                  style={{ transform: `translateY(${row.start}px)`, height: ROW_H }}
                  onClick={() => setSelected(m)}
                >
                  <span className="mono muted">{clockTime(m.at)}</span>
                  <span className="pubsub-channel" title={m.pattern ? `via ${m.pattern}` : undefined}>
                    {m.channel}
                  </span>
                  <span className="pubsub-payload mono">{preview(m.payload)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {selected && (
        <div className="pubsub-detail">
          <div className="pubsub-detail-head muted small">
            {clockTime(selected.at)} · <span className="mono">{selected.channel}</span>
            {selected.pattern && <> · via {selected.pattern}</>}
          </div>
          {detailJson ? <JsonTree doc={detailJson} /> : <pre className="code-block">{String(selected.payload ?? "")}</pre>}
        </div>
      )}
    </div>
  );
}
