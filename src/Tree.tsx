import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Columns3, Database, Eye, FolderTree, Layers, Table2 } from "lucide-react";
import { asApiError, type TreeNode } from "./api";
import { shortType } from "./grid/columns";
import { TreeSkeleton } from "./ui";

const KIND_ICON: Record<string, typeof Table2> = {
  schema: FolderTree,
  database: Database,
  table: Table2,
  foreign: Table2,
  view: Eye,
  matview: Eye,
  collection: Layers,
  column: Columns3,
};

/** Nodes that open as a tab. A click opens them; their columns expand only via the chevron or Arrow Right. */
const OPENABLE = new Set(["table", "foreign", "view", "matview", "collection"]);

/** Stable id of a tree path (also the format of `selected`, `openPaths` and `reveal`). */
export const pathId = (path: string[]) => path.join("\u0000");

interface Props {
  load: (path: string[]) => Promise<TreeNode[]>;
  onOpen: (path: string[], node: TreeNode) => void;
  selected?: string;
  filter?: string;
  /** Depth whose nodes the filter applies to (default 1: tables under a schema). */
  filterDepth?: number;
  /** Paths (see `pathId`) that start expanded. Read when a node first mounts. */
  openPaths?: ReadonlySet<string>;
  /** A path to expand and scroll into view; change it to reveal another one. */
  reveal?: string;
  onToggle?: (path: string[], open: boolean) => void;
  onContextMenu?: (path: string[], node: TreeNode, x: number, y: number) => void;
  /** Extra content at the end of a row (status dots, swatches). */
  decorate?: (path: string[], node: TreeNode) => ReactNode;
  /** Quick actions shown on the row under the pointer (or focused). */
  actions?: (path: string[], node: TreeNode) => { label: string; icon: ReactNode; onClick: () => void }[];
  /** Order of a level's nodes (e.g. pinned first). Applied on every render, so no reload is needed. */
  order?: (path: string[], nodes: TreeNode[]) => TreeNode[];
  /** Extra class for a row (e.g. a database that isn't open yet). */
  rowClass?: (path: string[], node: TreeNode) => string | undefined;
  /** Changes when anything the callbacks read has changed (the tree is memoized). */
  revision?: string;
  /** Reload counter for a path's children; when it changes they are fetched again. */
  epochOf?: (path: string[]) => number;
}

const TYPE_AHEAD_MS = 500;

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** Memoized: re-renders only when its props change (pass stable callbacks and a `revision`). */
export const Tree = memo(function Tree(props: Props) {
  const typed = useRef({ text: "", at: 0 });
  // Arrow keys move between visible rows; typing jumps to the next row starting with the typed text.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".tree-item")];
    const i = rows.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (j: number) => {
      e.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, j))]?.focus();
    };
    if (e.key === "ArrowDown") return focus(i + 1);
    if (e.key === "ArrowUp") return focus(i < 0 ? rows.length - 1 : i - 1);
    if (e.key === "Home") return focus(0);
    if (e.key === "End") return focus(rows.length - 1);
    if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey || e.key === " ") return;
    const now = Date.now();
    const t = typed.current;
    t.text = now - t.at > TYPE_AHEAD_MS ? e.key.toLowerCase() : t.text + e.key.toLowerCase();
    t.at = now;
    const name = (b: HTMLButtonElement) => b.querySelector(".tree-name")?.textContent?.toLowerCase() ?? "";
    // A fresh single letter moves past the current row; a growing prefix may stay on it.
    const start = t.text.length === 1 ? i + 1 : Math.max(i, 0);
    const order = [...rows.slice(start), ...rows.slice(0, start)];
    const hit = order.find((b) => name(b).startsWith(t.text));
    if (hit) {
      e.preventDefault();
      hit.focus();
    }
  };
  return (
    <div className="tree" role="tree" onKeyDown={onKeyDown}>
      <Children path={[]} depth={0} {...props} />
    </div>
  );
});

