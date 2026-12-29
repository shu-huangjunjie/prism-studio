import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Columns2,
  Copy,
  Edit3,
  ExternalLink,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Terminal,
  TextSearch,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import {
  createWorkspaceItem,
  deleteWorkspaceItem,
  openFileInSystem,
  openInContextVault,
  renameWorkspaceItem,
  revealInExplorer,
  searchInWorkspace,
} from '@/api/client';
import { AiSessionsPanel } from '@/components/AiSessionsPanel';
import { FileBadge } from '@/components/FileBadge';
import { GitPanel } from '@/components/GitPanel';
import type {
  AiSessionMarkdownPayload,
  FileDescriptor,
  FileTreeNode,
  WorkspaceSearchHit,
} from '@/types';
import {
  isImageFilePath,
  PRISM_SIDEBAR_FILE_MIME,
} from '@/utils/markdownImageUtils';
import {
  computeTreeRangeSelection,
  formatPathsForClipboard,
  getPathBasename,
  isPathInsideRoot,
  normalizePathKey,
  pathsEqual,
  WORKSPACE_ACCENTS,
} from '@/utils/workspaceUtils';

export type SidebarTabMode = 'explorer' | 'search' | 'ai-sessions' | 'git';

interface SidebarProps {
  workspaceTrees: FileTreeNode[];
  activeRootPath: string | null;
  activePath: string | null;
  mode: SidebarTabMode;
  onChangeMode: (mode: SidebarTabMode) => void;
  onOpenNode: (node: FileTreeNode, inSplitPane?: boolean) => void;
  onPreviewImageNode?: (node: FileTreeNode) => void;
  onOpenSearchHit: (hit: WorkspaceSearchHit) => void;
  onOpenAiSessionNote: (
    payload: AiSessionMarkdownPayload,
    inSplitPane?: boolean
  ) => void;
  onOpenInVault?: (sessionId?: string | null, projectPath?: string | null) => void;
  onItemCreated: (item: FileDescriptor) => void;
  onItemRenamedOrDeleted: () => void;
  onRefreshWorkspace: (rootPath?: string) => void;
  onLoadFolderChildren?: (folderPath: string) => Promise<void>;
  onSwitchWorkspace: (folderPath: string) => void;
  onAddParallelFolder: () => void;
  onAppendWorkspacePath: (folderPath: string) => void;
  onOpenWorkspaceInNewSession: (folderPath: string) => void;
  onOpenNewWorkspaceDialog: () => void;
  onRemoveRootFolder: (rootPath: string) => void;
  onOpenRecentFile: (filePath: string) => void;
  onOpenTerminalInFolder?: (folderPath: string) => void;
  bookmarks: string[];
  onToggleBookmark: (folderPath: string) => void;
  recentWorkspaces: string[];
  recentFiles: string[];
}

interface ScopedSearchHit extends WorkspaceSearchHit {
  rootName: string;
  rootPath: string;
}

function filterTree(
  node: FileTreeNode,
  query: string,
  isRoot = true
): FileTreeNode | null {
  const q = query.trim().toLowerCase();
  if (!q) return node;

  if (node.kind !== 'folder') {
    return node.name.toLowerCase().includes(q) ? node : null;
  }

  if (!isRoot && node.name.toLowerCase().includes(q)) {
    return node;
  }

  const filteredChildren = node.children
    .map((c) => filterTree(c, q, false))
    .filter((c): c is FileTreeNode => c !== null);

  if (!isRoot && filteredChildren.length === 0) {
    return null;
  }

  return {
    ...node,
    children: filteredChildren,
  };
}

function countTotalFiles(node: FileTreeNode | null): number {
  if (!node) return 0;
  let total = 0;
  const stack: FileTreeNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind !== 'folder') {
      total += 1;
    } else {
      for (const child of cur.children) {
        stack.push(child);
      }
    }
  }
  return total;
}

function collectFolderPaths(
  node: FileTreeNode | null,
  minDepth = 1,
  maxDepth = Infinity,
  limit = Infinity
): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  if (!node) return map;
  let count = 0;
  const walk = (n: FileTreeNode, depth: number) => {
    if (count >= limit || depth > maxDepth) return;
    if (n.kind === 'folder') {
      if (depth >= minDepth) {
        map[n.path] = true;
        count += 1;
        if (count >= limit) return;
      }
      if (depth < maxDepth) {
        for (const c of n.children) {
          if (c.kind === 'folder') {
            walk(c, depth + 1);
            if (count >= limit) return;
          }
        }
      }
    }
  };
  for (const c of node.children) {
    if (c.kind === 'folder') {
      walk(c, 0);
      if (count >= limit) break;
    }
  }
  return map;
}

function findAncestorFolderPaths(
  roots: FileTreeNode[],
  targetPath: string
): string[] {
  const ancestors: string[] = [];
  const walk = (nodes: FileTreeNode[]): boolean => {
    for (const node of nodes) {
      if (pathsEqual(node.path, targetPath)) {
        return true;
      }
      if (node.kind === 'folder' && isPathInsideRoot(targetPath, node.path)) {
        ancestors.push(node.path);
        if (walk(node.children)) {
          return true;
        }
        ancestors.pop();
      }
    }
    return false;
  };
  for (const root of roots) {
    if (isPathInsideRoot(targetPath, root.path)) {
      if (walk(root.children)) {
        return ancestors;
      }
    }
  }
  return ancestors;
}

