#!/usr/bin/env node
// Keeps the README and the user guide in step with the code.
//
// 1. Facts: each number the docs promise (idle timeouts, row limits, history
//    retention...) is read from its constant in the Rust source and must
//    appear, in words, in every listed document.
// 2. Links: relative links and #anchors in the README must resolve to a file
//    in the repository or a heading in the README. (The docs site build
//    already fails on its own dead links.)
//
// Run: node scripts/check-docs.mjs. Exits 1 and lists every problem.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const problems = [];

// Evaluates the right-hand side of `const NAME: T = <expr>;` in `file`.
// Accepts integer arithmetic (`15 * 60`, `2 << 30`, `50_000`) and
// `Duration::from_secs(<expr>)`, which yields seconds.
function constant(file, name) {
  const m = read(file).match(new RegExp(`const ${name}:[^=]+=\\s*([^;]+);`));
  if (!m) {
    problems.push(`${file}: constant ${name} not found`);
    return NaN;
  }
  const expr = m[1].replace(/Duration::from_secs\((.*)\)/, "$1").replace(/_/g, "");
  if (!/^[\d\s*+<()-]+$/.test(expr)) {
    problems.push(`${file}: ${name} = ${m[1]} is not plain arithmetic`);
    return NaN;
  }
  // `a << b` as `a * 2 ** b`: JavaScript shifts wrap at 32 bits.
  const js = expr.replace(/<</g, "* 2 **");
  return Function(`"use strict"; return (${js});`)();
}

const minutes = (s) => s / 60;
const days = (ms) => ms / (24 * 60 * 60 * 1000);
const gib = (b) => b / 2 ** 30;
const grouped = (n) => n.toLocaleString("en-US"); // 50000 -> "50,000"
const words = (n) => (n % 1_000_000 === 0 ? `${n / 1_000_000} million` : grouped(n));

const README = "README.md";
const facts = [
  {
    what: "production idle close",
    value: minutes(constant("src-tauri/src/commands.rs", "PROD_IDLE")),
    phrase: (v) => [`${v} idle minutes`, `${v} minutes`],
    docs: [README, "docs/guide/production-safety.md", "docs/guide/connections.md"],
  },
  {
    what: "non-production idle close",
    value: minutes(constant("src-tauri/src/commands.rs", "DEV_IDLE")),
    phrase: (v) => [`others after ${v}`],
    docs: [README, "docs/guide/connections.md"],
  },
  {
    what: "write unlock window",
    value: minutes(constant("src-tauri/src/commands.rs", "WRITE_UNLOCK")),
    phrase: (v) => [`writes for ${v} minutes`],
    docs: [README],
  },
  {
    what: "owner check reuse when opening production",
    value: minutes(constant("src-tauri/src/auth.rs", "REUSE")),
    phrase: (v) => [`counts for ${v} minutes`],
    docs: [README],
  },
  {
    what: "query history retention",
    value: days(constant("src-tauri/src/history.rs", "RETENTION_MS")),
    phrase: (v) => [`${v} days`],
    docs: [README, "docs/guide/sql.md"],
  },
  {
    what: "rows in one query result",
    value: constant("src-tauri/src/engine/mod.rs", "MAX_QUERY_ROWS"),
    phrase: (v) => [grouped(v)],
    docs: [README, "docs/guide/sql.md"],
  },
  {
    what: "export row limit",
    value: constant("src-tauri/src/row_writer.rs", "MAX_ROWS"),
    phrase: (v) => [words(v)],
    docs: [README, "docs/guide/sql.md"],
  },
  {
    what: "export size limit",
    value: gib(constant("src-tauri/src/row_writer.rs", "MAX_BYTES")),
    phrase: (v) => [`${v} GiB`],
    docs: [README, "docs/guide/sql.md"],
  },
];

for (const f of facts) {
  if (Number.isNaN(f.value)) continue;
  const accepted = f.phrase(f.value);
  for (const doc of f.docs) {
    if (!accepted.some((p) => read(doc).includes(p))) {
      problems.push(`${doc}: ${f.what} is ${f.value} in the code; expected "${accepted.join('" or "')}"`);
    }
  }
}

// GitHub's heading anchor: lower case, punctuation dropped, spaces to dashes.
const slug = (h) =>
  h
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");

const readme = read(README);
const anchors = new Set();
for (const m of readme.matchAll(/^#{1,6} (.+)$/gm)) anchors.add(slug(m[1]));
for (const m of readme.matchAll(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/g)) anchors.add(slug(m[1]));

const links = [
  ...[...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]),
  ...[...readme.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]),
];
for (const link of links) {
  if (/^[a-z]+:/i.test(link)) continue; // external: https:, mailto:
  const [path, hash] = link.split("#");
  if (path && !existsSync(join(root, path))) problems.push(`${README}: link to missing file ${path}`);
  if (!path && hash && !anchors.has(hash)) problems.push(`${README}: link to missing heading #${hash}`);
}

if (problems.length) {
  console.error(`Docs are out of step with the code:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`Docs check passed: ${facts.length} facts, ${links.length} README links.`);
