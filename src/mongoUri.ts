/** True for a MongoDB connection string typed into the host field. */
export function isMongoUri(host: string): boolean {
  return /^mongodb(\+srv)?:\/\//.test(host.trim());
}

export interface SplitUri {
  /** The URI with any `user:password@` removed. */
  host: string;
  username?: string;
  password?: string;
  /** The `/db` path, if any (left in the URI too). */
  database?: string;
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Pull credentials out of a pasted connection string so the password goes to
 * the Keychain instead of the saved profile.
 */
export function splitMongoUri(raw: string): SplitUri {
  const uri = raw.trim();
  const m = /^(mongodb(?:\+srv)?:\/\/)([^/?]*)(.*)$/.exec(uri);
  if (!m) return { host: raw };
  const [, scheme, authority, tail] = m;
  const at = authority.lastIndexOf("@");
  const out: SplitUri = { host: uri };
  if (at >= 0) {
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(":");
    const user = colon >= 0 ? userinfo.slice(0, colon) : userinfo;
    if (user) out.username = decode(user);
    if (colon >= 0) out.password = decode(userinfo.slice(colon + 1));
    out.host = scheme + authority.slice(at + 1) + tail;
  }
  const db = /^\/([^?]+)/.exec(tail)?.[1];
  if (db) out.database = decode(db);
  return out;
}