function findFolderByPathInRoots(
  roots: FileTreeNode[],
  targetPath: string
): FileTreeNode | null {
  const findInTree = (node: FileTreeNode): FileTreeNode | null => {
    if (pathsEqual(node.path, targetPath)) return node;
    for (const child of node.children) {
      if (child.kind === 'folder') {
        const hit = findInTree(child);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const root of roots) {
    const found = findInTree(root);
    if (found) return found;
  }
  return null;
}

function suggestUniqueName(
  roots: FileTreeNode[],
  parentDir: string,
  baseName: string,
  ext = ''
): string {
  const folder = findFolderByPathInRoots(roots, parentDir);
  const existing = new Set(
    (folder?.children || []).map((c) => c.name.toLowerCase())
  );
  const firstCandidate = `${baseName}${ext}`;
  if (!existing.has(firstCandidate.toLowerCase())) {
    return firstCandidate;
  }
  for (let i = 2; i <= 99; i++) {
    const candidate = `${baseName}_${i}${ext}`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return firstCandidate;
}

interface ContextMenuState {
  x: number;
  y: number;
  node: FileTreeNode;
  isRootBlank?: boolean;
  isMountedRoot?: boolean;
}

export const Sidebar: React.FC<SidebarProps> = ({
  workspaceTrees,
  activeRootPath,
  activePath,
  mode,
  onChangeMode,
  onOpenNode,
  onPreviewImageNode,
  onOpenSearchHit,
  onOpenAiSessionNote,
  onOpenInVault,
  onItemCreated,
  onItemRenamedOrDeleted,
  onRefreshWorkspace,
  onLoadFolderChildren,
  onSwitchWorkspace,
  onAddParallelFolder,
  onAppendWorkspacePath,
  onOpenWorkspaceInNewSession,
  onOpenNewWorkspaceDialog,
  onRemoveRootFolder,
  onOpenRecentFile,
  onOpenTerminalInFolder,
  bookmarks,
  onToggleBookmark,
  recentWorkspaces,
  recentFiles,
}) => {
  const [width, setWidth] = useState<number>(296);
  const [search, setSearch] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [collapsedRoots, setCollapsedRoots] = useState<Record<string, boolean>>({});
  const [folderRenderLimits, setFolderRenderLimits] = useState<Record<string, number>>({});
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [highlightedPath, setHighlightedPath] = useState<string | null>(null);
  const copyFeedbackTimerRef = useRef<number | null>(null);

  // Full-text search state (supports multi-root scope!)
  const [ftQuery, setFtQuery] = useState('');
  const [ftCaseSensitive, setFtCaseSensitive] = useState(false);
  const [ftScopeRoot, setFtScopeRoot] = useState<string>('all');
  const [ftHits, setFtHits] = useState<ScopedSearchHit[]>([]);
  const [ftSearching, setFtSearching] = useState(false);

  // File management modal dialog state
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [actionDialog, setActionDialog] = useState<
    | { type: 'create'; parentDir: string; isDir: boolean; value: string }
    | { type: 'rename'; targetPath: string; value: string }
    | { type: 'delete'; targetPath: string; name: string; isDir: boolean }
    | null
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadingFolderKeys, setLoadingFolderKeys] = useState<Record<string, boolean>>({});
  const dialogInputRef = useRef<HTMLInputElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);

  const INITIAL_FOLDER_RENDER_LIMIT = 200;
  const MAX_SEARCH_RENDER_ROWS = 500;

  // Synchronous default-collapse calculation: prevents mounting tens of thousands of
  // DOM nodes on the first frame when opening large workspaces (e.g. 10k-200k files).
  const isFolderCollapsed = (
    node: FileTreeNode,
    depth: number,
    rootFileCount: number,
    activeQuery: string
  ): boolean => {
    if (activeQuery) return false;
    const explicit = collapsedDirs[node.path];
    if (explicit !== undefined) return explicit;
    if (node.truncated) return true;
    if (rootFileCount > 250) return depth >= 0;
    if (rootFileCount > 40) return depth >= 1;
    return false;
  };

  const triggerLoadFolderChildren = (folderPath: string) => {
    if (!onLoadFolderChildren) return;
    const key = normalizePathKey(folderPath);
    if (loadingFolderKeys[key]) return;
    setLoadingFolderKeys((prev) => ({ ...prev, [key]: true }));
    void onLoadFolderChildren(folderPath).finally(() => {
      setLoadingFolderKeys((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    });
  };

  const isMultiRoot = workspaceTrees.length > 1;
  const primaryTree = workspaceTrees[0] || null;
  const mountedRootPaths = useMemo(
    () => workspaceTrees.map((t) => t.path),
    [workspaceTrees]
  );

  const displayTrees = useMemo(() => {
    return workspaceTrees.map((root) => ({
      original: root,
      filtered: filterTree(root, search),
      fileCount: countTotalFiles(root),
    }));
  }, [workspaceTrees, search]);

  // Flat ordered list of currently visible tree nodes (matches exact render order for Shift+Click range selection)
  const visibleTreeEntries = useMemo(() => {
    const entries: FileTreeNode[] = [];
    const q = search.trim().toLowerCase();

    const collectVisible = (
      nodes: FileTreeNode[],
      parentKey: string,
      depth: number,
      rootFileCount: number
    ) => {
      const limit = folderRenderLimits[parentKey] ?? INITIAL_FOLDER_RENDER_LIMIT;
      const slice = nodes.length > limit ? nodes.slice(0, limit) : nodes;
      for (const node of slice) {
        if (q && entries.length >= MAX_SEARCH_RENDER_ROWS) {
          return;
        }
        if (node.kind === 'folder') {
          const folderNameMatches =
            q.length > 0 && node.name.toLowerCase().includes(q);
          if (q && node.children.length === 0 && !folderNameMatches) {
            continue;
          }
          entries.push(node);
          const isCollapsed = isFolderCollapsed(node, depth, rootFileCount, q);
          if (!isCollapsed && node.children.length > 0) {
            collectVisible(node.children, node.path, depth + 1, rootFileCount);
          }
        } else {
          entries.push(node);
        }
      }
    };

    if (!isMultiRoot) {
      const first = displayTrees[0];
      if (first?.filtered && first.filtered.children.length > 0) {
        collectVisible(
          first.filtered.children,
          first.original.path,
          0,
          first.fileCount
        );
      }
    } else {
      for (const { original, filtered, fileCount } of displayTrees) {
        const isRootCollapsed = !q && !!collapsedRoots[original.path];
        if (!isRootCollapsed && filtered && filtered.children.length > 0) {
          collectVisible(filtered.children, original.path, 0, fileCount);
        }
      }
    }
    return entries;
  }, [
    displayTrees,
    isMultiRoot,
    search,
    collapsedDirs,
    collapsedRoots,
    folderRenderLimits,
  ]);

  const visiblePathOrder = useMemo(
    () => visibleTreeEntries.map((n) => n.path),
    [visibleTreeEntries]
  );

  const visibleNodeByKey = useMemo(() => {
    const map = new Map<string, FileTreeNode>();
    for (const n of visibleTreeEntries) {
      map.set(normalizePathKey(n.path), n);
    }
    return map;
  }, [visibleTreeEntries]);

  const selectedPathKeys = useMemo(
    () => new Set(selectedPaths.map((p) => normalizePathKey(p))),
    [selectedPaths]
  );

  // Drop selected paths whose mounted workspace root was unmounted
  useEffect(() => {
    setSelectedPaths((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((p) =>
        mountedRootPaths.some((r) => isPathInsideRoot(p, r))
      );
      return next.length === prev.length ? prev : next;
    });
  }, [mountedRootPaths]);

  // Keep single-item tree cursor synced when activePath switches externally (e.g. image ↑/↓/←/→ navigation)
  useEffect(() => {
    if (!activePath) return;
    setSelectedPaths((prev) => {
      if (prev.length > 1) return prev;
      if (prev.length === 1 && pathsEqual(prev[0], activePath)) return prev;
      return [activePath];
    });
    setSelectionAnchor((prev) =>
      prev && pathsEqual(prev, activePath) ? prev : activePath
    );
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      const el = treeScrollRef.current?.querySelector<HTMLElement>(
        `[data-tree-path="${CSS.escape(activePath)}"]`
      );
      if (typeof el?.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [activePath]);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  const getOrderedSelectedPaths = () => {
    if (selectedPaths.length <= 1) return selectedPaths;
    const result: string[] = [];
    const seen = new Set<string>();
    for (const p of visiblePathOrder) {
      const k = normalizePathKey(p);
      if (selectedPathKeys.has(k) && !seen.has(k)) {
        seen.add(k);
        result.push(p);
      }
    }
    for (const p of selectedPaths) {
      const k = normalizePathKey(p);
      if (!seen.has(k)) {
        seen.add(k);
        result.push(p);
      }
    }
    return result;
  };

  const showCopyToast = (msg: string) => {
    setCopyFeedback(msg);
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = window.setTimeout(() => {
      setCopyFeedback(null);
    }, 2200);
  };

  const copyPathsToClipboard = async (
    paths: string[],
    mode: 'absolute' | 'relative'
  ) => {
    if (paths.length === 0) return;
    const text = formatPathsForClipboard(paths, mode, mountedRootPaths);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      const label = mode === 'absolute' ? '绝对路径' : '相对路径';
      showCopyToast(
        paths.length > 1
          ? `已复制 ${paths.length} 条${label}`
          : `已复制${label}`
      );
    } catch (err) {
      console.error('Failed to copy paths:', err);
    }
  };

  const clearMultiSelection = () => {
    setSelectedPaths([]);
    setSelectionAnchor(null);
  };

  const handleTreeRowClick = (
    e: React.MouseEvent,
    node: FileTreeNode,
    depth = 0,
    rootFileCount = 0
  ) => {
    if (e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      treeScrollRef.current?.focus({ preventScroll: true });

      const anchorCandidate =
        selectionAnchor &&
        visiblePathOrder.some((p) => pathsEqual(p, selectionAnchor))
          ? selectionAnchor
          : activePath &&
              visiblePathOrder.some((p) => pathsEqual(p, activePath))
            ? activePath
            : node.path;

      if (!selectionAnchor || !visiblePathOrder.some((p) => pathsEqual(p, selectionAnchor))) {
        setSelectionAnchor(anchorCandidate);
      }

      const nextSelection = computeTreeRangeSelection(
        visiblePathOrder,
        anchorCandidate,
        node.path,
        selectedPaths,
        e.ctrlKey || e.metaKey
      );
      setSelectedPaths(nextSelection);
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      treeScrollRef.current?.focus({ preventScroll: true });

      const key = normalizePathKey(node.path);
      setSelectedPaths((prev) => {
        const exists = prev.some((p) => normalizePathKey(p) === key);
        if (exists) {
          return prev.filter((p) => normalizePathKey(p) !== key);
        }
        return [...prev, node.path];
      });
      setSelectionAnchor(node.path);
      return;
    }

    // Normal click: select single item as Shift anchor and perform standard action
    setSelectedPaths([node.path]);
    setSelectionAnchor(node.path);
    if (node.kind === 'folder') {
      treeScrollRef.current?.focus({ preventScroll: true });
      toggleDir(node, depth, rootFileCount);
    } else {
      onOpenNode(node, false);
    }
  };

  const handleTreeRowContextMenu = (
    e: React.MouseEvent,
    node: FileTreeNode
  ) => {
    e.preventDefault();
    e.stopPropagation();
    treeScrollRef.current?.focus({ preventScroll: true });
    if (!selectedPathKeys.has(normalizePathKey(node.path))) {
      setSelectedPaths([node.path]);
      setSelectionAnchor(node.path);
    }
    setCtxMenu({ x: e.clientX, y: e.clientY, node });
  };

  const findNodeInTrees = (
    trees: FileTreeNode[],
    targetPath: string
  ): FileTreeNode | null => {
    const targetKey = normalizePathKey(targetPath);
    const walk = (nodes: FileTreeNode[]): FileTreeNode | null => {
      for (const n of nodes) {
        if (normalizePathKey(n.path) === targetKey) return n;
        if (n.kind === 'folder' && n.children.length > 0) {
          const hit = walk(n.children);
          if (hit) return hit;
        }
      }
      return null;
    };
    return walk(trees);
  };

  const isSidebarVisible = (): boolean => {
    let cur: HTMLElement | null = asideRef.current;
    while (cur) {
      if (cur.classList.contains('hidden') || cur.style.display === 'none') {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  };

  const isEditableEventTarget = (target: EventTarget | null): boolean => {
    const el = target as HTMLElement | null;
    if (!el) return false;
    const tag = el.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (el.isContentEditable) return true;
    if (el.closest?.('.monaco-editor, .xterm, [contenteditable="true"]')) {
      return true;
    }
    return false;
  };

  const resolveShortcutTarget = () => {
    const ordered = getOrderedSelectedPaths();
    if (ordered.length > 0) {
      const primaryPath = ordered[0];
      const primaryNode =
        visibleNodeByKey.get(normalizePathKey(primaryPath)) ??
        findNodeInTrees(workspaceTrees, primaryPath);
      const isMountedRoot = mountedRootPaths.some((r) => pathsEqual(r, primaryPath));
      const parentDir =
        primaryNode?.kind === 'folder' || isMountedRoot
          ? primaryPath
          : primaryPath.replace(/[\\/][^\\/]+$/, '');
      return {
        paths: ordered,
        primaryPath,
        primaryNode,
        parentDir,
        isMountedRoot,
      };
    }
    if (activePath) {
      const primaryNode =
        visibleNodeByKey.get(normalizePathKey(activePath)) ??
        findNodeInTrees(workspaceTrees, activePath);
      const isMountedRoot = mountedRootPaths.some((r) => pathsEqual(r, activePath));
      const parentDir =
        primaryNode?.kind === 'folder' || isMountedRoot
          ? activePath
          : activePath.replace(/[\\/][^\\/]+$/, '');
      return {
        paths: [activePath],
        primaryPath: activePath,
        primaryNode,
        parentDir,
        isMountedRoot,
      };
    }
    const fallbackRoot = activeRootPath || primaryTree?.path || null;
    if (fallbackRoot) {
      return {
        paths: [fallbackRoot],
        primaryPath: fallbackRoot,
        primaryNode: primaryTree,
        parentDir: fallbackRoot,
        isMountedRoot: true,
      };
    }
    return null;
  };

  const runSidebarShortcut = (
    e: KeyboardEvent | React.KeyboardEvent,
    fromTreeFocus: boolean
  ): boolean => {
    if (mode !== 'explorer' || actionDialog || workspaceTrees.length === 0) {
      return false;
    }
    if (!isSidebarVisible()) return false;

    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.key === 'Escape') {
      if (ctxMenu) {
        e.preventDefault();
        setCtxMenu(null);
        return true;
      }
      if (fromTreeFocus && selectedPaths.length > 0) {
        e.preventDefault();
        clearMultiSelection();
        return true;
      }
      return false;
    }

    // ArrowUp / ArrowDown navigation inside the focused file tree
    if (
      fromTreeFocus &&
      (e.key === 'ArrowDown' || e.key === 'ArrowUp') &&
      visiblePathOrder.length > 0
    ) {
      e.preventDefault();
      e.stopPropagation();
      const curPath =
        selectedPaths.length > 0
          ? selectedPaths[selectedPaths.length - 1]
          : activePath;
      const curIdx = curPath
        ? visiblePathOrder.findIndex((p) => pathsEqual(p, curPath))
        : -1;
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const nextIdx =
        curIdx < 0
          ? 0
          : Math.max(0, Math.min(visiblePathOrder.length - 1, curIdx + delta));
      const nextPath = visiblePathOrder[nextIdx];
      if (e.shiftKey) {
        const anchor = selectionAnchor || curPath || nextPath;
        if (!selectionAnchor) setSelectionAnchor(anchor);
        setSelectedPaths(
          computeTreeRangeSelection(
            visiblePathOrder,
            anchor,
            nextPath,
            selectedPaths,
            false
          )
        );
      } else {
        setSelectedPaths([nextPath]);
        setSelectionAnchor(nextPath);
        const nextNode =
          visibleNodeByKey.get(normalizePathKey(nextPath)) ??
          findNodeInTrees(workspaceTrees, nextPath);
        if (nextNode && nextNode.kind === 'image') {
          onPreviewImageNode?.(nextNode);
        }
      }
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        const el = treeScrollRef.current?.querySelector<HTMLElement>(
          `[data-tree-path="${CSS.escape(nextPath)}"]`
        );
        if (typeof el?.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'nearest' });
        }
      }
      return true;
    }

    const target = resolveShortcutTarget();
    if (!target) return false;

    // Alt+N or Ctrl+Alt+N: New file in selected folder (or sibling directory)
    if (
      !e.shiftKey &&
      e.altKey &&
      key === 'n' &&
      target.parentDir
    ) {
      e.preventDefault();
      e.stopPropagation();
      setCtxMenu(null);
      openCreateDialog(target.parentDir, false);
      return true;
    }

    // Alt+Shift+N or Ctrl+Shift+N: New subfolder in selected folder (or sibling directory)
    if (
      e.shiftKey &&
      (e.altKey || mod) &&
      key === 'n' &&
      target.parentDir
    ) {
      e.preventDefault();
      e.stopPropagation();
      setCtxMenu(null);
      openCreateDialog(target.parentDir, true);
      return true;
    }

    // F2: Rename single selected non-root file or folder
    if (
      e.key === 'F2' &&
      !mod &&
      !e.altKey &&
      !e.shiftKey &&
      target.paths.length === 1 &&
      !target.isMountedRoot &&
      target.primaryNode
    ) {
      e.preventDefault();
      e.stopPropagation();
      setCtxMenu(null);
      setActionError(null);
      setActionDialog({
        type: 'rename',
        targetPath: target.primaryNode.path,
        value: target.primaryNode.name,
      });
      return true;
    }

    // Shift+Alt+R: Reveal in File Explorer (VS Code standard)
    if (e.shiftKey && e.altKey && !mod && key === 'r') {
      e.preventDefault();
      e.stopPropagation();
      setCtxMenu(null);
      void revealInExplorer(target.primaryPath);
      return true;
    }

    // Ctrl+Alt+C: Copy relative path(s)
    if (mod && e.altKey && !e.shiftKey && key === 'c') {
      e.preventDefault();
      e.stopPropagation();
      setCtxMenu(null);
      void copyPathsToClipboard(target.paths, 'relative');
      return true;
    }

    // Ctrl+Shift+C or Shift+Alt+C: Copy absolute path(s)
    if (
      ((mod && e.shiftKey && !e.altKey) || (!mod && e.shiftKey && e.altKey)) &&
      key === 'c'
    ) {
      if (window.getSelection()?.toString()) return false;
      e.preventDefault();
      e.stopPropagation();
      setCtxMenu(null);
      void copyPathsToClipboard(target.paths, 'absolute');
      return true;
    }

    // Plain Ctrl+C inside focused file tree: Copy absolute path(s)
    if (fromTreeFocus && mod && !e.shiftKey && !e.altKey && key === 'c' && selectedPaths.length > 0) {
      if (window.getSelection()?.toString()) return false;
      e.preventDefault();
      e.stopPropagation();
      void copyPathsToClipboard(getOrderedSelectedPaths(), 'absolute');
      return true;
    }

    // Delete (only when file tree has focus): Open safe delete confirmation dialog
    if (
      fromTreeFocus &&
      e.key === 'Delete' &&
      !mod &&
      !e.altKey &&
      !e.shiftKey &&
      target.paths.length === 1 &&
      !target.isMountedRoot &&
      target.primaryNode
    ) {
      e.preventDefault();
      e.stopPropagation();
      setCtxMenu(null);
      setActionError(null);
      setActionDialog({
        type: 'delete',
        targetPath: target.primaryNode.path,
        name: target.primaryNode.name,
        isDir: target.primaryNode.kind === 'folder',
      });
      return true;
    }

    return false;
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    runSidebarShortcut(e, true);
  };

  const runSidebarShortcutRef = useRef(runSidebarShortcut);
  runSidebarShortcutRef.current = runSidebarShortcut;

  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (isEditableEventTarget(e.target)) return;
      if (
        treeScrollRef.current &&
        e.target instanceof Node &&
        treeScrollRef.current.contains(e.target)
      ) {
        return;
      }
      runSidebarShortcutRef.current(e, false);
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, []);

  // Reset full-text scope if previously selected root was unmounted
  useEffect(() => {
    if (
      ftScopeRoot !== 'all' &&
      !workspaceTrees.some((r) => pathsEqual(r.path, ftScopeRoot))
    ) {
      setFtScopeRoot('all');
    }
  }, [ftScopeRoot, workspaceTrees]);

  // Auto-select input text when create/rename modal opens
  useEffect(() => {
    if (actionDialog && actionDialog.type !== 'delete') {
      requestAnimationFrame(() => {
        dialogInputRef.current?.focus();
        dialogInputRef.current?.select();
      });
    }
  }, [actionDialog?.type]);

  // Scroll newly created item into view once workspaceTrees refresh
  useEffect(() => {
    if (!highlightedPath || !treeScrollRef.current) return;
    const el = treeScrollRef.current.querySelector<HTMLElement>(
      `[data-tree-path="${CSS.escape(highlightedPath)}"]`
    );
    if (el) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    const timer = window.setTimeout(() => setHighlightedPath(null), 3500);
    return () => window.clearTimeout(timer);
  }, [highlightedPath, workspaceTrees]);

  // Ensure ancestors (and root section) of activePath are expanded when activePath changes
  useEffect(() => {
    if (!activePath || workspaceTrees.length === 0) return;
    const ancestorPaths = findAncestorFolderPaths(workspaceTrees, activePath);
    if (ancestorPaths.length > 0) {
      setCollapsedDirs((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const dirPath of ancestorPaths) {
          if (next[dirPath] !== false) {
            next[dirPath] = false;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    setCollapsedRoots((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const r of workspaceTrees) {
        if (next[r.path] && isPathInsideRoot(activePath, r.path)) {
          next[r.path] = false;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activePath, workspaceTrees]);

  // Close context menu on window click
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [ctxMenu]);

  // Debounced multi-root full-text search execution
  useEffect(() => {
    if (mode !== 'search' || workspaceTrees.length === 0 || !ftQuery.trim()) {
      setFtHits([]);
      setFtSearching(false);
      return;
    }

    const targets =
      ftScopeRoot === 'all'
        ? workspaceTrees
        : workspaceTrees.filter((r) => pathsEqual(r.path, ftScopeRoot));

    if (targets.length === 0) {
      setFtHits([]);
      setFtSearching(false);
      return;
    }

    let cancelled = false;
    setFtSearching(true);
    const timer = window.setTimeout(() => {
      Promise.all(
        targets.map(async (root) => {
          const hits = await searchInWorkspace(
            root.path,
            ftQuery,
            ftCaseSensitive
          );
          return hits.map<ScopedSearchHit>((h) => ({
            ...h,
            rootName: root.name,
            rootPath: root.path,
          }));
        })
      )
        .then((groups) => {
          if (cancelled) return;
          const seen = new Set<string>();
          const merged: ScopedSearchHit[] = [];
          for (const g of groups) {
            for (const item of g) {
              const dedupKey = `${normalizePathKey(item.path)}:${item.line}`;
              if (!seen.has(dedupKey)) {
                seen.add(dedupKey);
                merged.push(item);
              }
              if (merged.length >= 250) break;
            }
            if (merged.length >= 250) break;
          }
          setFtHits(merged);
          setFtSearching(false);
        })
        .catch(() => {
          if (!cancelled) setFtSearching(false);
        });
    }, 240);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, workspaceTrees, ftQuery, ftCaseSensitive, ftScopeRoot]);

  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(480, Math.max(220, startW + (ev.clientX - startX)));
      setWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const isPrimaryBookmarked =
    primaryTree !== null &&
    bookmarks.some((b) => pathsEqual(b, primaryTree.path));

  const toggleDir = (
    node: FileTreeNode,
    depth: number,
    rootFileCount: number
  ) => {
    const currentlyCollapsed = isFolderCollapsed(
      node,
      depth,
      rootFileCount,
      ''
    );
    const nextCollapsed = !currentlyCollapsed;
    setCollapsedDirs((prev) => ({ ...prev, [node.path]: nextCollapsed }));
    if (!nextCollapsed && node.truncated) {
      triggerLoadFolderChildren(node.path);
    }
  };

  const toggleRootSection = (rootPath: string) => {
    setCollapsedRoots((prev) => ({ ...prev, [rootPath]: !prev[rootPath] }));
  };

  const handleCollapseAll = () => {
    const merged: Record<string, boolean> = {};
    for (const { original, fileCount } of displayTrees) {
      // Huge roots default-collapse at depth >= 0 when no explicit `false` override exists,
      // so we only need explicit `true` entries for smaller roots (<= 250 files).
      if (fileCount <= 250) {
        Object.assign(merged, collectFolderPaths(original, 0));
      }
    }
    setCollapsedDirs(merged);
  };

  const handleExpandAll = () => {
    setCollapsedRoots({});
    const totalFiles = displayTrees.reduce((acc, item) => acc + item.fileCount, 0);
    if (totalFiles > 600) {
      const topExpanded: Record<string, boolean> = {};
      let expandedCount = 0;
      for (const { original } of displayTrees) {
        for (const child of original.children) {
          if (child.kind === 'folder' && expandedCount < 100) {
            topExpanded[child.path] = false;
            expandedCount += 1;
          }
        }
      }
      setCollapsedDirs(topExpanded);
      showCopyToast('大型工作区已展开顶层目录，点击子目录按需展开');
      return;
    }
    const allExpanded: Record<string, boolean> = {};
    for (const { original } of displayTrees) {
      const folderMap = collectFolderPaths(original, 0);
      for (const p of Object.keys(folderMap)) {
        allExpanded[p] = false;
      }
    }
    setCollapsedDirs(allExpanded);
  };

  const openCreateDialog = (parentDir: string, isDir: boolean) => {
    setActionError(null);
    const suggested = isDir
      ? suggestUniqueName(workspaceTrees, parentDir, '新建文件夹')
      : suggestUniqueName(workspaceTrees, parentDir, 'untitled', '.py');
    setActionDialog({
      type: 'create',
      parentDir,
      isDir,
      value: suggested,
    });
  };

  const submitActionDialog = async () => {
    if (!actionDialog) return;
    setActionError(null);
    try {
      if (actionDialog.type === 'create') {
        const created = await createWorkspaceItem(
          actionDialog.parentDir,
          actionDialog.value,
          actionDialog.isDir
        );
        if (actionDialog.isDir) {
          setSearch('');
        }
        setCollapsedDirs((prev) => {
          const next = { ...prev, [actionDialog.parentDir]: false };
          if (actionDialog.isDir) {
            next[created.path] = false;
          }
          for (const k of Object.keys(next)) {
            if (isPathInsideRoot(created.path, k)) {
              next[k] = false;
            }
          }
          return next;
        });
        setCollapsedRoots((prev) => {
          const next = { ...prev };
          for (const r of workspaceTrees) {
            if (isPathInsideRoot(created.path, r.path)) {
              next[r.path] = false;
            }
          }
          return next;
        });
        setHighlightedPath(created.path);
        setActionDialog(null);
        onItemCreated(created);
      } else if (actionDialog.type === 'rename') {
        const renamed = await renameWorkspaceItem(
          actionDialog.targetPath,
          actionDialog.value
        );
        setHighlightedPath(renamed.path);
        setActionDialog(null);
        onItemRenamedOrDeleted();
      } else if (actionDialog.type === 'delete') {
        await deleteWorkspaceItem(actionDialog.targetPath);
        setActionDialog(null);
        onItemRenamedOrDeleted();
      }
    } catch (err) {
      setActionError(String(err));
    }
  };

  const renderNodes = (
    nodes: FileTreeNode[],
    depth = 0,
    parentKey = '__root__',
    rootFileCount = 0,
    searchBudget?: { count: number; capped: boolean }
  ) => {
    const q = search.trim().toLowerCase();
    const limit = folderRenderLimits[parentKey] ?? INITIAL_FOLDER_RENDER_LIMIT;
    const visibleNodes = nodes.length > limit ? nodes.slice(0, limit) : nodes;
    const hiddenCount = nodes.length - visibleNodes.length;
    const budget =
      searchBudget ?? (q ? { count: 0, capped: false } : undefined);

    const rendered: React.ReactNode[] = [];

    for (const node of visibleNodes) {
      if (budget && budget.count >= MAX_SEARCH_RENDER_ROWS) {
        budget.capped = true;
        break;
      }

      const isSelected = selectedPathKeys.has(normalizePathKey(node.path));
      const isMultiSelected = selectedPaths.length > 1 && isSelected;

      if (node.kind === 'folder') {
        const folderNameMatches =
          q.length > 0 && node.name.toLowerCase().includes(q);
        if (q && node.children.length === 0 && !folderNameMatches) {
          continue;
        }
        if (budget) budget.count += 1;

        const isCollapsed = isFolderCollapsed(node, depth, rootFileCount, q);
        const isHighlighted = highlightedPath === node.path;
        const isLoadingChildren = Boolean(
          loadingFolderKeys[normalizePathKey(node.path)]
        );

        rendered.push(
          <div key={node.path}>
            <div
              data-tree-path={node.path}
              data-selected={isSelected ? 'true' : undefined}
              onClick={(e) => handleTreeRowClick(e, node, depth, rootFileCount)}
              onContextMenu={(e) => handleTreeRowContextMenu(e, node)}
              style={{
                paddingLeft: `${8 + depth * 13}px`,
                backgroundColor:
                  isMultiSelected || isHighlighted
                    ? 'var(--dp-accent-soft)'
                    : undefined,
                boxShadow: isMultiSelected
                  ? 'inset 2px 0 0 var(--dp-accent), inset 0 0 0 1px var(--dp-accent)'
                  : isHighlighted
                    ? 'inset 0 0 0 1px var(--dp-accent)'
                    : undefined,
                color: isMultiSelected ? 'var(--dp-accent)' : undefined,
              }}
              className="group w-full flex items-center justify-between gap-1 py-1 pr-1.5 text-left text-xs font-semibold rounded-md cursor-pointer transition hover:bg-black/5 dark:hover:bg-white/5"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {isLoadingChildren ? (
                  <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-blue-500" />
                ) : isCollapsed ? (
                  <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-60" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-60" />
                )}
                {isCollapsed ? (
                  <Folder className="w-4 h-4 shrink-0 text-amber-500" />
                ) : (
                  <FolderOpen className="w-4 h-4 shrink-0 text-amber-500" />
                )}
                <span className="truncate" title={node.path}>
                  {node.name}
                </span>
              </div>

              <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 shrink-0 transition">
                <button
                  type="button"
                  title="在此文件夹内新建文件 (Alt+N)"
                  onClick={(e) => {
                    e.stopPropagation();
                    openCreateDialog(node.path, false);
                  }}
                  className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <FilePlus className="w-3.5 h-3.5 opacity-75" />
                </button>
                <button
                  type="button"
                  title="在此文件夹内新建子文件夹 (Alt+Shift+N)"
                  onClick={(e) => {
                    e.stopPropagation();
                    openCreateDialog(node.path, true);
                  }}
                  className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <FolderPlus className="w-3.5 h-3.5 opacity-75" />
                </button>
              </div>
            </div>

            {!isCollapsed && (
              <div>
                {node.children.length > 0 ? (
                  <>
                    {renderNodes(
                      node.children,
                      depth + 1,
                      node.path,
                      rootFileCount,
                      budget
                    )}
                    {node.truncated && !isLoadingChildren && onLoadFolderChildren && (
                      <div
                        style={{
                          paddingLeft: `${26 + depth * 13}px`,
                          color: 'var(--dp-text-muted)',
                        }}
                        className="py-1 pr-2 text-[11px]"
                      >
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerLoadFolderChildren(node.path);
                          }}
                          className="px-2 py-0.5 rounded border hover:opacity-85 transition font-medium"
                          style={{
                            backgroundColor: 'var(--dp-surface)',
                            borderColor: 'var(--dp-border-strong)',
                            color: 'var(--dp-accent)',
                          }}
                        >
                          按需加载完整目录...
                        </button>
                      </div>
                    )}
                  </>
                ) : isLoadingChildren ? (
                  <div
                    style={{
                      paddingLeft: `${26 + depth * 13}px`,
                      color: 'var(--dp-text-muted)',
                    }}
                    className="py-0.5 text-[11px] flex items-center gap-1.5 select-none"
                  >
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>正在加载目录内容...</span>
                  </div>
                ) : node.truncated && onLoadFolderChildren ? (
                  <div
                    style={{
                      paddingLeft: `${26 + depth * 13}px`,
                      color: 'var(--dp-text-muted)',
                    }}
                    className="py-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerLoadFolderChildren(node.path);
                      }}
                      className="hover:underline"
                      style={{ color: 'var(--dp-accent)' }}
                    >
                      点击加载此目录内容...
                    </button>
                  </div>
                ) : (
                  <div
                    style={{
                      paddingLeft: `${26 + depth * 13}px`,
                      color: 'var(--dp-text-muted)',
                    }}
                    className="py-0.5 text-[11px] italic select-none"
                  >
                    (空文件夹)
                  </div>
                )}
              </div>
            )}
          </div>
        );
        continue;
      }

      if (budget) budget.count += 1;
      const isActive = pathsEqual(activePath, node.path);
      const isHighlighted = highlightedPath === node.path;
      const isDraggableImage =
        node.kind === 'image' || isImageFilePath(node.path);
      rendered.push(
        <div
          key={node.path}
          data-tree-path={node.path}
          data-selected={isSelected ? 'true' : undefined}
          draggable={isDraggableImage || undefined}
          onDragStart={
            isDraggableImage
              ? (e) => {
                  e.dataTransfer.setData(
                    PRISM_SIDEBAR_FILE_MIME,
                    JSON.stringify({
                      path: node.path,
                      name: node.name,
                      kind: node.kind,
                    })
                  );
                  e.dataTransfer.setData('text/plain', node.path);
                  e.dataTransfer.effectAllowed = 'copy';
                }
              : undefined
          }
          title={
            isDraggableImage
              ? `${node.name}（可拖入 Markdown 编辑器直接插图）`
              : undefined
          }
          style={{
            paddingLeft: `${18 + depth * 13}px`,
            backgroundColor:
              isMultiSelected || isActive || isHighlighted
                ? 'var(--dp-accent-soft)'
                : undefined,
            boxShadow: isMultiSelected
              ? 'inset 2px 0 0 var(--dp-accent), inset 0 0 0 1px var(--dp-accent)'
              : undefined,
            color: isMultiSelected || isActive ? 'var(--dp-accent)' : undefined,
          }}
          className="group flex items-center justify-between gap-1 py-1 pr-1.5 rounded-md text-xs cursor-pointer transition hover:bg-black/5 dark:hover:bg-white/5"
          onClick={(e) => handleTreeRowClick(e, node, depth, rootFileCount)}
          onContextMenu={(e) => handleTreeRowContextMenu(e, node)}
        >
          <div className="flex items-center gap-2 min-w-0">
            <FileBadge
              kind={node.kind}
              language={node.language}
              name={node.name}
            />
            <span
              className={`truncate ${isActive || isMultiSelected ? 'font-bold' : ''}`}
              title={`${node.path}\n提示：按住 Shift 可连续多选，按住 Ctrl 可逐项多选`}
            >
              {node.name}
            </span>
          </div>
          <button
            type="button"
            title="在右侧副栏分屏打开"
            onClick={(e) => {
              e.stopPropagation();
              onOpenNode(node, true);
            }}
            className="opacity-0 group-hover:opacity-100 p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition shrink-0"
          >
            <Columns2 className="w-3.5 h-3.5" />
          </button>
        </div>
      );
    }

    if (depth === 0 && budget?.capped) {
      rendered.push(
        <div
          key={`${parentKey}__search_cap`}
          className="px-2 py-1.5 text-[11px] rounded-md border mt-1"
          style={{
            backgroundColor: 'var(--dp-surface)',
            borderColor: 'var(--dp-border-strong)',
            color: 'var(--dp-text-muted)',
          }}
        >
          已显示前 {MAX_SEARCH_RENDER_ROWS} 条匹配结果，请输入更精确的关键词缩小范围。
        </div>
      );
    }

    if (hiddenCount > 0 && !(budget?.capped)) {
      rendered.push(
        <div
          key={`${parentKey}__more`}
          style={{
            paddingLeft: `${18 + depth * 13}px`,
            color: 'var(--dp-text-muted)',
          }}
          className="py-1 pr-2 flex items-center gap-2 text-[11px]"
        >
          <button
            type="button"
            onClick={() =>
              setFolderRenderLimits((prev) => ({
                ...prev,
                [parentKey]: (prev[parentKey] ?? INITIAL_FOLDER_RENDER_LIMIT) + 500,
              }))
            }
            className="px-2 py-0.5 rounded border hover:opacity-85 transition font-medium"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-accent)',
            }}
          >
            展开更多（剩余 {hiddenCount} 项）
          </button>
          {hiddenCount <= 3000 && (
            <button
              type="button"
              onClick={() =>
                setFolderRenderLimits((prev) => ({
                  ...prev,
                  [parentKey]: nodes.length,
                }))
              }
              className="hover:underline"
            >
              全部显示
            </button>
          )}
        </div>
      );
    }

    return rendered;
  };

  const renderWorkspaceFolderRow = (dir: string, iconPrefix: string) => {
    const isAlreadyMounted = workspaceTrees.some((r) => pathsEqual(r.path, dir));
    const shortName = getPathBasename(dir);
    return (
      <div
        key={dir}
        className="group flex items-center justify-between gap-1 py-1 px-1.5 rounded-md hover:bg-black/5 dark:hover:bg-white/5 transition"
      >
        <button
          type="button"
          onClick={() => {
            onSwitchWorkspace(dir);
            setShowHistory(false);
          }}
          className="flex-1 min-w-0 text-left truncate"
          title={`${dir}\n点击切换当前主目录，或使用右侧「+并列 / 新空间」`}
        >
          <span>
            {iconPrefix} {shortName}
          </span>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          {isAlreadyMounted ? (
            <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              已挂载
            </span>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onAppendWorkspacePath(dir);
                setShowHistory(false);
              }}
              title={`追加为当前空间的并列目录：${dir}`}
              className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25 transition"
            >
              +并列
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenWorkspaceInNewSession(dir);
              setShowHistory(false);
            }}
            title={`在新工作空间中打开：${dir}`}
            className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-blue-500/15 text-blue-700 dark:text-sky-300 hover:bg-blue-500/25 transition"
          >
            新空间
          </button>
        </div>
      </div>
    );
  };

  return (
    <aside
      ref={asideRef}
      style={{
        width: `${width}px`,
        backgroundColor: 'var(--dp-sidebar)',
        borderColor: 'var(--dp-border)',
      }}
      className="shrink-0 border-r flex h-full select-none relative"
    >
      <div className="flex-1 flex flex-col min-w-0 h-full">
        {/* Mode Switcher: Explorer vs Full-Text Search vs AI Sessions vs Git */}
        <div
          className="grid grid-cols-4 border-b text-xs font-semibold shrink-0"
          style={{ borderColor: 'var(--dp-border)' }}
        >
          <button
            type="button"
            onClick={() => onChangeMode('explorer')}
            className="py-2 px-1 flex items-center justify-center gap-1 border-b-2 transition min-w-0"
            style={{
              borderColor:
                mode === 'explorer' ? 'var(--dp-accent)' : 'transparent',
              color:
                mode === 'explorer'
                  ? 'var(--dp-accent)'
                  : 'var(--dp-text-secondary)',
              backgroundColor:
                mode === 'explorer' ? 'var(--dp-surface)' : 'transparent',
            }}
          >
            <FolderOpen className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">
              目录{isMultiRoot ? `(${workspaceTrees.length})` : ''}
            </span>
          </button>
          <button
            type="button"
            onClick={() => onChangeMode('search')}
            title="跨所有已挂载工作路径全文检索代码与文档内容 (Ctrl+Shift+F)"
            className="py-2 px-1 flex items-center justify-center gap-1 border-b-2 transition min-w-0"
            style={{
              borderColor:
                mode === 'search' ? 'var(--dp-accent)' : 'transparent',
              color:
                mode === 'search'
                  ? 'var(--dp-accent)'
                  : 'var(--dp-text-secondary)',
              backgroundColor:
                mode === 'search' ? 'var(--dp-surface)' : 'transparent',
            }}
          >
            <TextSearch className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">检索</span>
          </button>
          <button
            type="button"
            onClick={() => onChangeMode('ai-sessions')}
            title="查看并研读当前工作空间关联的 AI 历史会话 (Ctrl+Shift+A)"
            className="py-2 px-1 flex items-center justify-center gap-1 border-b-2 transition min-w-0"
            style={{
              borderColor:
                mode === 'ai-sessions' ? 'var(--dp-accent)' : 'transparent',
              color:
                mode === 'ai-sessions'
                  ? 'var(--dp-accent)'
                  : 'var(--dp-text-secondary)',
              backgroundColor:
                mode === 'ai-sessions' ? 'var(--dp-surface)' : 'transparent',
            }}
          >
            <Sparkles className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">AI 会话</span>
          </button>
          <button
            type="button"
            onClick={() => onChangeMode('git')}
            title="查看工作区 Git 变更状态、Diff 对比与快捷提交推送"
            className="py-2 px-1 flex items-center justify-center gap-1 border-b-2 transition min-w-0"
            style={{
              borderColor: mode === 'git' ? 'var(--dp-accent)' : 'transparent',
              color:
                mode === 'git'
                  ? 'var(--dp-accent)'
                  : 'var(--dp-text-secondary)',
              backgroundColor:
                mode === 'git' ? 'var(--dp-surface)' : 'transparent',
            }}
          >
            <GitBranch className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">Git</span>
          </button>
        </div>

        {mode === 'explorer' ? (
          <>
            {/* Workspace Header & Quick Multi-Root Actions */}
            <div
              className="p-2.5 border-b space-y-2 shrink-0"
              style={{ borderColor: 'var(--dp-border)' }}
            >
              <div className="flex items-center justify-between gap-1">
                <span
                  className="text-xs font-bold truncate"
                  title={
                    isMultiRoot
                      ? `当前工作空间并列挂载了 ${workspaceTrees.length} 个目录：\n${workspaceTrees.map((t) => t.path).join('\n')}`
                      : primaryTree?.path || '尚未打开工作区文件夹'
                  }
                >
                  {isMultiRoot
                    ? `🗂️ 并列工作路径 (${workspaceTrees.length})`
                    : primaryTree
                      ? `📂 ${primaryTree.name}`
                      : '📂 本地工作区'}
                </span>

                <div className="flex items-center gap-0.5 shrink-0">
                  {!isMultiRoot && primaryTree && (
                    <>
                      <button
                        type="button"
                        onClick={() => openCreateDialog(primaryTree.path, false)}
                        title="在工作区根目录新建文件"
                        className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition"
                      >
                        <FilePlus className="w-3.5 h-3.5 opacity-75" />
                      </button>
                      <button
                        type="button"
                        onClick={() => openCreateDialog(primaryTree.path, true)}
                        title="在工作区根目录新建文件夹"
                        className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition"
                      >
                        <FolderPlus className="w-3.5 h-3.5 opacity-75" />
                      </button>
                    </>
                  )}

                  {/* Add Parallel Folder Quick Action */}
                  <button
                    type="button"
                    onClick={onAddParallelFolder}
                    title="在此工作空间「追加并列文件夹」：无需切换窗口即可同时浏览、编辑多个工程路径 (Ctrl+Alt+O)"
                    className="px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/20 transition flex items-center gap-0.5"
                  >
                    <span>+并列</span>
                  </button>

                  {workspaceTrees.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={handleExpandAll}
                        title="展开全部子目录"
                        className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition"
                      >
                        <ChevronsUpDown className="w-3.5 h-3.5 opacity-75" />
                      </button>
                      <button
                        type="button"
                        onClick={handleCollapseAll}
                        title="折叠全部子目录"
                        className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition"
                      >
                        <ChevronsDownUp className="w-3.5 h-3.5 opacity-75" />
                      </button>
                      {!isMultiRoot && primaryTree && (
                        <button
                          type="button"
                          onClick={() => onToggleBookmark(primaryTree.path)}
                          title={
                            isPrimaryBookmarked
                              ? '取消收藏此工作区'
                              : '收藏此工作区'
                          }
                          className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition"
                        >
                          <Star
                            className={`w-3.5 h-3.5 ${
                              isPrimaryBookmarked
                                ? 'fill-amber-400 text-amber-500'
                                : 'opacity-65'
                            }`}
                          />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onRefreshWorkspace()}
                        title="刷新目录树"
                        className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition"
                      >
                        <RefreshCw className="w-3.5 h-3.5 opacity-70" />
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    onClick={() => setShowHistory((v) => !v)}
                    title="收藏夹与最近打开的工作区（支持一键并列挂载或新空间打开）"
                    className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 transition"
                    style={{
                      color: showHistory ? 'var(--dp-accent)' : undefined,
                    }}
                  >
                    <Clock className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Filename Filter Input */}
              <div
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <Search className="w-3.5 h-3.5 opacity-50 shrink-0" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={
                    isMultiRoot
                      ? '跨所有并列目录筛选文件名或后缀...'
                      : '按文件名、目录名或后缀筛选...'
                  }
                  className="w-full bg-transparent outline-none text-xs"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    className="opacity-60 hover:opacity-100"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
              {/* Multi-Select Path Copy Action Bar */}
              {selectedPaths.length > 1 && (
                <div
                  className="rounded-lg border px-2 py-1.5 text-[11px] space-y-1.5"
                  style={{
                    backgroundColor: 'var(--dp-accent-soft)',
                    borderColor: 'var(--dp-accent)',
                  }}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span
                      className="font-bold"
                      style={{ color: 'var(--dp-accent)' }}
                    >
                      已多选 {selectedPaths.length} 项
                    </span>
                    <button
                      type="button"
                      onClick={clearMultiSelection}
                      title="取消多选 (Esc)"
                      className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 opacity-75 hover:opacity-100"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        void copyPathsToClipboard(
                          getOrderedSelectedPaths(),
                          'absolute'
                        )
                      }
                      title="复制所有选中项的绝对路径（每行一条，Ctrl+Shift+C）"
                      className="flex items-center justify-center gap-1 px-2 py-1 rounded-md border font-semibold transition hover:opacity-90"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text)',
                      }}
                    >
                      <Copy className="w-3 h-3 shrink-0" />
                      <span className="truncate">复制绝对路径</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void copyPathsToClipboard(
                          getOrderedSelectedPaths(),
                          'relative'
                        )
                      }
                      title="复制所有选中项相对于工作区根目录的路径（每行一条，Ctrl+Alt+C）"
                      className="flex items-center justify-center gap-1 px-2 py-1 rounded-md border font-semibold transition hover:opacity-90"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text)',
                      }}
                    >
                      <Copy className="w-3 h-3 shrink-0" />
                      <span className="truncate">复制相对路径</span>
                    </button>
                  </div>
                </div>
              )}

              {copyFeedback && (
                <div className="flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                  <Check className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{copyFeedback}</span>
                </div>
              )}
            </div>

            {/* Bookmarks & Recent Drawer */}
            {showHistory && (
              <div
                className="p-2.5 border-b max-h-64 overflow-y-auto space-y-2.5 text-xs shrink-0"
                style={{
                  borderColor: 'var(--dp-border)',
                  backgroundColor: 'var(--dp-surface)',
                }}
              >
                {bookmarks.length > 0 && (
                  <div>
                    <div className="text-[11px] font-bold opacity-60 mb-1">
                      ⭐ 收藏工作区
                    </div>
                    <div className="space-y-0.5">
                      {bookmarks.map((dir) =>
                        renderWorkspaceFolderRow(dir, '📁')
                      )}
                    </div>
                  </div>
                )}

                {recentWorkspaces.length > 0 && (
                  <div>
                    <div className="text-[11px] font-bold opacity-60 mb-1">
                      🕒 最近工作区
                    </div>
                    <div className="space-y-0.5">
                      {recentWorkspaces
                        .slice(0, 6)
                        .map((dir) => renderWorkspaceFolderRow(dir, '📂'))}
                    </div>
                  </div>
                )}

                {recentFiles.length > 0 && (
                  <div>
                    <div className="text-[11px] font-bold opacity-60 mb-1">
                      📄 最近文件
                    </div>
                    {recentFiles.slice(0, 6).map((fp) => (
                      <button
                        key={fp}
                        type="button"
                        onClick={() => {
                          onOpenRecentFile(fp);
                          setShowHistory(false);
                        }}
                        className="w-full text-left py-1 px-2 rounded hover:bg-black/5 dark:hover:bg-white/5 truncate block"
                        title={fp}
                      >
                        {getPathBasename(fp)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Main File Tree (Single-Root or Multi-Root Parallel Sections) */}
            <div
              ref={treeScrollRef}
              data-sidebar-tree="true"
              tabIndex={0}
              onKeyDown={handleTreeKeyDown}
              onContextMenu={(e) => {
                if (!primaryTree || isMultiRoot) return;
                e.preventDefault();
                setCtxMenu({
                  x: e.clientX,
                  y: e.clientY,
                  node: primaryTree,
                  isRootBlank: true,
                });
              }}
              className="flex-1 overflow-y-auto p-1.5 space-y-2 outline-none"
            >
              {workspaceTrees.length === 0 ? (
                <div
                  className="p-5 text-center text-xs space-y-3"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  <p className="font-semibold text-sm" style={{ color: 'var(--dp-text)' }}>
                    尚未挂载工作目录
                  </p>
                  <p className="leading-relaxed">
                    支持在顶部开启多个独立「工作空间」，或在当前空间内并列挂载多个文件夹，告别反复新开窗口。
                  </p>
                  <div className="flex flex-col gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={onAddParallelFolder}
                      className="w-full py-1.5 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold transition flex items-center justify-center gap-1.5"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>挂载本地工程目录</span>
                    </button>
                    <button
                      type="button"
                      onClick={onOpenNewWorkspaceDialog}
                      className="w-full py-1.5 px-3 rounded-lg border font-medium transition hover:bg-black/5 dark:hover:bg-white/5 flex items-center justify-center gap-1.5"
                      style={{
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text-secondary)',
                      }}
                    >
                      <Layers className="w-3.5 h-3.5" />
                      <span>新建独立工作空间...</span>
                    </button>
                  </div>
                </div>
              ) : !isMultiRoot ? (
                /* Clean Single-Root View */
                displayTrees[0]?.filtered &&
                displayTrees[0].filtered.children.length > 0 ? (
                  renderNodes(
                    displayTrees[0].filtered.children,
                    0,
                    displayTrees[0].original.path,
                    displayTrees[0].fileCount
                  )
                ) : (
                  <div
                    className="p-5 text-center text-xs space-y-2"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    <p className="font-semibold">
                      {search.trim()
                        ? '没有匹配当前筛选条件的文件'
                        : '此工作区目录目前为空'}
                    </p>
                    <p>
                      可右键空白处新建文件/文件夹，或点击上方「+并列」同时挂载第二个工作路径。
                    </p>
                  </div>
                )
              ) : (
                /* Multi-Root Parallel Folders View */
                displayTrees.map(({ original, filtered, fileCount }, rootIdx) => {
                  const accent =
                    WORKSPACE_ACCENTS[rootIdx % WORKSPACE_ACCENTS.length];
                  const isRootCollapsed =
                    !search.trim() && !!collapsedRoots[original.path];
                  const isActiveRoot = pathsEqual(activeRootPath, original.path);
                  const rootBookmarked = bookmarks.some((b) =>
                    pathsEqual(b, original.path)
                  );
                  const hasVisibleChildren =
                    Boolean(filtered && filtered.children.length > 0);

                  return (
                    <div
                      key={original.path}
                      className="rounded-lg border overflow-hidden"
                      style={{
                        borderColor: isActiveRoot
                          ? accent.border
                          : 'var(--dp-border)',
                        backgroundColor: 'var(--dp-surface)',
                      }}
                    >
                      {/* Collapsible Root Section Header */}
                      <div
                        onClick={() => toggleRootSection(original.path)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setCtxMenu({
                            x: e.clientX,
                            y: e.clientY,
                            node: original,
                            isMountedRoot: true,
                          });
                        }}
                        style={{
                          borderLeft: `3px solid ${accent.dot}`,
                          backgroundColor: isActiveRoot
                            ? accent.badgeBg
                            : 'var(--dp-sidebar)',
                        }}
                        className="group flex items-center justify-between gap-1 px-2 py-1.5 cursor-pointer select-none border-b transition hover:opacity-95"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {isRootCollapsed ? (
                            <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-70" />
                          ) : (
                            <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" />
                          )}
                          <span
                            className="text-xs font-bold truncate"
                            title={`${original.path}\n文件总数：${fileCount}`}
                          >
                            {original.name}
                          </span>
                          <span
                            className="text-[10px] font-mono px-1 rounded shrink-0"
                            style={{
                              backgroundColor: 'var(--dp-surface)',
                              color: 'var(--dp-text-muted)',
                            }}
                          >
                            {fileCount}
                          </span>
                          {isActiveRoot && (
                            <span
                              className="w-1.5 h-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: accent.dot }}
                              title="当前聚焦文件所属根路径（F5 与终端自动跟随此路径）"
                            />
                          )}
                        </div>

                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center gap-0.5 shrink-0"
                        >
                          <button
                            type="button"
                            onClick={() => openCreateDialog(original.path, false)}
                            title={`在「${original.name}」根目录新建文件`}
                            className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 opacity-75 hover:opacity-100"
                          >
                            <FilePlus className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openCreateDialog(original.path, true)}
                            title={`在「${original.name}」根目录新建子文件夹`}
                            className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 opacity-75 hover:opacity-100"
                          >
                            <FolderPlus className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onToggleBookmark(original.path)}
                            title={
                              rootBookmarked ? '取消收藏此路径' : '收藏此路径'
                            }
                            className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 opacity-75 hover:opacity-100"
                          >
                            <Star
                              className={`w-3 h-3 ${
                                rootBookmarked
                                  ? 'fill-amber-400 text-amber-500'
                                  : ''
                              }`}
                            />
                          </button>
                          <button
                            type="button"
                            onClick={() => onRemoveRootFolder(original.path)}
                            title={`从当前工作空间移除「${original.name}」挂载（不会删除本地文件）`}
                            className="p-0.5 rounded hover:bg-rose-500/15 hover:text-rose-500 opacity-65 hover:opacity-100 transition"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Root Tree Children */}
                      {!isRootCollapsed && (
                        <div className="p-1">
                          {hasVisibleChildren && filtered ? (
                            renderNodes(
                              filtered.children,
                              0,
                              original.path,
                              fileCount
                            )
                          ) : (
                            <div
                              className="py-2 px-3 text-[11px] italic"
                              style={{ color: 'var(--dp-text-muted)' }}
                            >
                              {search.trim()
                                ? '无匹配筛选条件的文件'
                                : '(空目录，可点击右上角 + 新建文件)'}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </>
        ) : mode === 'search' ? (
          /* Full-Text Multi-Root Workspace Search Panel */
          <div className="flex-1 flex flex-col min-h-0">
            <div
              className="p-2.5 border-b space-y-2 shrink-0"
              style={{ borderColor: 'var(--dp-border)' }}
            >
              <div
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                {ftSearching ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500 shrink-0" />
                ) : (
                  <Search className="w-3.5 h-3.5 opacity-50 shrink-0" />
                )}
                <input
                  type="text"
                  autoFocus
                  value={ftQuery}
                  onChange={(e) => setFtQuery(e.target.value)}
                  placeholder={
                    isMultiRoot
                      ? '跨并列工作路径搜索代码或文档...'
                      : '搜索工作区代码或文档内容...'
                  }
                  className="w-full bg-transparent outline-none text-xs"
                />
                {ftQuery && (
                  <button
                    type="button"
                    onClick={() => setFtQuery('')}
                    className="opacity-60 hover:opacity-100"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setFtCaseSensitive((v) => !v)}
                  title="区分大小写 (Aa)"
                  className="px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border"
                  style={{
                    backgroundColor: ftCaseSensitive
                      ? 'var(--dp-accent)'
                      : 'transparent',
                    borderColor: ftCaseSensitive
                      ? 'var(--dp-accent)'
                      : 'var(--dp-border)',
                    color: ftCaseSensitive ? '#fff' : 'var(--dp-text-muted)',
                  }}
                >
                  Aa
                </button>
              </div>

              {/* Scope Filter Chips when Multiple Roots are Mounted */}
              {isMultiRoot && (
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setFtScopeRoot('all')}
                    className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold border transition"
                    style={{
                      backgroundColor:
                        ftScopeRoot === 'all'
                          ? 'var(--dp-accent-soft)'
                          : 'var(--dp-surface)',
                      borderColor:
                        ftScopeRoot === 'all'
                          ? 'var(--dp-accent)'
                          : 'var(--dp-border)',
                      color:
                        ftScopeRoot === 'all'
                          ? 'var(--dp-accent)'
                          : 'var(--dp-text-secondary)',
                    }}
                  >
                    全部路径 ({workspaceTrees.length})
                  </button>
                  {workspaceTrees.map((root) => {
                    const selected = pathsEqual(ftScopeRoot, root.path);
                    return (
                      <button
                        key={root.path}
                        type="button"
                        onClick={() => setFtScopeRoot(root.path)}
                        title={root.path}
                        className="px-2 py-0.5 rounded-md text-[10.5px] font-medium border truncate max-w-[120px] transition"
                        style={{
                          backgroundColor: selected
                            ? 'var(--dp-accent-soft)'
                            : 'var(--dp-surface)',
                          borderColor: selected
                            ? 'var(--dp-accent)'
                            : 'var(--dp-border)',
                          color: selected
                            ? 'var(--dp-accent)'
                            : 'var(--dp-text-secondary)',
                        }}
                      >
                        {root.name}
                      </button>
                    );
                  })}
                </div>
              )}

              {ftQuery.trim() && (
                <div
                  className="text-[11px] flex justify-between"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  <span>
                    共找到 <b>{ftHits.length}</b> 处匹配
                    {ftHits.length >= 250 ? '（显示前 250 条）' : ''}
                  </span>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-1.5 space-y-1">
              {workspaceTrees.length === 0 ? (
                <div
                  className="p-5 text-center text-xs"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  请先挂载一个或多个本地工作区文件夹后再执行全文检索。
                </div>
              ) : !ftQuery.trim() ? (
                <div
                  className="p-5 text-center text-xs leading-relaxed"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  输入函数名、变量名或讲义关键词，即可跨所有已挂载目录的 `.py` / `.md` / `.js` / `.json` 文件极速定位到具体行号。
                </div>
              ) : ftHits.length === 0 && !ftSearching ? (
                <div
                  className="p-5 text-center text-xs"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  未找到包含「{ftQuery}」的内容
                </div>
              ) : (
                ftHits.map((hit, idx) => (
                  <button
                    key={`${hit.path}:${hit.line}:${idx}`}
                    type="button"
                    onClick={() => onOpenSearchHit(hit)}
                    className="w-full text-left p-2 rounded-lg border transition hover:border-blue-500/50 hover:bg-black/5 dark:hover:bg-white/5 space-y-1"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5 text-xs">
                      <span className="flex items-center gap-1.5 min-w-0 font-semibold">
                        <FileBadge
                          kind={hit.kind}
                          language={hit.language}
                          name={hit.name}
                        />
                        <span className="truncate">{hit.name}</span>
                        {isMultiRoot && (
                          <span
                            className="text-[10px] px-1 py-0.2 rounded shrink-0 font-normal truncate max-w-[90px]"
                            style={{
                              backgroundColor: 'var(--dp-sidebar)',
                              color: 'var(--dp-text-muted)',
                            }}
                            title={hit.rootPath}
                          >
                            {hit.rootName}
                          </span>
                        )}
                      </span>
                      <span className="text-[10.5px] font-mono px-1.5 py-0.2 rounded bg-blue-500/10 text-blue-600 dark:text-sky-400 shrink-0">
                        第 {hit.line} 行
                      </span>
                    </div>
                    <div
                      className="text-[11px] font-mono truncate"
                      style={{ color: 'var(--dp-text-secondary)' }}
                      title={hit.preview}
                    >
                      {hit.preview}
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        ) : mode === 'git' ? (
          <GitPanel
            rootPaths={workspaceTrees.map((t) => t.path)}
            activeRootPath={activeRootPath}
            onOpenFilePath={onOpenRecentFile}
          />
        ) : (
          <AiSessionsPanel
            rootPaths={workspaceTrees.map((t) => t.path)}
            onOpenSessionNote={onOpenAiSessionNote}
            onJumpToVault={onOpenInVault}
          />
        )}
      </div>

      {/* Right Drag Resize Handle */}
      <div
        onMouseDown={startResize}
        onDoubleClick={() => setWidth(296)}
        title="左右拖拽调整侧边栏宽度（双击恢复默认宽度）"
        className="w-1 h-full cursor-col-resize hover:bg-blue-500/60 transition shrink-0"
      />

      {/* Right-Click Context Menu */}
      {ctxMenu && (() => {
        const isMultiCtx =
          !ctxMenu.isRootBlank &&
          !ctxMenu.isMountedRoot &&
          selectedPaths.length > 1 &&
          selectedPathKeys.has(normalizePathKey(ctxMenu.node.path));
        const orderedSelected = isMultiCtx
          ? getOrderedSelectedPaths()
          : [ctxMenu.node.path];
        const selectedFileNodes = isMultiCtx
          ? orderedSelected
              .map((p) => visibleNodeByKey.get(normalizePathKey(p)))
              .filter(
                (n): n is FileTreeNode => Boolean(n && n.kind !== 'folder')
              )
          : [];

        return (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              left: `${Math.min(ctxMenu.x, window.innerWidth - 235)}px`,
              top: `${Math.min(ctxMenu.y, window.innerHeight - 310)}px`,
              backgroundColor: 'var(--dp-elevated)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text)',
            }}
            className="fixed z-50 w-64 py-1 rounded-xl border shadow-xl text-xs"
          >
            {isMultiCtx ? (
              <>
                <div
                  className="px-3 py-1 text-[11px] font-bold"
                  style={{ color: 'var(--dp-accent)' }}
                >
                  已多选 {orderedSelected.length} 项
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void copyPathsToClipboard(orderedSelected, 'absolute');
                    setCtxMenu(null);
                  }}
                  className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Copy className="w-3.5 h-3.5 opacity-75 shrink-0" />
                    <span className="truncate">复制绝对路径（{orderedSelected.length} 项）</span>
                  </span>
                  <kbd className="text-[10px] font-mono opacity-55 shrink-0">Ctrl+Shift+C</kbd>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void copyPathsToClipboard(orderedSelected, 'relative');
                    setCtxMenu(null);
                  }}
                  className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Copy className="w-3.5 h-3.5 opacity-75 shrink-0" />
                    <span className="truncate">复制相对路径（{orderedSelected.length} 项）</span>
                  </span>
                  <kbd className="text-[10px] font-mono opacity-55 shrink-0">Ctrl+Alt+C</kbd>
                </button>
                {selectedFileNodes.length > 0 && (
                  <>
                    <div
                      className="my-1 border-t"
                      style={{ borderColor: 'var(--dp-border)' }}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        selectedFileNodes
                          .slice(0, 20)
                          .forEach((n) => onOpenNode(n, false));
                        setCtxMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                    >
                      <FolderOpen className="w-3.5 h-3.5 opacity-70" />
                      <span>
                        批量打开所选文件（{Math.min(selectedFileNodes.length, 20)}）
                      </span>
                    </button>
                  </>
                )}
                <div
                  className="my-1 border-t"
                  style={{ borderColor: 'var(--dp-border)' }}
                />
                <button
                  type="button"
                  onClick={() => {
                    clearMultiSelection();
                    setCtxMenu(null);
                  }}
                  className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <span className="flex items-center gap-2">
                    <X className="w-3.5 h-3.5 opacity-70" />
                    <span>取消多选</span>
                  </span>
                  <kbd className="text-[10px] font-mono opacity-55 shrink-0">Esc</kbd>
                </button>
              </>
            ) : (
              <>
                {ctxMenu.node.kind !== 'folder' && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenNode(ctxMenu.node, false);
                        setCtxMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                    >
                      <FolderOpen className="w-3.5 h-3.5 opacity-70" />
                      <span>打开文件</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenNode(ctxMenu.node, true);
                        setCtxMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                    >
                      <Columns2 className="w-3.5 h-3.5 opacity-70" />
                      <span>在右侧分屏打开</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void openFileInSystem(ctxMenu.node.path);
                        setCtxMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                    >
                      <ExternalLink className="w-3.5 h-3.5 opacity-70" />
                      <span>用系统默认程序打开</span>
                    </button>
                    <div
                      className="my-1 border-t"
                      style={{ borderColor: 'var(--dp-border)' }}
                    />
                  </>
                )}

                <button
                  type="button"
                  onClick={() => {
                    const parentDir =
                      ctxMenu.node.kind === 'folder'
                        ? ctxMenu.node.path
                        : ctxMenu.node.path.replace(/\\[^\\]+$/, '');
                    openCreateDialog(parentDir, false);
                    setCtxMenu(null);
                  }}
                  className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <FilePlus className="w-3.5 h-3.5 opacity-70 shrink-0" />
                    <span className="truncate">
                      {ctxMenu.isRootBlank || ctxMenu.isMountedRoot
                        ? '在此根目录新建文件...'
                        : ctxMenu.node.kind === 'folder'
                          ? '在此文件夹内新建文件...'
                          : '在同级目录新建文件...'}
                    </span>
                  </span>
                  <kbd className="text-[10px] font-mono opacity-55 shrink-0">Alt+N</kbd>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const parentDir =
                      ctxMenu.node.kind === 'folder'
                        ? ctxMenu.node.path
                        : ctxMenu.node.path.replace(/\\[^\\]+$/, '');
                    openCreateDialog(parentDir, true);
                    setCtxMenu(null);
                  }}
                  className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <FolderPlus className="w-3.5 h-3.5 opacity-70 shrink-0" />
                    <span className="truncate">
                      {ctxMenu.isRootBlank || ctxMenu.isMountedRoot
                        ? '在此根目录新建文件夹...'
                        : ctxMenu.node.kind === 'folder'
                          ? '在此文件夹内新建子文件夹...'
                          : '在同级目录新建文件夹...'}
                    </span>
                  </span>
                  <kbd className="text-[10px] font-mono opacity-55 shrink-0">Alt+Shift+N</kbd>
                </button>

                {!ctxMenu.isRootBlank && !ctxMenu.isMountedRoot && (
                  <button
                    type="button"
                    onClick={() => {
                      setActionError(null);
                      setActionDialog({
                        type: 'rename',
                        targetPath: ctxMenu.node.path,
                        value: ctxMenu.node.name,
                      });
                      setCtxMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Edit3 className="w-3.5 h-3.5 opacity-70 shrink-0" />
                      <span>重命名...</span>
                    </span>
                    <kbd className="text-[10px] font-mono opacity-55 shrink-0">F2</kbd>
                  </button>
                )}

                <div
                  className="my-1 border-t"
                  style={{ borderColor: 'var(--dp-border)' }}
                />

                <button
                  type="button"
                  onClick={() => {
                    void copyPathsToClipboard([ctxMenu.node.path], 'absolute');
                    setCtxMenu(null);
                  }}
                  className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Copy className="w-3.5 h-3.5 opacity-70 shrink-0" />
                    <span>复制绝对路径</span>
                  </span>
                  <kbd className="text-[10px] font-mono opacity-55 shrink-0">Ctrl+Shift+C</kbd>
                </button>

                {!ctxMenu.isRootBlank && !ctxMenu.isMountedRoot && (
                  <button
                    type="button"
                    onClick={() => {
                      void copyPathsToClipboard([ctxMenu.node.path], 'relative');
                      setCtxMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Copy className="w-3.5 h-3.5 opacity-70 shrink-0" />
                      <span>复制相对路径</span>
                    </span>
                    <kbd className="text-[10px] font-mono opacity-55 shrink-0">Ctrl+Alt+C</kbd>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    void revealInExplorer(ctxMenu.node.path);
                    setCtxMenu(null);
                  }}
                  className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <ExternalLink className="w-3.5 h-3.5 opacity-70 shrink-0" />
                    <span>在资源管理器中显示</span>
                  </span>
                  <kbd className="text-[10px] font-mono opacity-55 shrink-0">Shift+Alt+R</kbd>
                </button>

                {onOpenTerminalInFolder && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetDir =
                        ctxMenu.node.kind === 'folder' || ctxMenu.isMountedRoot || ctxMenu.isRootBlank
                          ? ctxMenu.node.path
                          : ctxMenu.node.path.replace(/[\\/][^\\/]+$/, '');
                      setCtxMenu(null);
                      onOpenTerminalInFolder(targetDir);
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <Terminal className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>
                      {ctxMenu.node.kind === 'folder' || ctxMenu.isMountedRoot || ctxMenu.isRootBlank
                        ? '在集成终端中打开'
                        : '在所在目录打开集成终端'}
                    </span>
                  </button>
                )}

                {ctxMenu.node.kind === 'folder' && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetDir = ctxMenu.node.path;
                      setCtxMenu(null);
                      void openInContextVault(null, targetDir);
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-blue-600 dark:text-sky-400" />
                    <span>在 Context Vault 定位此目录会话</span>
                  </button>
                )}

                {ctxMenu.isMountedRoot && (
                  <>
                    <div
                      className="my-1 border-t"
                      style={{ borderColor: 'var(--dp-border)' }}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const p = ctxMenu.node.path;
                        setCtxMenu(null);
                        onRefreshWorkspace(p);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                    >
                      <RefreshCw className="w-3.5 h-3.5 opacity-70" />
                      <span>刷新此挂载目录</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const p = ctxMenu.node.path;
                        setCtxMenu(null);
                        onRemoveRootFolder(p);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10"
                    >
                      <Unplug className="w-3.5 h-3.5" />
                      <span>从空间移除此并列目录</span>
                    </button>
                  </>
                )}

                {!ctxMenu.isRootBlank && !ctxMenu.isMountedRoot && (
                  <>
                    <div
                      className="my-1 border-t"
                      style={{ borderColor: 'var(--dp-border)' }}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setActionError(null);
                        setActionDialog({
                          type: 'delete',
                          targetPath: ctxMenu.node.path,
                          name: ctxMenu.node.name,
                          isDir: ctxMenu.node.kind === 'folder',
                        });
                        setCtxMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          删除{ctxMenu.node.kind === 'folder' ? '文件夹' : '文件'}...
                        </span>
                      </span>
                      <kbd className="text-[10px] font-mono opacity-65 shrink-0">Del</kbd>
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        );
      })()}

      {/* Centered Modal Dialog for Create / Rename / Delete */}
      {actionDialog && (
        <div
          onMouseDown={() => setActionDialog(null)}
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px] flex items-center justify-center p-4"
        >
          <div
            onMouseDown={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border shadow-2xl p-5 space-y-3.5 text-xs"
            style={{
              backgroundColor: 'var(--dp-elevated)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text)',
            }}
          >
            {actionDialog.type === 'delete' ? (
              <>
                <div className="text-sm font-bold text-rose-600 dark:text-rose-400">
                  确认删除{actionDialog.isDir ? '文件夹' : '文件'}
                </div>
                <p
                  className="leading-relaxed"
                  style={{ color: 'var(--dp-text-secondary)' }}
                >
                  确定永久删除「<b>{actionDialog.name}</b>」
                  {actionDialog.isDir ? '及其内部所有内容' : ''}吗？此操作无法撤销。
                </p>
                <div
                  className="px-2.5 py-1.5 rounded-lg font-mono text-[11px] break-all border"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                    color: 'var(--dp-text-muted)',
                  }}
                >
                  {actionDialog.targetPath}
                </div>
                {actionError && (
                  <div className="text-xs text-rose-500 font-medium">
                    {actionError}
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setActionDialog(null)}
                    className="px-3.5 py-1.5 rounded-lg border font-medium hover:opacity-85 transition"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border-strong)',
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => void submitActionDialog()}
                    className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold shadow-sm transition"
                  >
                    确认删除
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-sm font-bold">
                    {actionDialog.type === 'create'
                      ? actionDialog.isDir
                        ? '📁 新建文件夹'
                        : '📄 新建文件'
                      : '✏️ 重命名'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setActionDialog(null)}
                    className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {actionDialog.type === 'create' && (
                  <div
                    className="px-2.5 py-1.5 rounded-lg text-[11px] break-all border"
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border)',
                      color: 'var(--dp-text-secondary)',
                    }}
                  >
                    创建位置：<b>{actionDialog.parentDir}</b>
                  </div>
                )}

                <div>
                  <label
                    className="block mb-1 font-medium"
                    style={{ color: 'var(--dp-text-secondary)' }}
                  >
                    {actionDialog.type === 'create'
                      ? actionDialog.isDir
                        ? '请输入文件夹名称：'
                        : '请输入文件名（如 demo.py、note.md、config.json）：'
                      : '请输入新名称：'}
                  </label>
                  <input
                    ref={dialogInputRef}
                    type="text"
                    value={actionDialog.value}
                    onChange={(e) =>
                      setActionDialog({
                        ...actionDialog,
                        value: e.target.value,
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void submitActionDialog();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setActionDialog(null);
                      }
                    }}
                    className="w-full px-3 py-2 rounded-lg border outline-none text-xs font-medium focus:ring-2 focus:ring-blue-500/30"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-accent)',
                      color: 'var(--dp-text)',
                    }}
                  />
                </div>

                {actionError && (
                  <div className="text-xs text-rose-500 font-medium">
                    {actionError}
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setActionDialog(null)}
                    className="px-3.5 py-1.5 rounded-lg border font-medium hover:opacity-85 transition"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border-strong)',
                    }}
                  >
                    取消 (Esc)
                  </button>
                  <button
                    type="button"
                    onClick={() => void submitActionDialog()}
                    className="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold shadow-sm transition"
                  >
                    {actionDialog.type === 'rename'
                      ? '确定重命名 (Enter)'
                      : '确定创建 (Enter)'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </aside>
  );
};
