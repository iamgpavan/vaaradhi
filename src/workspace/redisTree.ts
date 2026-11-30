export interface KeyInfo {
  key: string;
  type: string;
  ttl: number;
}

export const SEP = ":";

export interface KeyFolder {
  name: string;
  path: string;
  folders: Map<string, KeyFolder>;
  keys: KeyInfo[];
  count: number;
}

export function buildTree(keys: KeyInfo[]): KeyFolder {
  const root: KeyFolder = { name: "", path: "", folders: new Map(), keys: [], count: 0 };
  for (const k of keys) {
    const parts = k.key.split(SEP);
    let node = root;
    node.count++;
    for (let i = 0; i < parts.length - 1 && i < 6; i++) {
      const path = parts.slice(0, i + 1).join(SEP);
      let next = node.folders.get(parts[i]);
      if (!next) {
        next = { name: parts[i], path, folders: new Map(), keys: [], count: 0 };
        node.folders.set(parts[i], next);
      }
      next.count++;
      node = next;
    }
    node.keys.push(k);
  }
  return root;
}
