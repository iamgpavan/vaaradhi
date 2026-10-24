import { invoke } from "@tauri-apps/api/core";
import { MAX_COLUMNS, type Box, type Layout, type Link } from "./graph";

/** Solid colours matching the app's tokens (glass tokens are translucent). */
const PALETTE = {
  light: { bg: "#ffffff", head: "#f7f7f8", line: "#dbdbdf", text: "#18181b", muted: "#8b8b93", edge: "#a1a1a9", pk: "#e5a50a" },
  dark: { bg: "#111113", head: "#18181b", line: "#3a3a40", text: "#ededef", muted: "#7c7c85", edge: "#6b6b74", pk: "#e5a50a" },
};
const HEAD = 34;
const ROW = 22;
const FONT = `-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", sans-serif`;
const MONO = `ui-monospace, "SF Mono", Menlo, monospace`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Rough fit without measuring text: ~7px per character at 12px. */
const fit = (s: string, px: number) => (s.length * 7 > px ? `${s.slice(0, Math.max(1, Math.floor(px / 7) - 1))}…` : s);

/** A standalone SVG of the whole diagram, every table drawn in detail. */
export function diagramSvg(layout: Layout, boxes: Box[], links: Link[], dark: boolean): string {
  const c = dark ? PALETTE.dark : PALETTE.light;
  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(layout.width)}" height="${Math.ceil(layout.height)}" viewBox="0 0 ${Math.ceil(layout.width)} ${Math.ceil(layout.height)}" font-family='${FONT}' font-size="12">`,
    `<defs><marker id="a" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="${c.edge}"/></marker></defs>`,
    `<rect width="100%" height="100%" fill="${c.bg}"/>`,
  );
  const byId = new Map(boxes.map((b) => [b.id, b]));
  for (const l of links) {
    let d = "";
    if (l.source === l.target) {
      const p = layout.pos.get(l.source);
      const b = byId.get(l.source);
      if (p && b) d = `M${p.x + b.width},${p.y + 12} h22 v18 h-22`;
    } else {
      const pts = layout.routes.get(l.id) ?? [];
      d = pts.map((pt, i) => `${i ? "L" : "M"}${pt.x},${pt.y}`).join(" ");
    }
    if (d) out.push(`<path d="${d}" fill="none" stroke="${c.edge}" stroke-width="1.25"${l.edge.inferred ? ' stroke-dasharray="5 4"' : ""} marker-end="url(#a)"/>`);
  }
  for (const b of boxes) {
    const p = layout.pos.get(b.id);
    if (!p) continue;
    const t = b.table;
    out.push(`<g transform="translate(${p.x},${p.y})">`);
    out.push(`<rect width="${b.width}" height="${b.height}" rx="6" fill="${c.bg}" stroke="${c.line}"${b.external ? ' stroke-dasharray="4 3"' : ""}/>`);
    // Header: rounded at the top only, then a divider.
    out.push(`<path d="M0.5,6.5 a6,6 0 0 1 6,-6 H${b.width - 6.5} a6,6 0 0 1 6,6 V${HEAD} H0.5 z" fill="${c.head}"/>`);
    out.push(`<path d="M0.5,${HEAD} H${b.width - 0.5}" stroke="${c.line}"/>`);
    out.push(`<text x="10" y="21" font-weight="600" fill="${c.text}">${esc(fit(t.name, b.width - 20))}</text>`);
    if (b.external) out.push(`<text x="${b.width - 10}" y="21" text-anchor="end" fill="${c.muted}">${esc(t.schema)}</text>`);
    t.columns.slice(0, MAX_COLUMNS).forEach((col, i) => {
      const y = HEAD + 3 + i * ROW + 15;
      const key = col.pk ? "PK" : b.fk.has(col.name) ? "FK" : "";
      if (key) out.push(`<text x="10" y="${y}" font-size="8" font-weight="600" fill="${col.pk ? c.pk : c.muted}">${key}</text>`);
      out.push(`<text x="28" y="${y}" fill="${c.text}">${esc(fit(col.name, 120))}</text>`);
      out.push(`<text x="${b.width - 10}" y="${y}" text-anchor="end" font-family='${MONO}' font-size="11" fill="${c.muted}">${esc(fit(col.type + (col.nullable ? "?" : ""), 100))}</text>`);
    });
    const more = t.columns.length - MAX_COLUMNS;
    if (more > 0) out.push(`<text x="28" y="${HEAD + 3 + MAX_COLUMNS * ROW + 15}" fill="${c.muted}">+${more} more</text>`);
    out.push(`</g>`);
  }
  out.push(`</svg>`);
  return out.join("\n");
}

/** Browsers cap canvas size; keep PNGs within it by scaling down. */
const MAX_PNG_SIDE = 8192;

/** Rasterise the SVG at up to 2× for sharpness. */
export async function svgToPng(svg: string, width: number, height: number): Promise<Uint8Array> {
  const scale = Math.min(2, MAX_PNG_SIDE / Math.max(width, height));
  const img = new Image();
  // data: URL, not blob:, which the CSP's img-src does not allow.
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas unavailable");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  if (!blob) throw new Error("PNG encoding failed");
  return new Uint8Array(await blob.arrayBuffer());
}

/** Save to ~/Downloads through the backend; returns the saved path. */
export function saveExport(name: string, bytes: Uint8Array): Promise<string> {
  return invoke<string>("export_file", bytes, { headers: { "x-file-name": name } });
}
