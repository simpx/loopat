/**
 * Context tab. Layout/visuals + behavior ported from
 * phase1-prototype/src/pages/context.tsx (VaultPane + DocView).
 *   - sub-nav: Knowledge / Notes / Personal / Repos (Agents skipped)
 *   - VaultPane: tree (left) + DocView (right)
 *   - DocView read mode: markdown + wikilinks + Backlinks panel (right w-64)
 *   - DocView edit mode: split source (CodeMirror) + live preview
 *   - Header buttons: distill (notes), edit by loop (non-secret), edit (non-knowledge)
 *   - Save → auto-commit (server side)
 */
import {
  NavLink,
  useParams,
  useNavigate,
  useSearchParams,
  useOutletContext,
} from "react-router-dom";
import { Trans, useTranslation } from "react-i18next";
import {
  vaultList,
  vaultListResult,
  vaultFlatList,
  vaultRead,
  vaultWrite,
  saveNotes,
  notesBehind,
  refreshNotes,
  pullPersonalVault,
  pushPersonalVault,
  vaultCreateFile,
  vaultCreateFolder,
  vaultDeleteFile,
  vaultBacklinks,
  getContextRepos,
  putContextRepos,
  syncStatus,
  syncPull,
  syncPush,
  getPersonalStatus,
  type VaultEntry,
  type VaultId,
  type ContextRepoSpec,
  type ContextRepoRoster,
  type Backlink,
  type SyncResource,
  type RepoSyncStatus,
  type PersonalStatus,
  listKnowledgeProposals,
  mergeKnowledgeProposal,
  requestKnowledgeReview,
  discardKnowledgeProposal,
  type KnowledgeProposal,
} from "../api";
import {
  useEffect,
  useState,
  useCallback,
  useRef,
  type FormEvent,
} from "react";
import { useWorkspace } from "../ctx";
import { useIsMobile } from "../lib/useIsMobile";
import { lazy, Suspense } from "react";
const CodeEditor = lazy(() =>
  import("../components/markdown/CodeEditor").then((m) => ({
    default: m.CodeEditor,
  })),
);
const Markdown = lazy(() =>
  import("../components/markdown/Markdown").then((m) => ({
    default: m.Markdown,
  })),
);
const MilkdownEditor = lazy(() =>
  import("../components/markdown/MilkdownEditor").then((m) => ({
    default: m.MilkdownEditor,
  })),
);
import {
  PanelLeftClose,
  PanelLeftOpen,
  Trash2,
  File,
  Eye,
  FilePlus,
  FolderPlus,
  Upload,
  RefreshCw,
  Maximize2,
  Minimize2,
} from "lucide-react";
import {
  Tree,
  type TreeNodeData,
  type TreeContextAction,
} from "../components/Tree";

type SubId = VaultId;

const SUBS: { id: SubId; labelKey: string }[] = [
  { id: "knowledge", labelKey: "contextPage.subs.knowledge" },
  { id: "notes", labelKey: "contextPage.subs.notes" },
  { id: "personal", labelKey: "contextPage.subs.personal" },
  { id: "repos", labelKey: "contextPage.subs.repos" },
];

const VALID = new Set<SubId>(["knowledge", "notes", "personal", "repos"]);

export function ContextPage() {
  const { t: i18nT } = useTranslation();
  const { sub } = useParams<{ sub: string }>();
  const [searchParams] = useSearchParams();
  const active = (VALID.has(sub as SubId) ? sub : "knowledge") as SubId;
  const initialFile = searchParams.get("file") || undefined;
  const initialEditing = searchParams.get("edit") === "1";

  return (
    <div className="flex flex-col h-full w-full">
      <nav className="flex items-center gap-1 px-3 h-9 shrink-0 border-b border-gray-200 bg-white">
        {SUBS.map((s) => (
          <NavLink
            key={s.id}
            to={`/context/${s.id}`}
            className={({ isActive }) =>
              isActive
                ? "h-7 px-2.5 rounded flex items-center gap-1.5 text-xs bg-gray-100 text-gray-900"
                : "h-7 px-2.5 rounded flex items-center gap-1.5 text-xs text-gray-500 hover:bg-gray-50 hover:text-gray-900"
            }
          >
            <span>{i18nT(s.labelKey)}</span>
          </NavLink>
        ))}
      </nav>
      <div className="flex-1 min-h-0 min-w-0">
        {active === "repos" ? (
          <ReposPane />
        ) : (
          <VaultPane
            key={active}
            vault={active as VaultId}
            initialFile={initialFile}
            initialEditing={initialEditing}
          />
        )}
      </div>
    </div>
  );
}

// ============================================================================
// VaultPane: left tree + right DocView
// ============================================================================

const VAULT_TAGLINE: Record<VaultId, string> = {
  knowledge: "workspace's distilled materials",
  notes: "workspace · public",
  personal: "yours · private",
  repos: "registered code repos",
};

