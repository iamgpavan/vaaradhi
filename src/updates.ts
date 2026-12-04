import { api, type UpdateCheck } from "./api";

/** Update-check choice and state (this Mac only; no network unless `enabled`). */
export interface UpdatePrefs {
  /** null until the user has been asked. */
  enabled: boolean | null;
  lastCheck: number;
  /** A version the user chose "Later" for; not shown again. */
  dismissed: string | null;
}

const KEY = "vaaradhi.updates.v1";
const DAY = 24 * 60 * 60 * 1000;

export function loadUpdatePrefs(): UpdatePrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return { enabled: typeof v.enabled === "boolean" ? v.enabled : null, lastCheck: Number(v.lastCheck) || 0, dismissed: typeof v.dismissed === "string" ? v.dismissed : null };
  } catch {
    return { enabled: null, lastCheck: 0, dismissed: null };
  }
}

export function saveUpdatePrefs(p: UpdatePrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage full or blocked: ask again next time */
  }
}

/** Whether a launch should check now: turned on, and not checked in the last day. */
export function dueForCheck(p: UpdatePrefs, now = Date.now()): boolean {
  return p.enabled === true && now - p.lastCheck >= DAY;
}

/** Check, record the time, and return the release to show (unless dismissed). */
export async function launchCheck(now = Date.now()): Promise<UpdateCheck["available"]> {
  const p = loadUpdatePrefs();
  if (!dueForCheck(p, now)) return null;
  saveUpdatePrefs({ ...p, lastCheck: now });
  const r = await api.checkUpdate();
  return r.available && r.available.version !== p.dismissed ? r.available : null;
}
