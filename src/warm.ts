/**
 * Which open connections keep their views mounted.
 *
 * Every open connection used to stay mounted (just hidden), so grids, results
 * and diagrams of connections you weren't looking at stayed in memory. Now only
 * the active connection plus the most recently used few stay "warm"; older ones
 * are unmounted. Their backend sessions stay open and their tabs (including
 * unsaved query text) are parked in memory, so coming back restores the tabs;
 * only rendered results are dropped and need a re-run.
 */
export const KEEP_WARM = 3;

/** Move `id` to the front of the most-recently-used list. */
export function touch(mru: string[], id: string): string[] {
  return [id, ...mru.filter((x) => x !== id)];
}

/**
 * Ids whose views should be mounted: the active one, the `keep` most recently
 * used others, and any that are `busy` (e.g. a query still running), so work in
 * flight is never thrown away.
 */
export function warmSet(mru: string[], open: string[], active: string | undefined, busy: (id: string) => boolean, keep = KEEP_WARM): Set<string> {
  const isOpen = new Set(open);
  const warm = new Set<string>();
  if (active && isOpen.has(active)) warm.add(active);
  let others = 0;
  for (const id of mru) {
    if (!isOpen.has(id) || id === active) continue;
    if (others < keep) {
      warm.add(id);
      others++;
    }
  }
  for (const id of open) if (busy(id)) warm.add(id);
  return warm;
}

/**
 * Connections to keep warm because work finished (or is finishing) while they were not on screen.
 * A busy connection that is not active is held; it is released once the user views it, so a long
 * query's result is never dropped before it has been seen. Mutates and returns `held`.
 */
export function holdUnseen(held: Set<string>, open: string[], active: string | undefined, busy: (id: string) => boolean): Set<string> {
  const isOpen = new Set(open);
  for (const id of [...held]) if (!isOpen.has(id) || id === active) held.delete(id);
  for (const id of open) if (id !== active && busy(id)) held.add(id);
  return held;
}

/** In-memory (never on disk) snapshot of an unmounted connection's tabs. */
export class Parking {
  private spots = new Map<string, unknown>();
  private receivers = new Map<string, (item: unknown) => void>();
  private mail = new Map<string, unknown[]>();
  // Read without removing: StrictMode may run state initialisers twice.
  get<T>(pid: string): T | undefined {
    return this.spots.get(pid) as T | undefined;
  }
  park(pid: string, snapshot: unknown) {
    this.spots.set(pid, snapshot);
  }
  drop(pid: string) {
    this.spots.delete(pid);
    this.mail.delete(pid);
  }

  /**
   * Results that arrive after a view unmounted (e.g. a session that finished opening) go to the
   * view mounted for `pid` now, or wait until one mounts and calls `receive`.
   */
  deliver(pid: string, item: unknown) {
    const r = this.receivers.get(pid);
    if (r) r(item);
    else this.mail.set(pid, [...(this.mail.get(pid) ?? []), item]);
  }
  /** Register the mounted view for `pid`; queued items are handed over at once. Returns the unsubscribe. */
  receive(pid: string, fn: (item: unknown) => void): () => void {
    this.receivers.set(pid, fn);
    const queued = this.mail.get(pid) ?? [];
    this.mail.delete(pid);
    queued.forEach(fn);
    return () => {
      if (this.receivers.get(pid) === fn) this.receivers.delete(pid);
    };
  }
}
