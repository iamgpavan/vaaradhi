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
export const KEEP_WARM = 2;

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

/** In-memory (never on disk) snapshot of an unmounted connection's tabs. */
export class Parking {
  private spots = new Map<string, unknown>();
  // Read without removing: StrictMode may run state initialisers twice.
  get<T>(pid: string): T | undefined {
    return this.spots.get(pid) as T | undefined;
  }
  park(pid: string, snapshot: unknown) {
    this.spots.set(pid, snapshot);
  }
  drop(pid: string) {
    this.spots.delete(pid);
  }
}
