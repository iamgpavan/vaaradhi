#!/usr/bin/env node
// One version for the app: package.json, src-tauri/Cargo.toml (+ Cargo.lock)
// and src-tauri/tauri.conf.json.
//
//   node scripts/version.mjs 0.2.0-beta.1   # set it everywhere
//   node scripts/version.mjs --check        # fail if they differ (CI)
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
const read = (p) => readFileSync(file(p), "utf8");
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
} else if (arg && SEMVER.test(arg)) {
  for (const [p, s] of Object.entries(sources)) writeFileSync(file(p), s.set(read(p), arg));
  console.log(`set version ${arg}; commit, then: git tag v${arg} && git push origin v${arg}`);
} else {
  console.error("usage: node scripts/version.mjs <semver> | --check");
  process.exit(2);
}
