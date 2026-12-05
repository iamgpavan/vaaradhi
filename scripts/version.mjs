#!/usr/bin/env node
// One version for the app: package.json, src-tauri/Cargo.toml (+ Cargo.lock)
// and src-tauri/tauri.conf.json.
//
//   node scripts/version.mjs 0.2.0-beta.1   # set it everywhere
//   node scripts/version.mjs --check        # fail if they differ (CI)
//   node scripts/version.mjs --wix          # the version as an MSI accepts it
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = (p) => join(root, p);
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const sources = {
  "package.json": {
    get: (s) => JSON.parse(s).version,
    set: (s, v) => s.replace(/("version":\s*")[^"]+(")/, `$1${v}$2`),
  },
  "src-tauri/tauri.conf.json": {
    get: (s) => JSON.parse(s).version,
    set: (s, v) => s.replace(/("version":\s*")[^"]+(")/, `$1${v}$2`),
  },
  "src-tauri/Cargo.toml": {
    // The [package] version is the first `version =` line in the file.
    get: (s) => s.match(/^version = "([^"]+)"/m)?.[1],
    set: (s, v) => s.replace(/^version = "[^"]+"/m, `version = "${v}"`),
  },
  "src-tauri/Cargo.lock": {
    get: (s) => s.match(/name = "vaaradhi"\nversion = "([^"]+)"/)?.[1],
    set: (s, v) => s.replace(/(name = "vaaradhi"\nversion = ")[^"]+(")/, `$1${v}$2`),
  },
};

const arg = process.argv[2];
// Windows checkouts may have CRLF line endings; the patterns below expect LF.
const read = (p) => readFileSync(file(p), "utf8").replace(/\r\n/g, "\n");
const found = Object.fromEntries(Object.entries(sources).map(([p, s]) => [p, s.get(read(p))]));

if (arg === "--check") {
  const versions = new Set(Object.values(found));
  if (versions.size !== 1 || versions.has(undefined)) {
    console.error("Version mismatch:", found);
    process.exit(1);
  }
  const [v] = versions;
  const tag = process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined;
  if (tag && tag !== `v${v}`) {
    console.error(`Tag ${tag} does not match version ${v}`);
    process.exit(1);
  }
  console.log(`version ${v} ok`);
} else if (arg === "--wix") {
  // MSI wants major.minor.patch.build, all numeric (build ≤ 65535). A prerelease
  // "X.Y.Z-beta.N" becomes X.Y.Z.N; the final X.Y.Z becomes X.Y.Z.65535 so it
  // sorts after every prerelease of itself.
  const v = found["src-tauri/tauri.conf.json"];
  const m = v?.match(/^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z-]+\.(\d+))?$/);
  const build = m && (m[2] === undefined ? 65535 : Number(m[2]));
  if (!m || build > 65535 || (m[2] !== undefined && build === 65535)) {
    console.error(`cannot map ${v} to an MSI version (use X.Y.Z or X.Y.Z-tag.N)`);
    process.exit(1);
  }
  console.log(`${m[1]}.${build}`);
} else if (arg && SEMVER.test(arg)) {
  for (const [p, s] of Object.entries(sources)) writeFileSync(file(p), s.set(read(p), arg));
  console.log(`set version ${arg}; commit, then: git tag v${arg} && git push origin v${arg}`);
} else {
  console.error("usage: node scripts/version.mjs <semver> | --check | --wix");
  process.exit(2);
}
