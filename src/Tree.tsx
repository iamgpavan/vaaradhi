import { useEffect, useState } from "react";
import { ChevronRight, Columns3, Database, Eye, FolderTree, Layers, Loader2, Table2 } from "lucide-react";
import { asApiError, type TreeNode } from "./api";
import { shortType } from "./grid/columns";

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

interface Props {
  load: (path: string[]) => Promise<TreeNode[]>;
  onOpen: (path: string[], node: TreeNode) => void;
  selected?: string;
  filter?: string;
}

export function Tree({ load, onOpen, selected, filter }: Props) {
  return (
    <div className="tree">
      <Children path={[]} load={load} onOpen={onOpen} selected={selected} filter={filter} depth={0} />
    </div>
  );
}

function Children({ path, depth, ...rest }: Props & { path: string[]; depth: number }) {
  const [nodes, setNodes] = useState<TreeNode[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    rest
      .load(path)
      .then(setNodes)
      .catch((e) => setError(asApiError(e).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path.join("\u0000")]);

  if (error) return <div className="tree-msg error" style={{ paddingLeft: 12 + depth * 14 }}>{error}</div>;
  if (!nodes)
    return (
      <div className="tree-msg" style={{ paddingLeft: 12 + depth * 14 }}>
        <Loader2 size={12} className="spin" />
      </div>
    );
  const q = depth === 1 ? rest.filter?.trim().toLowerCase() : undefined;
  const shown = q ? nodes.filter((n) => n.name.toLowerCase().includes(q)) : nodes;
  if (!shown.length) return <div className="tree-msg muted" style={{ paddingLeft: 12 + depth * 14 }}>Empty</div>;
  return (
    <>
      {shown.map((n) => (
        <Item key={n.name} node={n} path={[...path, n.name]} depth={depth} {...rest} />
      ))}
    </>
  );
}

function Item({ node, path, depth, ...rest }: Props & { node: TreeNode; path: string[]; depth: number }) {
  const [open, setOpen] = useState(false);
  const Icon = KIND_ICON[node.kind] ?? Table2;
  const id = path.join("\u0000");
  const openable = OPENABLE.has(node.kind);
  return (
    <>
      <button
        className={`tree-item ${rest.selected === id ? "active" : ""} kind-${node.kind}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={(e) => {
          // A double-click is two clicks: act on the first only, so it does not open then collapse.
          if (e.detail > 1) return;
          if (!node.leaf && !openable) setOpen((o) => !o);
          rest.onOpen(path, node);
        }}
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
            if (e.detail <= 1) setOpen((o) => !o);
          }}
        >
          <ChevronRight size={12} className={`chev ${open ? "open" : ""} ${node.leaf ? "hidden" : ""}`} />
        </span>
        <Icon size={13} className="tree-icon" />
        <span className="tree-name">{node.name}</span>
        {node.detail && <span className="tree-detail">{node.kind === "column" ? shortType(node.detail) : node.detail}</span>}
      </button>
      {open && !node.leaf && <Children path={path} depth={depth + 1} {...rest} />}
    </>
  );
}