// Sidebar-footer widget that drives /api/sync/<resource>/{status,pull,push}.
// ff-only on both directions; on conflict the API returns 400 and we surface
// the error text. `canPush=false` hides the Push button (used for repos).
function SyncWidget({
  resource,
  canPush = true,
}: {
  resource: SyncResource;
  canPush?: boolean;
}) {
  const { t: i18nT } = useTranslation();
  const [status, setStatus] = useState<RepoSyncStatus | null>(null);
  const [busy, setBusy] = useState<"pull" | "push" | "status" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    setBusy("status");
    const s = await syncStatus(resource);
    setStatus(s);
    setBusy(null);
  }, [resource]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const onPull = async () => {
    setBusy("pull");
    setMsg(null);
    const r = await syncPull(resource);
    setBusy(null);
    setMsg(
      r.ok
        ? { ok: true, text: r.message ?? "pulled" }
        : { ok: false, text: r.error ?? "pull failed" },
    );
    if (r.ok) void refresh();
  };
  const onPush = async () => {
    setBusy("push");
    setMsg(null);
    const r = await syncPush(resource);
    setBusy(null);
    setMsg(
      r.ok
        ? { ok: true, text: r.message ?? "pushed" }
        : { ok: false, text: r.error ?? "push failed" },
    );
    if (r.ok) void refresh();
  };

  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const noRemote = status && !status.hasRemote;

  return (
    <div className="px-3 py-1.5 border-t border-gray-200 flex flex-col gap-1 text-[11px]">
      <div className="flex items-center gap-2">
        {noRemote ? (
          <span className="text-gray-400">
            {i18nT("auto.pages.ContextPage.no_remote")}
          </span>
        ) : (
          <>
            <span
              className={ahead > 0 ? "text-emerald-700" : "text-gray-400"}
              title={i18nT("auto.pages.ContextPage.unpushed_commits")}
            >
              ↑{ahead}
            </span>
            <span
              className={behind > 0 ? "text-amber-700" : "text-gray-400"}
              title={i18nT("auto.pages.ContextPage.unpulled_commits")}
            >
              ↓{behind}
            </span>
            {status && status.uncommitted > 0 && (
              <span
                className="text-red-600"
                title={i18nT(
                  "auto.pages.ContextPage.uncommitted_changes_in_primary",
                )}
              >
                ! {status.uncommitted}
              </span>
            )}
            <button
              onClick={() => void refresh()}
              disabled={busy !== null}
              className="ml-auto text-gray-400 hover:text-gray-700 disabled:opacity-50"
              title={i18nT("auto.pages.ContextPage.refresh_status")}
            >
              ↻
            </button>
          </>
        )}
      </div>
      {!noRemote && (
        <div className="flex items-center gap-1">
          <button
            onClick={onPull}
            disabled={busy !== null || behind === 0}
            className="px-1.5 h-5 rounded border border-gray-200 hover:bg-gray-100 text-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy === "pull" ? "pulling…" : "pull"}
          </button>
          {canPush && (
            <button
              onClick={onPush}
              disabled={busy !== null || ahead === 0}
              className="px-1.5 h-5 rounded border border-gray-200 hover:bg-gray-100 text-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {busy === "push" ? "pushing…" : "push"}
            </button>
          )}
          {msg && (
            <span
              className={
                "truncate flex-1 min-w-0 " +
                (msg.ok ? "text-emerald-700" : "text-red-600")
              }
              title={msg.text}
            >
              {msg.text}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// Enterprise (managed-repo) personal-vault sync widget. Drives the managed
// personal repo's pull/push via getPersonalStatus / pullPersonalVault /
// pushPersonalVault — only shown when the personal vault is imported and has a
// remote. Kept inner-only; upstream has no managed personal repo.
function PersonalSyncWidget() {
  const { t: i18nT } = useTranslation();
  const [status, setStatus] = useState<PersonalStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<"pull" | "push" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    void getPersonalStatus().then((s) => {
      setStatus(s);
      setLoaded(true);
    });
  }, []);

  const onPull = async () => {
    setBusy("pull");
    setMsg(null);
    const r = await pullPersonalVault();
    setBusy(null);
    if (r.ok) setMsg({ ok: true, text: r.message ?? "pulled" });
    else if (r.conflict && r.files?.length)
      setMsg({
        ok: false,
        text: i18nT("auto.pages.ContextPage.conflicts_resolve_in_settings"),
      });
    else setMsg({ ok: false, text: r.error ?? "pull failed" });
  };
  const onPush = async () => {
    setBusy("push");
    setMsg(null);
    const r = await pushPersonalVault();
    setBusy(null);
    if (r.ok) setMsg({ ok: true, text: r.message ?? "pushed" });
    else if (r.needsPull)
      setMsg({
        ok: false,
        text: i18nT("auto.pages.ContextPage.needs_pull_first"),
      });
    else setMsg({ ok: false, text: r.error ?? "push failed" });
  };

  if (!loaded) return null;
  const noRemote = !status?.imported || !status?.personalRepo;

  return (
    <div className="px-3 py-1.5 border-t border-gray-200 flex flex-col gap-1 text-[11px]">
      {noRemote ? (
        <span className="text-gray-400">
          {i18nT("auto.pages.ContextPage.no_remote")}
        </span>
      ) : (
        <div className="flex items-center gap-1">
          <button
            onClick={onPull}
            disabled={busy !== null}
            className="px-1.5 h-5 rounded border border-gray-200 hover:bg-gray-100 text-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy === "pull" ? "pulling…" : "pull"}
          </button>
          <button
            onClick={onPush}
            disabled={busy !== null}
            className="px-1.5 h-5 rounded border border-gray-200 hover:bg-gray-100 text-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy === "push" ? "pushing…" : "push"}
          </button>
          {msg && (
            <span
              className={
                "truncate flex-1 min-w-0 " +
                (msg.ok ? "text-emerald-700" : "text-red-600")
              }
              title={msg.text}
            >
              {msg.text}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// Knowledge proposals — the review&merge half of the gated promote
// (docs/context-flow.md "Gates"). Loops commit knowledge onto their local
// loop/<id> ref and stop; this widget lists those proposals and lets the
// driver merge (fetch→merge→push with their key) or discard each.
function ProposalsWidget({ onMerged }: { onMerged: () => void }) {
  const { t: i18nT } = useTranslation();
  const [proposals, setProposals] = useState<KnowledgeProposal[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{
    ok: boolean;
    text: string;
    url?: string;
  } | null>(null);

  const refresh = useCallback(async () => {
    setProposals(await listKnowledgeProposals());
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (proposals.length === 0) return null;
  return (
    <div className="px-3 py-1.5 border-t border-gray-200 flex flex-col gap-1 text-[11px]">
      <div className="text-gray-500 font-medium">
        {i18nT("auto.pages.ContextPage.proposals_review_amp_merge")}
      </div>
      {proposals.map((p) => (
        <div key={p.branch} className="flex items-center gap-1.5">
          <span
            className="truncate flex-1 min-w-0 text-gray-700"
            title={p.subjects.join("\n")}
          >
            {p.remote && (
              <span
                className="text-amber-600"
                title={i18nT(
                  "auto.pages.ContextPage.proposal_pushed_from_another_machine",
                )}
              >
                ⇅{" "}
              </span>
            )}
            {p.branch.replace(/^loop\//, "").slice(0, 8)} ·{" "}
            {p.subjects[0] ?? ""} {p.ahead > 1 ? `(+${p.ahead - 1})` : ""}
          </span>
          {/* merge — direct landing for users with write access; on no-write it
              reports needsReview and points to “request review”. */}
          <button
            onClick={async () => {
              setBusy(p.branch);
              setMsg(null);
              const r = await mergeKnowledgeProposal(p.branch);
              setBusy(null);
              if (r.ok) {
                onMerged();
                void refresh();
              } else if (r.needsReview)
                setMsg({
                  ok: false,
                  text: i18nT(
                    "auto.pages.ContextPage.no_write_access_use_request_review",
                  ),
                });
              else setMsg({ ok: false, text: r.error ?? "merge failed" });
            }}
            disabled={busy !== null}
            className="px-1.5 h-5 rounded border border-emerald-300 text-emerald-700 hover:bg-emerald-50 disabled:opacity-40"
          >
            {busy === p.branch ? "merging…" : "merge"}
          </button>
          {/* request review — always available (even write-access users may want
              a human review before landing). Pushes the branch + opens a PR/MR. */}
          <button
            onClick={async () => {
              setBusy(p.branch);
              setMsg(null);
              const r = await requestKnowledgeReview(p.branch);
              setBusy(null);
              void refresh();
              if (r.ok && r.url)
                setMsg({
                  ok: true,
                  text: i18nT("auto.pages.ContextPage.review_opened"),
                  url: r.url,
                });
              else if (r.ok)
                setMsg({
                  ok: true,
                  text: i18nT(
                    "auto.pages.ContextPage.branch_pushed_open_a_pr_mr_by_hand",
                  ),
                });
              else
                setMsg({
                  ok: false,
                  text: r.needsAuth
                    ? `no access — request access to the knowledge repo${r.error ? ` (${r.error})` : ""}`
                    : (r.error ?? "request failed"),
                });
            }}
            disabled={busy !== null}
            className="px-1.5 h-5 rounded border border-sky-300 text-sky-700 hover:bg-sky-50 disabled:opacity-40"
          >
            {i18nT("auto.pages.ContextPage.request_review")}
          </button>
          <button
            onClick={async () => {
              setBusy(p.branch);
              setMsg(null);
              const r = await discardKnowledgeProposal(p.branch);
              setBusy(null);
              void refresh();
              if (!r.ok)
                setMsg({
                  ok: false,
                  text: r.needsAdmin
                    ? "only an admin can discard a remote proposal"
                    : (r.error ?? "discard failed"),
                });
            }}
            disabled={busy !== null}
            className="px-1.5 h-5 rounded border border-gray-200 text-gray-500 hover:bg-gray-100 disabled:opacity-40"
          >
            discard
          </button>
        </div>
      ))}
      {msg && (
        <span
          className={`truncate ${msg.ok ? "text-emerald-600" : "text-red-600"}`}
          title={msg.text}
        >
          {msg.text}
          {msg.url && (
            <>
              {" "}
              ·{" "}
              <a
                href={msg.url}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                open
              </a>
            </>
          )}
        </span>
      )}
    </div>
  );
}

// notes is edited through a per-user UI-loop worktree. This bar polls how far
// behind origin you are (every 5s — a hint, never an auto-refresh) and offers a
// manual Refresh (ff-pull). On open it pulls once to start from the latest.
function NotesSyncBar({ onRefreshed }: { onRefreshed: () => void }) {
  const { t } = useTranslation();
  const [behind, setBehind] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const onRefreshedRef = useRef(onRefreshed);
  onRefreshedRef.current = onRefreshed;

  const doRefresh = useCallback(async () => {
    setBusy(true);
    setMsg(null);
    const r = await refreshNotes();
    setBusy(false);
    if (r.ok) {
      setBehind(0);
      onRefreshedRef.current();
    } else if (r.diverged) setMsg(t("context.unsavedBeforeRefresh"));
    else setMsg(r.error ?? t("common.refreshFailed"));
  }, [t]);

  // On open: pull once to start from the latest.
  useEffect(() => {
    void doRefresh();
  }, [doRefresh]);

  // Poll how far behind origin we are, every 5s. No auto-refresh — just the hint.
  useEffect(() => {
    const tick = () =>
      notesBehind()
        .then(setBehind)
        .catch(() => {});
    tick();
    const id = setInterval(tick, 5000);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="px-3 py-2 border-t border-gray-200 flex flex-col gap-1.5 text-[11px]">
      {behind > 0 ? (
        <div className="flex items-center justify-between gap-2 bg-amber-50 border border-amber-200 rounded px-2 py-1 text-amber-800">
          <span>{t("context.remoteUpdated", { count: behind })}</span>
          <button
            type="button"
            onClick={doRefresh}
            disabled={busy}
            className="px-2 py-0.5 rounded bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {busy ? t("common.refreshing") : t("common.refresh")}
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 text-gray-400">
          <span>{t("common.upToDate")}</span>
          <button
            type="button"
            onClick={doRefresh}
            disabled={busy}
            className="text-gray-500 hover:text-gray-900 underline disabled:opacity-50"
          >
            {busy ? t("common.refreshing") : t("common.refresh")}
          </button>
        </div>
      )}
      {msg && <div className="text-amber-700">{msg}</div>}
    </div>
  );
}

function VaultPane({
  vault,
  initialFile,
  initialEditing,
}: {
  vault: VaultId;
  initialFile?: string;
  initialEditing?: boolean;
}) {
  const { t: i18nT } = useTranslation();
  const { t } = useTranslation();
  const [tree, setTree] = useState<VaultEntry[]>([]);
  const [flat, setFlat] = useState<VaultEntry[]>([]);
  // knowledge/notes per-user clone failure (e.g. SSH key lacks repo read access)
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [pickedPath, setPickedPath] = useState<string | null>(
    initialFile ?? null,
  );
  const [searchParams, setSearchParams] = useSearchParams();

  // Sync pickedPath to the URL so navigation is reflected in the address bar.
  // Guard against loops: skip if URL already has the same file.
  useEffect(() => {
    const current = searchParams.get("file") ?? null;
    if (current === pickedPath) return;
    if (pickedPath) {
      setSearchParams({ file: pickedPath }, { replace: true });
    } else {
      setSearchParams({}, { replace: true });
    }
  }, [pickedPath, searchParams, setSearchParams]);
  const [reloadKey, setReloadKey] = useState(0);
  const [showNewFile, setShowNewFile] = useState<{
    initialPath: string;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [creating, setCreating] = useState<{
    type: "file" | "folder";
    path: string;
  } | null>(null);
  const [newName, setNewName] = useState("");
  const isMobile = useIsMobile();
  const { mobileChromeVisible } = useOutletContext<{
    mobileChromeVisible: boolean;
  }>();

  // initialize expansion and file selection from ?file= query param
  const initRef = useRef(false);
  if (!initRef.current && initialFile) {
    initRef.current = true;
    const treeId = `vault-${vault}`;
    const parentDir = initialFile.includes("/")
      ? initialFile.substring(0, initialFile.lastIndexOf("/"))
      : "";
    if (parentDir) {
      try {
        const key = "loopat:tree:expanded:" + treeId;
        const raw = localStorage.getItem(key);
        const expanded: string[] = raw ? JSON.parse(raw) : [];
        for (
          let p = parentDir;
          p;
          p = p.includes("/") ? p.substring(0, p.lastIndexOf("/")) : ""
        ) {
          if (!expanded.includes(p)) expanded.push(p);
        }
        localStorage.setItem(key, JSON.stringify(expanded));
      } catch {}
    }
  }

  useEffect(() => {
    vaultListResult(vault).then(({ entries, cloneError }) => {
      setTree(entries);
      setCloneError(cloneError ?? null);
      setPickedPath((prev) => {
        // Keep the initial file from URL even if it's not in the listing
        // (e.g. .loopat/config.json from Settings → "edit raw").
        if (prev) return prev;
        const first = entries.find(
          (e) => e.type === "file" && e.path.endsWith(".md"),
        );
        return first ? first.path : null;
      });
    });
    vaultFlatList(vault).then(setFlat);
    setQuery("");
  }, [vault, reloadKey]);

  // Background sync on entering a vault: the point-open shows the local cache
  // instantly (above), then we sync from origin in the background and, only if
  // something changed, bump reloadKey once so the tree refetches. Depends on
  // [vault] only (NOT reloadKey) so it fires on entry, not in a loop. Same UX
  // for all three; the mechanism differs by structure:
  //   - knowledge / personal: fetch+ff the main repo
  //   - notes: ff the UI-loop worktree to origin/main (check `behind` first)
  // (repos is a roster, not a file tree — handled by ReposPane.)
  useEffect(() => {
    let cancelled = false;
    const bump = () => {
      if (!cancelled) setReloadKey((k) => k + 1);
    };
    if (vault === "knowledge") {
      syncPull("knowledge").then((r) => {
        if (r.ok && (r.message ?? "").toLowerCase() !== "already up to date")
          bump();
      });
    } else if (vault === "notes") {
      notesBehind().then((n) => {
        if (n > 0)
          refreshNotes().then((r) => {
            if (r.ok) bump();
          });
      });
    } else if (vault === "personal") {
      // Clean ff only — if the pull would conflict / needs a stash (local edits),
      // stay on the local copy silently rather than disrupt the user.
      pullPersonalVault().then((r) => {
        if (r.ok && (r.files?.length ?? 0) > 0) bump();
      });
    }
    return () => {
      cancelled = true;
    };
  }, [vault]);

  const onCreate = async (path: string) => {
    const r = await vaultCreateFile(vault, path);
    if (r.ok) {
      setShowNewFile(null);
      setReloadKey((k) => k + 1);
      setPickedPath(path);
    } else {
      alert(`failed: ${r.error}`);
    }
  };

  const handleAddInDir = useCallback((node: TreeNodeData) => {
    // Pre-fill with `<dir>/` so user only types the filename. Trailing slash
    // makes the cursor land where the user starts typing.
    setShowNewFile({ initialPath: node.path ? node.path + "/" : "" });
  }, []);

  const handleCreate = async () => {
    if (!creating || !newName.trim()) {
      setCreating(null);
      return;
    }
    const targetPath = creating.path + "/" + newName.trim();
    if (creating.type === "file") {
      const r = await vaultCreateFile(vault, targetPath);
      if (!r.ok) {
        alert(`create failed: ${r.error}`);
        return;
      }
    } else {
      const r = await vaultCreateFolder(vault, targetPath);
      if (!r.ok) {
        alert(`create failed: ${r.error}`);
        return;
      }
    }
    setCreating(null);
    setNewName("");
    setReloadKey((k) => k + 1);
  };

  const handleAction = useCallback(
    (action: string, node: TreeNodeData) => {
      if (action === "view") {
        setPickedPath(node.path);
      } else if (action === "new-file" || action === "new-folder") {
        setCreating({
          type: action === "new-file" ? "file" : "folder",
          path: node.path,
        });
        setNewName("");
      } else if (action === "delete") {
        const msg = isSecretFile(vault, node.path)
          ? `Delete encrypted credential "${node.name}"? This cannot be undone.`
          : isSecretsFolder(vault, node.path)
            ? `Delete folder "${node.name}"? Only works if the folder is empty.`
            : `Delete "${node.name}"?`;
        if (!confirm(msg)) return;
        vaultDeleteFile(vault, node.path).then((r) => {
          if (r.ok) {
            setPickedPath((p) => (p === node.path ? null : p));
            setReloadKey((k) => k + 1);
          } else {
            alert(`delete failed: ${r.error}`);
          }
        });
      }
    },
    [vault],
  );

  const getContextActions = useCallback(
    (
      node: TreeNodeData,
      ctx: { children: TreeNodeData[] | null },
    ): TreeContextAction[] => {
      if (vault === "knowledge") return [];
      if (node.type === "dir") {
        if (isSecretsFolder(vault, node.path)) {
          // Encrypted dir (vaults container, vault root, or any dir inside one):
          // building out the credential tree is fine; Delete only appears when
          // we've confirmed the dir is empty (children loaded, length === 0) so
          // users can't even attempt to wipe a still-wired credential bundle.
          // Server also uses rmdir as a backstop — but hiding the action keeps
          // the UI honest about what's possible.
          const empty = ctx.children !== null && ctx.children.length === 0;
          return [
            {
              label: i18nT("auto.pages.ContextPage.new_file"),
              icon: <FilePlus size={12} />,
              action: "new-file",
            },
            {
              label: i18nT("auto.pages.ContextPage.new_folder"),
              icon: <FolderPlus size={12} />,
              action: "new-folder",
            },
            ...(empty
              ? [
                  {
                    label: i18nT("auto.pages.ContextPage.delete"),
                    icon: <Trash2 size={12} />,
                    action: "delete",
                    danger: true,
                  },
                ]
              : []),
          ];
        }
        return [
          {
            label: i18nT("auto.pages.ContextPage.new_file"),
            icon: <FilePlus size={12} />,
            action: "new-file",
          },
          {
            label: i18nT("auto.pages.ContextPage.new_folder"),
            icon: <FolderPlus size={12} />,
            action: "new-folder",
          },
          {
            label: i18nT("auto.pages.ContextPage.delete"),
            icon: <Trash2 size={12} />,
            action: "delete",
            danger: true,
          },
        ];
      }
      if (isSecretFile(vault, node.path)) {
        // Encrypted file: Delete only. No View (would expose redacted placeholder);
        // edit is reached via the row click → DocView's blind-overwrite path.
        return [
          {
            label: i18nT("auto.pages.ContextPage.delete"),
            icon: <Trash2 size={12} />,
            action: "delete",
            danger: true,
          },
        ];
      }
      return [
        {
          label: i18nT("auto.pages.ContextPage.view"),
          icon: <Eye size={12} />,
          action: "view",
        },
        {
          label: i18nT("auto.pages.ContextPage.delete"),
          icon: <Trash2 size={12} />,
          action: "delete",
          danger: true,
        },
      ];
    },
    [vault],
  );

  const handleLoadChildren = useCallback(
    (path: string) => {
      return vaultList(vault, path).then(
        (entries) => entries as TreeNodeData[],
      );
    },
    [vault],
  );

  const getNodeClassName = useCallback(
    (
      node: TreeNodeData,
      depth: number,
      isOpen: boolean,
      isPicked: boolean,
    ): string => {
      if (node.type === "dir") {
        const secretsFolder = isSecretsFolder(vault, node.path);
        if (secretsFolder) {
          return "w-full py-1.5 flex items-center gap-1.5 bg-amber-50/40 hover:bg-amber-50 text-left border-y border-amber-200/60 mt-1";
        }
        return "w-full py-1 flex items-center gap-1 hover:bg-gray-50 text-left";
      }
      const secret = isSecretFile(vault, node.path);
      return (
        "w-full py-1 flex items-center gap-2 text-left " +
        (isPicked
          ? "bg-gray-100"
          : secret
            ? "hover:bg-amber-50/50"
            : "hover:bg-gray-50")
      );
    },
    [vault],
  );

  const q = query.trim().toLowerCase();
  const searching = q.length > 0;
  const matches = searching
    ? flat.filter((e) => e.path.toLowerCase().includes(q)).slice(0, 60)
    : [];

  const sidebar = (
    <aside className="w-64 shrink-0 border-r border-gray-200 bg-white flex flex-col h-full">
      <div className="px-3 h-9 flex items-center gap-1 border-b border-gray-200">
        {isMobile && (
          <button
            onClick={() => setSidebarOpen(false)}
            className="text-gray-500 hover:text-gray-900 px-1 rounded hover:bg-gray-100 mr-1"
            title={i18nT("auto.pages.ContextPage.close_sidebar")}
          >
            <PanelLeftClose size={14} />
          </button>
        )}
        <SearchIcon />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={i18nT("auto.pages.ContextPage.search_files")}
          className="flex-1 min-w-0 bg-transparent outline-none text-[12px] text-gray-700 placeholder:text-gray-400"
        />
        {vault !== "knowledge" && (
          <button
            onClick={() => setShowNewFile({ initialPath: "" })}
            className="text-gray-500 hover:text-gray-900 px-1.5 rounded hover:bg-gray-100 text-xs"
            title={i18nT("auto.pages.ContextPage.new_file_2")}
          >
            +
          </button>
        )}
        <button
          onClick={() => setReloadKey((k) => k + 1)}
          className="text-gray-500 hover:text-gray-900 px-1.5 rounded hover:bg-gray-100 text-xs"
          title="refresh"
        >
          ↻
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-auto py-2">
        {searching ? (
          matches.length === 0 ? (
            <div className="px-3 py-4 text-[12px] text-gray-400 italic">
              {i18nT("auto.pages.ContextPage.no_matches")}
            </div>
          ) : (
            matches.map((e) => (
              <button
                key={e.path}
                type="button"
                onClick={() => {
                  setPickedPath(e.path);
                  if (isMobile) setSidebarOpen(false);
                }}
                className={
                  "w-full px-3 py-1.5 flex items-center gap-2 text-left " +
                  (pickedPath === e.path ? "bg-gray-100" : "hover:bg-gray-50")
                }
                title={e.path}
              >
                <span className="text-gray-500">📄</span>
                <span className="flex-1 min-w-0 truncate text-[13px] text-gray-900">
                  {e.path}
                </span>
              </button>
            ))
          )
        ) : (
          <>
            <Tree
              treeId={`vault-${vault}`}
              entries={tree as TreeNodeData[]}
              onPick={(path) => {
                setPickedPath(path);
                if (isMobile) setSidebarOpen(false);
              }}
              picked={pickedPath}
              onLoadChildren={handleLoadChildren}
              getContextActions={getContextActions}
              onAction={handleAction}
              nodeClassName={getNodeClassName}
              reloadKey={reloadKey}
              onAddInDir={vault === "knowledge" ? undefined : handleAddInDir}
            />
            {tree.length === 0 && cloneError && (
              <div className="mx-3 my-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 text-[12px] text-amber-900">
                <div className="font-semibold mb-1">
                  {t("context.cloneFailedTitle")}
                </div>
                <div className="text-amber-800 break-all mb-2 font-mono text-[11px]">
                  {cloneError}
                </div>
                <div className="text-amber-800 leading-relaxed">
                  <Trans
                    i18nKey="context.cloneFailedHint"
                    components={{ b: <b /> }}
                  />
                  <br />
                  <Trans
                    i18nKey="context.cloneFailedFix"
                    components={{ b: <b /> }}
                  />
                </div>
              </div>
            )}
            {tree.length === 0 && !cloneError && (
              <div className="px-3 py-4 text-[12px] text-gray-400 italic">
                {t("context.emptyCreateFirst")}
              </div>
            )}
          </>
        )}
      </div>
      <div className="px-3 h-9 border-t border-gray-200 flex items-center text-[11px] text-gray-500">
        {VAULT_TAGLINE[vault]}
      </div>
      {vault === "knowledge" && <SyncWidget resource={vault} />}
      {vault === "knowledge" && (
        <ProposalsWidget onMerged={() => setReloadKey((k) => k + 1)} />
      )}
      {vault === "notes" && (
        <NotesSyncBar onRefreshed={() => setReloadKey((k) => k + 1)} />
      )}
      {vault === "personal" && <PersonalSyncWidget />}
    </aside>
  );

  return (
    <div className="flex h-full w-full">
      {/* Rail — hidden on mobile when chrome toggled off */}
      {isMobile && !mobileChromeVisible ? null : isMobile ? (
        <>
          {sidebarOpen ? (
            <div
              className="fixed inset-0 z-30"
              onClick={() => setSidebarOpen(false)}
            >
              <div className="absolute inset-0 bg-black/30" />
              <div
                className="absolute left-0 top-0 bottom-0 w-64 max-w-[80vw] shadow-xl"
                onClick={(e) => e.stopPropagation()}
              >
                {sidebar}
              </div>
            </div>
          ) : (
            <aside className="w-9 shrink-0 border-r border-gray-200 bg-white flex flex-col items-center pt-2">
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                className="w-7 h-7 flex items-center justify-center text-gray-500 hover:text-gray-900 hover:bg-gray-100 rounded"
                title={i18nT("auto.pages.ContextPage.open_file_tree")}
              >
                <PanelLeftOpen size={16} />
              </button>
            </aside>
          )}
        </>
      ) : (
        sidebar
      )}
      <main className="flex-1 min-w-0 flex flex-col bg-white min-h-0">
        {pickedPath ? (
          <DocView
            vault={vault}
            path={pickedPath}
            onSelect={setPickedPath}
            onSaved={() => setReloadKey((k) => k + 1)}
            initialEditing={initialEditing}
          />
        ) : (
          <div className="flex-1 flex items-center justify-center text-[13px] text-gray-400 italic">
            {t("context.pickOrCreate")}
          </div>
        )}
      </main>
      {showNewFile && (
        <NewFileDialog
          vault={vault}
          initialPath={showNewFile.initialPath}
          onClose={() => setShowNewFile(null)}
          onCreate={onCreate}
        />
      )}
      {creating && (
        <CreateItemDialog
          type={creating.type}
          parentPath={creating.path}
          value={newName}
          onChange={setNewName}
          onSubmit={handleCreate}
          onCancel={() => setCreating(null)}
        />
      )}
    </div>
  );
}

function SearchIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      className="text-gray-400 shrink-0"
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        d="M11 11l3 3M7 12.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11z"
      />
    </svg>
  );
}

/**
 * Anything under `.loopat/vaults/<vaultName>/...` is secret-bearing.
 *
 * "secrets folder" = the `.loopat/vaults` container, every vault root, and
 * every directory inside a vault (gets the amber "encrypted" treatment in
 * the tree). Including the container itself prevents a tree-menu "Delete"
 * from nuking every vault at once.
 * "secret file" = any file inside a vault (Context page redacts on read,
 * lets the user overwrite blind on edit).
 */
function isSecretsFolder(vault: VaultId, path: string): boolean {
  if (vault !== "personal") return false;
  return path === ".loopat/vaults" || path.startsWith(".loopat/vaults/");
}
function isSecretFile(vault: VaultId, path: string): boolean {
  if (vault !== "personal") return false;
  if (!path.startsWith(".loopat/vaults/")) return false;
  const rest = path.slice(".loopat/vaults/".length);
  return rest.includes("/");
}

function CreateItemDialog({
  type,
  parentPath,
  value,
  onChange,
  onSubmit,
  onCancel,
}: {
  type: "file" | "folder";
  parentPath: string;
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const { t: i18nT } = useTranslation();
  const label =
    type === "file"
      ? i18nT("auto.pages.ContextPage.new_file")
      : i18nT("auto.pages.ContextPage.new_folder");
  const placeholder = type === "file" ? "filename.md" : "folder-name";
  return (
    <div
      className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-[420px] mx-4 bg-white rounded-md shadow-xl border border-gray-200 p-4 md:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-base font-semibold text-gray-900 mb-3">
          {label} in{" "}
          <span className="font-mono text-[13px]">{parentPath || "root"}</span>
        </div>
        <input
          autoFocus
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) onSubmit();
            if (e.key === "Escape") onCancel();
          }}
          placeholder={placeholder}
          className="w-full px-3 py-2 text-sm border border-gray-300 rounded outline-none focus:border-gray-500 font-mono"
        />
        <div className="flex justify-end gap-2 mt-4">
          <button
            onClick={onCancel}
            className="px-3 h-8 text-sm rounded text-gray-700 hover:bg-gray-100"
          >
            cancel
          </button>
          <button
            onClick={() => value.trim() && onSubmit()}
            disabled={!value.trim()}
            className="px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
          >
            create
          </button>
        </div>
      </div>
    </div>
  );
}

function CreateInline({
  depth,
  type,
  value,
  onChange,
  onSubmit,
  onCancel,
}: {
  depth: number;
  type: "file" | "folder";
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);

  return (
    <div
      className="flex items-center gap-1 py-0.5"
      style={{ paddingLeft: 8 + depth * 12 }}
    >
      <span className="text-gray-400">{type === "file" ? "📄" : "📁"}</span>
      <input
        ref={ref}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) onSubmit();
          if (e.key === "Escape") onCancel();
        }}
        placeholder={type === "file" ? "filename.md" : "folder-name"}
        className="flex-1 px-1.5 py-0.5 text-[12px] border border-gray-300 rounded outline-none focus:border-gray-900"
      />
      <button
        onClick={onSubmit}
        className="text-[10px] text-emerald-600 hover:text-emerald-800 px-1"
      >
        ✓
      </button>
      <button
        onClick={onCancel}
        className="text-[10px] text-gray-400 hover:text-gray-600 px-1"
      >
        ✕
      </button>
    </div>
  );
}

// ============================================================================
// DocView: header (3 action buttons) + read mode (markdown + backlinks) +
// edit mode (split source / preview).  Mirrors phase-1.
// ============================================================================

function isSecretPath(path: string): boolean {
  // convention: anything under a `secrets/` segment is a secret
  return /(^|\/)secrets\//.test(path) || path === "secrets";
}

function DocView({
  vault,
  path,
  onSelect,
  onSaved,
  initialEditing,
}: {
  vault: VaultId;
  path: string;
  onSelect: (path: string) => void;
  onSaved: () => void;
  initialEditing?: boolean;
}) {
  const { t: i18nT } = useTranslation();
  const ws = useWorkspace();
  const navigate = useNavigate();
  const [original, setOriginal] = useState("");
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(initialEditing ?? false);
  const [saving, setSaving] = useState(false);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [lastCommit, setLastCommit] = useState<string | null>(null);
  const [showBacklinks, setShowBacklinks] = useState(false);
  const [milkdown, setMilkdown] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  // Server flags secret files; the response never carries plaintext, so
  // `original` stays empty and the only way to mutate is to type a new value.
  const [secretFromServer, setSecretFromServer] = useState(false);
  const isMobile = useIsMobile();

  const initialEditingRef = useRef(initialEditing);

  useEffect(() => {
    if (initialEditingRef.current) {
      initialEditingRef.current = false;
    } else {
      setEditing(false);
    }
    setMilkdown(false);
    setLastCommit(null);
    setFullscreen(false);
    setSecretFromServer(false);
    vaultRead(vault, path).then((r) => {
      const c = r?.content ?? "";
      setOriginal(c);
      setDraft(c);
      setSecretFromServer(!!r?.secret);
    });
    vaultBacklinks(vault, path).then(setBacklinks);
  }, [vault, path]);

  const isSecret = isSecretPath(path) || secretFromServer;
  const isMd = path.endsWith(".md");
  const allowDirectEdit = vault !== "knowledge";
  const allowLoopEdit = !isSecret;
  const allowDistill = vault === "notes" && !isSecret;

  // For secrets, the editor opens empty and a non-empty draft is always
  // considered "dirty" (a replacement). For non-secrets, the diff between
  // draft and the loaded original drives dirty state.
  const dirty = isSecret ? draft.length > 0 : draft !== original;

  const save = useCallback(async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      const r = await vaultWrite(vault, path, draft);
      if (r.ok) {
        // For secrets, throw the just-typed value away from React state
        // immediately after the write returns ok — otherwise re-entering
        // edit would surface it. The server never reads it back to us.
        if (isSecret) {
          setOriginal("");
          setDraft("");
        } else {
          setOriginal(draft);
        }
        setLastCommit(r.commit ?? null);
        setEditing(false);
        onSaved();
        // refresh backlinks (links may have changed)
        vaultBacklinks(vault, path).then(setBacklinks);
        // notes + personal live on shared remotes and are UNGATED — push the
        // save right away (ff-only; a real conflict is held back, the local edit
        // kept). knowledge is GATED on the promote edge (proposals reviewed
        // in the sidebar widget), so it only
        // commits locally here and is pushed via its own promote flow.
        if (vault === "notes") {
          const sync = await saveNotes();
          if (!sync.ok) {
            if (sync.conflict) {
              alert(
                `Saved locally, but it conflicts with the remote (${(sync.files ?? []).join(", ")}). Your edit is kept — resolve by taking the remote, or in a loop.`,
              );
            } else {
              alert(
                `Saved locally, but push to remote failed: ${sync.error ?? "unknown"}`,
              );
            }
          }
        } else if (vault === "personal") {
          const sync = await pushPersonalVault();
          if (!sync.ok) {
            if (sync.conflict) {
              alert(
                `Saved locally, but it conflicts with the remote (${(sync.files ?? []).join(", ")}). Your edit is kept — pull first (re-open Personal) or resolve in a loop.`,
              );
            } else {
              alert(
                `Saved locally, but push to remote failed: ${sync.error ?? "unknown"}`,
              );
            }
          }
        }
      } else {
        alert(`save failed: ${r.error}`);
      }
    } finally {
      setSaving(false);
    }
  }, [vault, path, draft, dirty, saving, onSaved, isSecret]);

  const startEdit = () => {
    setEditing(true);
    if (isMd) setMilkdown(true);
  };

  const cancelEdit = () => {
    setDraft(original);
    setEditing(false);
  };

  const startEditByLoop = async () => {
    const m = await ws.createLoop({ title: `edit ${vault}/${path}` });
    navigate(`/loop/${m.id}`);
  };

  const startDistill = async () => {
    // Distill into knowledge: the loop writes onto its loop/<id> ref → surfaces
    // as a proposal in the sidebar ProposalsWidget. (knowledge is rw by default;
    // the gate is on the promote edge, not the mount.)
    const m = await ws.createLoop({ title: `distill ${path} → knowledge` });
    navigate(`/loop/${m.id}`);
  };

  // wikilink target → file path: try `<target>.md` in same dir as current path,
  // then `<target>.md` from vault root, then `<target>` literal
  const onWikilink = (target: string) => {
    const candidates = [
      path.replace(/[^/]+$/, "") + target + ".md",
      target + ".md",
      target,
    ];
    // try first candidate (we don't have a file-existence check here; just navigate
    // and let read return null if missing — empty content for now)
    onSelect(candidates[0].replace(/^\//, ""));
  };

  return (
    <>
      <header className="px-3 md:px-5 h-10 shrink-0 border-b border-gray-200 flex items-center justify-between">
        <div className="flex items-center gap-2 text-[13px] min-w-0">
          <span className="text-gray-500 shrink-0">
            {isSecret ? "🔒" : "📄"}
          </span>
          <span className="font-mono text-[12px] text-gray-500 truncate">
            {path}
          </span>
          {lastCommit && !dirty && !editing && (
            <span className="hidden md:inline text-[10px] text-emerald-700 font-mono">
              commit {lastCommit}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 md:gap-2 text-xs text-gray-500">
          {editing ? (
            <>
              <button
                onClick={cancelEdit}
                className="px-2.5 h-7 rounded text-xs text-gray-600 hover:bg-gray-100"
              >
                cancel
              </button>
              <button
                onClick={save}
                disabled={!dirty || saving}
                className="px-2.5 h-7 rounded text-xs bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
              >
                {saving ? "saving…" : "save"}
              </button>
            </>
          ) : (
            <>
              {allowDistill && (
                <button
                  onClick={startDistill}
                  className="px-2.5 h-7 rounded text-xs bg-amber-100 text-amber-900 hover:bg-amber-200 flex items-center gap-1"
                  title={i18nT(
                    "auto.pages.ContextPage.open_a_loop_to_distill_this_notes_file_int",
                  )}
                >
                  <span>↑</span>
                  <span>distill</span>
                </button>
              )}
              {allowLoopEdit && (
                <button
                  onClick={startEditByLoop}
                  className={
                    allowDistill
                      ? "px-2.5 h-7 rounded text-xs border border-gray-200 hover:bg-gray-100 text-gray-900 flex items-center gap-1"
                      : "px-2.5 h-7 rounded text-xs bg-gray-900 text-white hover:bg-gray-700 flex items-center gap-1"
                  }
                  title={i18nT(
                    "auto.pages.ContextPage.open_a_new_loop_with_ai_assist_for_this_fi",
                  )}
                >
                  <span>↻</span>
                  <span>{i18nT("auto.pages.ContextPage.edit_by_loop")}</span>
                </button>
              )}
              {allowDirectEdit && (
                <button
                  onClick={startEdit}
                  className="px-2.5 h-7 rounded text-xs border border-gray-200 hover:bg-gray-100 text-gray-900"
                  title={i18nT("auto.pages.ContextPage.direct_edit_fastpath")}
                >
                  edit
                </button>
              )}
              {isMobile && isMd && (
                <button
                  onClick={() => setShowBacklinks((v) => !v)}
                  className={`px-2.5 h-7 rounded text-xs border ${showBacklinks ? "bg-gray-900 text-white" : "border-gray-200 hover:bg-gray-100 text-gray-900"}`}
                  title={i18nT("auto.pages.ContextPage.toggle_backlinks")}
                >
                  ⇄ {backlinks.length}
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {editing ? (
        isSecret ? (
          // edit mode for a secret: single full-width editor starting empty;
          // save sends the typed value as a full replacement.
          <div
            className={
              fullscreen
                ? "fixed inset-0 z-50 bg-white flex flex-col"
                : "flex-1 min-h-0 min-w-0 flex flex-col"
            }
          >
            <div className="px-3 h-7 shrink-0 border-b border-gray-200 flex items-center gap-2 text-[11px] text-gray-500">
              <span className="text-amber-700">🔒</span>
              <span>
                {i18nT("auto.pages.ContextPage.new_value_saved_encrypted")}
              </span>
              <div className="flex-1" />
              <button
                onClick={() => setFullscreen(!fullscreen)}
                className="text-gray-400 hover:text-gray-700 px-1 rounded hover:bg-gray-100"
                title={fullscreen ? "restore" : "maximize"}
              >
                {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </div>
            <div className="flex-1 min-h-0 relative">
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">
                    {i18nT("auto.pages.ContextPage.loading_editor")}
                  </div>
                }
              >
                <CodeEditor path={path} value={draft} onChange={setDraft} />
              </Suspense>
            </div>
          </div>
        ) : isMd && !milkdown ? (
          // edit mode for markdown: split source / preview
          <div
            className={
              fullscreen
                ? "fixed inset-0 z-50 bg-white flex flex-col md:flex-row"
                : "flex-1 min-h-0 min-w-0 flex flex-col md:flex-row"
            }
          >
            <div className="flex-1 min-w-0 min-h-0 border-r border-gray-200 flex flex-col">
              <div className="px-3 h-7 shrink-0 border-b border-gray-200 flex items-center gap-2 text-[11px] text-gray-500">
                <span>{i18nT("auto.pages.ContextPage.source_markdown")}</span>
                <button
                  type="button"
                  onClick={() => setMilkdown(true)}
                  className="px-2 h-5 rounded text-[10px] bg-gray-100 hover:bg-gray-200 text-gray-600"
                  title={i18nT(
                    "auto.pages.ContextPage.switch_to_wysiwyg_editor",
                  )}
                >
                  wysiwyg
                </button>
                <div className="flex-1" />
                <button
                  onClick={() => setFullscreen(!fullscreen)}
                  className="text-gray-400 hover:text-gray-700 px-1 rounded hover:bg-gray-100"
                  title={fullscreen ? "restore" : "maximize"}
                >
                  {fullscreen ? (
                    <Minimize2 size={13} />
                  ) : (
                    <Maximize2 size={13} />
                  )}
                </button>
              </div>
              <div className="flex-1 min-h-0 relative">
                <Suspense
                  fallback={
                    <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">
                      {i18nT("auto.pages.ContextPage.loading_editor")}
                    </div>
                  }
                >
                  <CodeEditor path={path} value={draft} onChange={setDraft} />
                </Suspense>
              </div>
            </div>
            <div className="flex-1 min-w-0 min-h-0 flex flex-col">
              <div className="px-3 h-7 shrink-0 border-b border-gray-200 flex items-center text-[11px] text-gray-500">
                preview
              </div>
              <div className="flex-1 min-h-0 overflow-auto px-6 py-4">
                <div className="max-w-[760px]">
                  <Suspense
                    fallback={
                      <div className="text-gray-400 text-sm">
                        {i18nT("auto.pages.ContextPage.loading_preview")}
                      </div>
                    }
                  >
                    <Markdown text={draft} onWikilink={onWikilink} />
                  </Suspense>
                </div>
              </div>
            </div>
          </div>
        ) : isMd ? (
          // edit mode for markdown: WYSIWYG (Milkdown), no preview needed
          <div
            className={
              fullscreen
                ? "fixed inset-0 z-50 bg-white flex flex-col"
                : "flex-1 min-h-0 min-w-0 flex flex-col"
            }
          >
            <div className="px-3 h-7 shrink-0 border-b border-gray-200 flex items-center gap-2 text-[11px] text-gray-500">
              <span>{i18nT("auto.pages.ContextPage.wysiwyg_milkdown")}</span>
              <button
                type="button"
                onClick={() => setMilkdown(false)}
                className="px-2 h-5 rounded text-[10px] bg-gray-100 hover:bg-gray-200 text-gray-600"
                title={i18nT("auto.pages.ContextPage.switch_to_source_editor")}
              >
                source
              </button>
              <div className="flex-1" />
              <button
                onClick={() => setFullscreen(!fullscreen)}
                className="text-gray-400 hover:text-gray-700 px-1 rounded hover:bg-gray-100"
                title={fullscreen ? "restore" : "maximize"}
              >
                {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </div>
            <div className="flex-1 min-h-0 relative">
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">
                    {i18nT("auto.pages.ContextPage.loading_editor")}
                  </div>
                }
              >
                <MilkdownEditor value={draft} onChange={setDraft} />
              </Suspense>
            </div>
          </div>
        ) : (
          // edit mode for non-markdown: full-width editor
          <div
            className={
              fullscreen
                ? "fixed inset-0 z-50 bg-white flex flex-col"
                : "flex-1 min-h-0 min-w-0 flex flex-col"
            }
          >
            <div className="px-3 h-7 shrink-0 border-b border-gray-200 flex items-center gap-2 text-[11px] text-gray-500">
              <span>
                {i18nT("auto.pages.ContextPage.source")}
                {path.includes(".") ? path.split(".").pop() : "text"}
              </span>
              {path.endsWith(".json") && (
                <button
                  type="button"
                  onClick={() => {
                    try {
                      const formatted = JSON.stringify(
                        JSON.parse(draft),
                        null,
                        2,
                      );
                      setDraft(formatted);
                    } catch (e: any) {
                      alert("Invalid JSON: " + (e?.message ?? "parse error"));
                    }
                  }}
                  className="px-2 h-5 rounded text-[10px] bg-gray-100 hover:bg-gray-200 text-gray-600"
                  title={i18nT("auto.pages.ContextPage.format_json")}
                >
                  format
                </button>
              )}
              <div className="flex-1" />
              <button
                onClick={() => setFullscreen(!fullscreen)}
                className="text-gray-400 hover:text-gray-700 px-1 rounded hover:bg-gray-100"
                title={fullscreen ? "restore" : "maximize"}
              >
                {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </div>
            <div className="flex-1 min-h-0 relative">
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">
                    {i18nT("auto.pages.ContextPage.loading_editor")}
                  </div>
                }
              >
                <CodeEditor path={path} value={draft} onChange={setDraft} />
              </Suspense>
            </div>
          </div>
        )
      ) : (
        // read mode: article + backlinks
        <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
          <article className="flex-1 min-h-0 overflow-auto px-4 md:px-8 py-4 md:py-6">
            <div className="max-w-[760px]">
              {isSecret ? (
                <div className="font-sans text-[13px] text-gray-600 leading-relaxed">
                  <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[12px] font-medium">
                    encrypted · value hidden by design
                  </div>
                  <div className="mt-3 text-[12px] text-gray-500">
                    {i18nT("auto.pages.ContextPage.click")}
                    <b>edit</b>
                    {i18nT(
                      "auto.pages.ContextPage.to_overwrite_the_current_value_is_never_r",
                    )}
                  </div>
                </div>
              ) : isMd ? (
                <Suspense
                  fallback={
                    <div className="text-gray-400 text-sm">Loading...</div>
                  }
                >
                  <Markdown text={original} onWikilink={onWikilink} />
                </Suspense>
              ) : (
                <pre className="font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap text-gray-900">
                  {original || (
                    <span className="text-gray-400 italic">(empty)</span>
                  )}
                </pre>
              )}
            </div>
          </article>
          {isMd && !isMobile && (
            <aside className="w-64 shrink-0 border-l border-gray-200 bg-gray-50 overflow-auto">
              <div className="px-3 h-9 flex items-center border-b border-gray-200">
                <span className="text-[11px] text-gray-500">
                  {i18nT("auto.pages.ContextPage.backlinks")}
                </span>
                <span className="ml-auto text-[11px] text-gray-500">
                  {backlinks.length}
                </span>
              </div>
              {backlinks.length === 0 ? (
                <div className="px-3 py-4 text-xs text-gray-500">
                  {i18nT("auto.pages.ContextPage.no_documents_link_here_yet")}
                </div>
              ) : (
                <ul className="py-2">
                  {backlinks.map((b) => (
                    <li key={b.path}>
                      <button
                        type="button"
                        onClick={() => onSelect(b.path)}
                        className="w-full px-3 py-2 text-left hover:bg-gray-100"
                      >
                        <div className="text-xs font-medium text-gray-900 truncate">
                          {b.path}
                        </div>
                        <div className="text-[11px] text-gray-500 mt-0.5 leading-snug line-clamp-2">
                          {b.preview}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>
          )}
          {isMobile && isMd && showBacklinks && (
            <div
              className="fixed inset-0 z-30"
              onClick={() => setShowBacklinks(false)}
            >
              <div className="absolute inset-0 bg-black/30" />
              <div
                className="absolute right-0 top-0 bottom-0 w-64 max-w-[80vw] bg-gray-50 border-l border-gray-200 shadow-xl overflow-auto"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="px-3 h-9 flex items-center border-b border-gray-200">
                  <span className="text-[11px] text-gray-500">
                    {i18nT("auto.pages.ContextPage.backlinks")}
                  </span>
                  <span className="ml-auto text-[11px] text-gray-500">
                    {backlinks.length}
                  </span>
                  <button
                    onClick={() => setShowBacklinks(false)}
                    className="ml-2 text-gray-400 hover:text-gray-700 px-1"
                    title={i18nT("auto.pages.ContextPage.close_backlinks")}
                  >
                    ✕
                  </button>
                </div>
                {backlinks.length === 0 ? (
                  <div className="px-3 py-4 text-xs text-gray-500">
                    {i18nT("auto.pages.ContextPage.no_documents_link_here_yet")}
                  </div>
                ) : (
                  <ul className="py-2">
                    {backlinks.map((b) => (
                      <li key={b.path}>
                        <button
                          type="button"
                          onClick={() => {
                            onSelect(b.path);
                            setShowBacklinks(false);
                          }}
                          className="w-full px-3 py-2 text-left hover:bg-gray-100"
                        >
                          <div className="text-xs font-medium text-gray-900 truncate">
                            {b.path}
                          </div>
                          <div className="text-[11px] text-gray-500 mt-0.5 leading-snug line-clamp-2">
                            {b.preview}
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}

function NewFileDialog({
  vault,
  initialPath = "",
  onClose,
  onCreate,
}: {
  vault: VaultId;
  initialPath?: string;
  onClose: () => void;
  onCreate: (path: string) => void;
}) {
  const { t: i18nT } = useTranslation();
  const [path, setPath] = useState(initialPath);
  const inputRef = useRef<HTMLInputElement>(null);
  // When opened with a pre-filled directory path (e.g. "foo/bar/"), put the
  // cursor at the end so the user just types the filename.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[420px] mx-4 bg-white rounded-md shadow-xl border border-gray-200 p-4 md:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-base font-semibold text-gray-900 mb-3">
          {i18nT("auto.pages.ContextPage.new_file_in")}
          {vault}/
        </div>
        <input
          ref={inputRef}
          type="text"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && path.trim()) onCreate(path.trim());
            if (e.key === "Escape") onClose();
          }}
          placeholder="loopat/new-doc.md"
          className="w-full px-3 py-2 text-sm border border-gray-300 rounded outline-none focus:border-gray-500 font-mono"
        />
        <div className="text-[11px] text-gray-400 mt-1">
          relative path. directories created as needed.
        </div>
        <div className="flex justify-end gap-2 mt-4">
          <button
            onClick={onClose}
            className="px-3 h-8 text-sm rounded text-gray-700 hover:bg-gray-100"
          >
            cancel
          </button>
          <button
            onClick={() => path.trim() && onCreate(path.trim())}
            disabled={!path.trim()}
            className="px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
          >
            create
          </button>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// ReposPane: the repo roster — declared in the KNOWLEDGE repo's
// .loopat/config.json (enterprise managed-repo model). Repos are cloned on
// demand at loop creation; this page edits the roster and "Save + promote"
// commits + pushes back to the knowledge repo (needs write access to it).
// ============================================================================

function ReposPane() {
  const { t: i18nT } = useTranslation();
  const [roster, setRoster] = useState<ContextRepoRoster | null>(null);
  const [repos, setRepos] = useState<ContextRepoSpec[]>([]);
  const [knowledgeUrl, setKnowledgeUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const r = await getContextRepos();
    setRoster(r);
    setRepos(r.repos);
    setKnowledgeUrl(r.knowledge?.git ?? "");
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const dirty =
    roster !== null &&
    (JSON.stringify(repos) !== JSON.stringify(roster.repos) ||
      knowledgeUrl !== (roster.knowledge?.git ?? ""));

  const addRow = () => setRepos((rs) => [{ name: "", git: "" }, ...rs]);
  const setRow = (i: number, k: "name" | "git", v: string) =>
    setRepos((rs) => rs.map((r, idx) => (idx === i ? { ...r, [k]: v } : r)));
  const delRow = (i: number) =>
    setRepos((rs) => rs.filter((_, idx) => idx !== i));

  const save = async () => {
    setSaving(true);
    setMsg(null);
    const cleaned = repos
      .map((r) => ({ name: r.name.trim(), git: r.git.trim() }))
      .filter((r) => r.name && r.git);
    const r = await putContextRepos({
      repos: cleaned,
      knowledge: knowledgeUrl ? { git: knowledgeUrl } : undefined,
    });
    setSaving(false);
    if (r.ok) {
      setMsg({ ok: true, text: "Saved." });
      await load();
    } else {
      setMsg({ ok: false, text: "Save failed: " + (r.error ?? "") });
    }
  };

  if (!roster) return <div className="p-6 text-sm text-gray-400">loading…</div>;

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="shrink-0 px-5 pt-4 pb-3 border-b border-gray-200 max-w-2xl flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={!dirty || saving}
            className="px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40"
          >
            {saving ? "Saving…" : i18nT("auto.pages.ContextPage.save_promote")}
          </button>
          {dirty && (
            <span className="text-[11px] text-amber-600">
              {i18nT("auto.pages.ContextPage.unsaved_changes")}
            </span>
          )}
        </div>
        {msg && (
          <div
            className={`text-[12px] rounded px-2 py-1.5 border ${
              msg.ok
                ? "text-emerald-700 bg-emerald-50 border-emerald-200"
                : "text-red-700 bg-red-50 border-red-200"
            }`}
          >
            {msg.text}
          </div>
        )}
      </div>

      <article className="flex-1 min-h-0 overflow-auto p-5">
        <div className="max-w-2xl flex flex-col gap-5">
          {/* Knowledge URL input */}
          <div>
            <h2 className="text-sm font-semibold text-gray-900">{i18nT("auto.pages.ContextPage.knowledge")}</h2>
            <p className="text-[12px] text-gray-500 leading-relaxed mt-1">
              {i18nT("auto.pages.ContextPage.knowledge_repo_url")}
            </p>
            <input
              value={knowledgeUrl}
              onChange={(e) => setKnowledgeUrl(e.target.value)}
              placeholder="git@gitlab.com:team/knowledge.git"
              className="w-full mt-2 px-2 py-1.5 text-sm font-mono border border-gray-300 rounded outline-none focus:border-gray-500"
            />
          </div>

          {/* Repos roster */}
          <div>
            <h2 className="text-sm font-semibold text-gray-900">
              {i18nT("auto.pages.ContextPage.repo_roster")}
            </h2>
            <p className="text-[12px] text-gray-500 leading-relaxed mt-1">
              {i18nT("auto.pages.ContextPage.declared_in_the_knowledge_repo_s")}{" "}
              <code className="bg-gray-100 px-1 rounded text-[11px]">
                .loopat/config.json
              </code>
              {i18nT(
                "auto.pages.ContextPage.repos_are_cloned_on_demand_when_a_loop_s",
              )}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-gray-700">
                repos
              </span>
              <button
                type="button"
                onClick={addRow}
                className="text-[12px] text-gray-600 hover:text-gray-900 border border-gray-200 rounded px-2 py-1"
              >
                {i18nT("auto.pages.ContextPage.add_repo")}
              </button>
            </div>
            {repos.length === 0 && (
              <div className="text-[12px] text-gray-400">
                {i18nT("auto.pages.ContextPage.no_repos_yet")}
              </div>
            )}
            {repos.map((r, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  value={r.name}
                  onChange={(e) => setRow(i, "name", e.target.value)}
                  placeholder="name"
                  className="w-40 px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
                />
                <input
                  value={r.git}
                  onChange={(e) => setRow(i, "git", e.target.value)}
                  placeholder="git@…/repo.git"
                  className="flex-1 px-2 py-1.5 text-sm font-mono border border-gray-300 rounded outline-none focus:border-gray-500"
                />
                <button
                  type="button"
                  onClick={() => delRow(i)}
                  className="px-2 py-1.5 text-gray-400 hover:text-red-600"
                  title="remove"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        </div>
      </article>
    </div>
  );
}
