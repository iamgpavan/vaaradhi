import { ArrowUpCircle, Check, Copy, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type UpdateCheck } from "./api";
import { launchCheck, loadUpdatePrefs, saveUpdatePrefs } from "./updates";

type Available = NonNullable<UpdateCheck["available"]>;

/**
 * Asks once whether to check for updates on launch; when turned on, checks at
 * most once a day and shows a newer release here.
 */
export function UpdateBanner() {
  const [ask, setAsk] = useState(() => loadUpdatePrefs().enabled === null);
  const [available, setAvailable] = useState<Available | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (ask) return;
    let live = true;
    launchCheck()
      .then((a) => live && a && setAvailable(a))
      .catch(() => {}); // offline or rate limited: try again on a later launch
    return () => {
      live = false;
    };
  }, [ask]);
  const answer = (enabled: boolean) => {
    saveUpdatePrefs({ ...loadUpdatePrefs(), enabled });
    setAsk(false);
  };
  const later = () => {
    if (available) saveUpdatePrefs({ ...loadUpdatePrefs(), dismissed: available.version });
    setAvailable(null);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(available!.upgradeCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: the command is visible to copy by hand */
    }
  };

  if (ask)
    return (
      <div className="update-banner" role="region" aria-label="Update checks">
        <ArrowUpCircle size={14} />
        <span>
          Check for updates when Vaaradhi opens? It asks GitHub for the latest release once a day; nothing about you or your connections is sent.
        </span>
        <button className="btn ghost sm" onClick={() => answer(false)}>
          No
        </button>
        <button className="btn primary sm" onClick={() => answer(true)}>
          Yes, check
        </button>
      </div>
    );
  if (!available) return null;
  return (
    <div className="update-banner" role="region" aria-label="Update available">
      <ArrowUpCircle size={14} />
      <span>
        Vaaradhi <b>{available.version}</b> is available. Update with <code>{available.upgradeCommand}</code>
      </span>
      <button className="btn ghost sm" onClick={() => void copy()} aria-label="Copy update command">
        {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
      </button>
      <button className="btn ghost sm" onClick={() => void api.openRelease(available.url).catch(() => {})}>
        Release notes
      </button>
      <button className="icon-btn sm" onClick={later} aria-label="Later" title="Not now (don't show this version again)">
        <X size={12} />
      </button>
    </div>
  );
}