function Children({ path, depth, ...rest }: Props & { path: string[]; depth: number }) {
  const [nodes, setNodes] = useState<TreeNode[]>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const epoch = rest.epochOf?.(path) ?? 0;

  useEffect(() => {
    let live = true;
    setError(undefined);
    rest
      .load(path)
      .then((n) => live && setNodes(n))
      .catch((e) => live && setError(asApiError(e).message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathId(path), epoch, attempt]);

  if (error)
    return (
      <div className="tree-msg error" style={{ paddingLeft: 12 + depth * 14 }}>
        {error}{" "}
        <button className="link-btn" onClick={() => setAttempt((n) => n + 1)}>
          Retry
        </button>
      </div>
    );
  if (!nodes) return <TreeSkeleton indent={26 + depth * 14} />;
  const q = depth === (rest.filterDepth ?? 1) ? rest.filter?.trim().toLowerCase() : undefined;
  const ordered = rest.order ? rest.order(path, nodes) : nodes;
  const shown = q ? ordered.filter((n) => n.name.toLowerCase().includes(q)) : ordered;
  if (!shown.length)
    return (
      <div className="tree-msg muted" style={{ paddingLeft: 12 + depth * 14 }}>
        {q && ordered.length ? `No matches for “${rest.filter?.trim()}”` : "Empty"}
      </div>
    );
  return (
    <>
      {shown.map((n) => (
        <Item key={n.name} node={n} path={[...path, n.name]} depth={depth} {...rest} />
      ))}
    </>
  );
}

function Item({ node, path, depth, ...rest }: Props & { node: TreeNode; path: string[]; depth: number }) {
  const id = pathId(path);
  const [open, setOpenState] = useState(() => !node.leaf && !!rest.openPaths?.has(id));
  const ref = useRef<HTMLButtonElement>(null);
  const Icon = KIND_ICON[node.kind] ?? Table2;
  const openable = OPENABLE.has(node.kind);
  const setOpen = (next: boolean) => {
    if (next === open) return;
    setOpenState(next);
    rest.onToggle?.(path, next);
  };

  useEffect(() => {
    if (rest.reveal !== id) return;
    if (!node.leaf && !open) setOpen(true);
    ref.current?.scrollIntoView?.({ block: "nearest" });
    ref.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rest.reveal, id]);

  return (
    <>
      <button
        ref={ref}
        role="treeitem"
        aria-level={depth + 1}
        aria-selected={rest.selected === id}
        className={`tree-item ${rest.selected === id ? "active" : ""} kind-${node.kind} ${rest.rowClass?.(path, node) ?? ""}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={(e) => {
          // A double-click is two clicks: act on the first only, so it does not open then collapse.
          if (e.detail > 1) return;
          if (!node.leaf && !openable) setOpen(!open);
          rest.onOpen(path, node);
        }}
        onContextMenu={
          rest.onContextMenu &&
          ((e) => {
            e.preventDefault();
            rest.onContextMenu!(path, node, e.clientX, e.clientY);
          })
        }
        onKeyDown={(e) => {
          if (node.leaf) return;
          if (e.key === "ArrowRight" && !open) (e.preventDefault(), setOpen(true));
          else if (e.key === "ArrowLeft" && open) (e.preventDefault(), setOpen(false));
        }}
        title={node.detail ? `${node.name} · ${node.detail}` : node.name}
        aria-expanded={node.leaf ? undefined : open}
      >
        <span
          className="chev-hit"
          aria-hidden
          onClick={(e) => {
            if (node.leaf) return;
            // The chevron only expands or collapses; it never opens a tab.
            e.stopPropagation();
            if (e.detail <= 1) setOpen(!open);
          }}
        >
          <ChevronRight size={12} className={`chev ${open ? "open" : ""} ${node.leaf ? "hidden" : ""}`} />
        </span>
        <Icon size={node.kind === "database" ? 14 : 13} className="tree-icon" />
        <span className="tree-name">{node.name}</span>
        {node.detail && <span className="tree-detail">{node.kind === "column" ? shortType(node.detail) : node.detail}</span>}
        {!node.detail && node.rows != null && (
          <span className="tree-count" title={`About ${node.rows.toLocaleString()} rows (server estimate)`}>
            {compact.format(node.rows)}
          </span>
        )}
        {rest.decorate?.(path, node)}
        {rest.actions && (
          <span className="tree-actions">
            {rest.actions(path, node).map((a) => (
              <span
                key={a.label}
                role="button"
                tabIndex={-1}
                className="tree-action"
                title={a.label}
                aria-label={a.label}
                onClick={(e) => {
                  e.stopPropagation();
                  a.onClick();
                }}
                onDoubleClick={(e) => e.stopPropagation()}
              >
                {a.icon}
              </span>
            ))}
          </span>
        )}
      </button>
      {open && !node.leaf && <Children path={path} depth={depth + 1} {...rest} />}
    </>
  );
}
