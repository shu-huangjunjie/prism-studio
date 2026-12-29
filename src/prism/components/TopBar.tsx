import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Bot,
  ChevronDown,
  Code2,
  Columns2,
  Edit3,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  Layers,
  ListTree,
  Loader2,
  Minus,
  Moon,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Sunset,
  Terminal,
  X,
} from 'lucide-react';
import type { ContentWidth, DocKind, ThemeMode } from '@/types';
import {
  formatWorkspaceSessionLabel,
  getPathBasename,
  pathsEqual,
  WORKSPACE_ACCENTS,
  type WorkspaceSession,
} from '@/utils/workspaceUtils';

interface TopBarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  hasMountedFolders: boolean;
  currentRootPaths: string[];
  recentWorkspaces: string[];
  onPickFolder: () => void;
  onPickFolderNewWorkspace: () => void;
  onPickParallelFolder: () => void;
  onOpenRecentInNewWorkspace: (folderPath: string) => void;
  onAppendRecentFolder: (folderPath: string) => void;
  onPickFile: () => void;
  onNewScratchpad: () => void;
  onNewNotebook?: () => void;
  onOpenQuickSearch: () => void;
  quickOpenShortcut?: string;
  activeDocKind: Exclude<DocKind, 'folder'> | null;
  consoleOpen: boolean;
  onToggleConsole: () => void;
  isCodeRunning: boolean;
  splitMode: boolean;
  onToggleSplit: () => void;
  tocOpen: boolean;
  onToggleToc: () => void;
  agentPanelOpen?: boolean;
  onToggleAgentPanel?: () => void;
  isAgentStreaming?: boolean;
  agentShortcut?: string;
  theme: ThemeMode;
  onChangeTheme: (theme: ThemeMode) => void;
  fontSize: number;
  zoomPctOverride?: number | null;
  onChangeFontSize: (delta: number) => void;
  onResetFontSize: () => void;
  contentWidth: ContentWidth;
  widthLabelOverride?: string | null;
  onCycleWidth: () => void;
  isPortable?: boolean;
  // Merged Workspace Session Strip props (formerly second row WorkspaceBar)
  workspaces: WorkspaceSession[];
  activeWorkspaceId: string;
  effectiveWorkingDir: string | null;
  isCwdAuto: boolean;
  onSelectWorkspace: (workspaceId: string) => void;
  onCloseWorkspace: (workspaceId: string) => void;
  onRenameWorkspace: (workspaceId: string, newName: string) => void;
  onCreateBlankWorkspace: () => void;
  onAddParallelFolderToWorkspace: (workspaceId?: string) => void;
  onRefreshWorkspace: (workspaceId: string) => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  sidebarOpen,
  onToggleSidebar,
  hasMountedFolders,
  currentRootPaths,
  recentWorkspaces,
  onPickFolder,
  onPickFolderNewWorkspace,
  onPickParallelFolder,
  onOpenRecentInNewWorkspace,
  onAppendRecentFolder,
  onPickFile,
  onNewScratchpad,
  onNewNotebook,
  onOpenQuickSearch,
  quickOpenShortcut = 'Ctrl+P',
  activeDocKind,
  consoleOpen,
  onToggleConsole,
  isCodeRunning,
  splitMode,
  onToggleSplit,
  tocOpen,
  onToggleToc,
  agentPanelOpen = false,
  onToggleAgentPanel,
  isAgentStreaming = false,
  agentShortcut = 'Ctrl+I',
  theme,
  onChangeTheme,
  fontSize,
  zoomPctOverride,
  onChangeFontSize,
  onResetFontSize,
  contentWidth,
  widthLabelOverride,
  onCycleWidth,
  workspaces,
  activeWorkspaceId,
  effectiveWorkingDir,
  isCwdAuto,
  onSelectWorkspace,
  onCloseWorkspace,
  onRenameWorkspace,
  onCreateBlankWorkspace,
  onAddParallelFolderToWorkspace,
  onRefreshWorkspace,
}) => {
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const folderMenuRef = useRef<HTMLDivElement>(null);

  // Inline workspace rename & right-click context menu
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    ws: WorkspaceSession;
  } | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!folderMenuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (
        folderMenuRef.current &&
        !folderMenuRef.current.contains(e.target as Node)
      ) {
        setFolderMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFolderMenuOpen(false);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [folderMenuOpen]);

  useEffect(() => {
    if (renamingId) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renamingId]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [ctxMenu]);

  const startRename = (ws: WorkspaceSession) => {
    setRenamingId(ws.id);
    setRenameDraft(ws.name ?? formatWorkspaceSessionLabel(ws));
    setCtxMenu(null);
  };

  const commitRename = (wsId: string) => {
    onRenameWorkspace(wsId, renameDraft.trim());
    setRenamingId(null);
  };

  const widthLabels: Record<ContentWidth, string> = {
    narrow: '窄版书页',
    comfortable: '适中宽幅',
    wide: '全宽铺满',
  };

  const supportsOutline =
    activeDocKind === 'markdown' ||
    activeDocKind === 'code' ||
    activeDocKind === 'notebook';

  const unmountedRecents = recentWorkspaces
    .filter((rw) => !currentRootPaths.some((cp) => pathsEqual(cp, rw)))
    .slice(0, 4);

  const cwdShort = effectiveWorkingDir
    ? getPathBasename(effectiveWorkingDir)
    : null;

  const consoleTooltip = effectiveWorkingDir
    ? `打开/收起底部运行与命令终端 (Ctrl+\`)\n当前工作目录：${effectiveWorkingDir}（${
        isCwdAuto ? '⚡ 自动跟随' : '📌 固定路径'
      }）`
    : '打开/收起底部运行与命令终端 (Ctrl+`)';

  return (
    <header
      data-unified-topbar="true"
      className="h-11 px-2.5 flex items-center justify-between border-b shrink-0 gap-1.5 select-none relative z-40"
      style={{
        backgroundColor: 'var(--dp-surface)',
        borderColor: 'var(--dp-border)',
      }}
    >
      {/* Left Cluster: Sidebar Toggle + Smart Open Menu + File/Code Quick Icons */}
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={onToggleSidebar}
          title={sidebarOpen ? '收起左侧资源栏 (Ctrl+B)' : '展开左侧资源栏 (Ctrl+B)'}
          aria-label={sidebarOpen ? '收起左侧资源栏' : '展开左侧资源栏'}
          className="p-1.5 rounded-lg transition hover:opacity-80 shrink-0"
          style={{
            backgroundColor: sidebarOpen ? 'var(--dp-accent-soft)' : 'transparent',
            color: sidebarOpen ? 'var(--dp-accent)' : 'var(--dp-text-secondary)',
          }}
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        {/* Smart Folder / Open Dropdown */}
        <div ref={folderMenuRef} className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              if (!hasMountedFolders) {
                onPickFolder();
              } else {
                setFolderMenuOpen((v) => !v);
              }
            }}
            title={
              hasMountedFolders
                ? '打开工作文件夹、并列目录、本地文件或最近工程'
                : '打开本地工作区文件夹'
            }
            className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold transition shadow-sm text-white bg-blue-600 hover:bg-blue-700"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span className="hidden xl:inline">打开</span>
            {hasMountedFolders && (
              <ChevronDown className="w-3 h-3 opacity-85 -ml-0.5" />
            )}
          </button>

          {folderMenuOpen && (
            <div
              className="absolute left-0 top-full mt-1.5 w-80 rounded-xl border shadow-2xl p-1.5 z-50 text-xs space-y-0.5"
              style={{
                backgroundColor: 'var(--dp-elevated)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text)',
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setFolderMenuOpen(false);
                  onPickFolderNewWorkspace();
                }}
                className="w-full text-left p-2 rounded-lg flex items-start gap-2.5 hover:bg-blue-500/10 transition"
              >
                <div className="w-7 h-7 rounded-lg bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 mt-0.5">
                  <Layers className="w-4 h-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-blue-600 dark:text-sky-400">
                      在新工作空间中打开...
                    </span>
                    <kbd
                      className="px-1.5 py-0.2 rounded text-[10px] font-mono border shrink-0"
                      style={{
                        backgroundColor: 'var(--dp-sidebar)',
                        borderColor: 'var(--dp-border)',
                        color: 'var(--dp-text-muted)',
                      }}
                    >
                      Ctrl+Shift+O
                    </kbd>
                  </div>
                  <p
                    className="text-[11px] mt-0.5 leading-snug"
                    style={{ color: 'var(--dp-text-secondary)' }}
                  >
                    保留当前空间与打开的标签页，顶栏一键 0ms 切换
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setFolderMenuOpen(false);
                  onPickParallelFolder();
                }}
                className="w-full text-left p-2 rounded-lg flex items-start gap-2.5 hover:bg-emerald-500/10 transition"
              >
                <div className="w-7 h-7 rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 mt-0.5">
                  <FolderPlus className="w-4 h-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-emerald-700 dark:text-emerald-300">
                      追加为当前空间的并列路径...
                    </span>
                    <kbd
                      className="px-1.5 py-0.2 rounded text-[10px] font-mono border shrink-0"
                      style={{
                        backgroundColor: 'var(--dp-sidebar)',
                        borderColor: 'var(--dp-border)',
                        color: 'var(--dp-text-muted)',
                      }}
                    >
                      Ctrl+Alt+O
                    </kbd>
                  </div>
                  <p
                    className="text-[11px] mt-0.5 leading-snug"
                    style={{ color: 'var(--dp-text-secondary)' }}
                  >
                    在左侧目录树同时挂载两个以上工程路径，支持同屏对照
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setFolderMenuOpen(false);
                  onPickFolder();
                }}
                className="w-full text-left p-2 rounded-lg flex items-start gap-2.5 hover:bg-black/5 dark:hover:bg-white/5 transition"
              >
                <div
                  className="w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 mt-0.5"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                    color: 'var(--dp-text-secondary)',
                  }}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </div>
                <div className="min-w-0 flex-1">
                  <span className="font-semibold">替换当前空间主目录...</span>
                  <p
                    className="text-[11px] mt-0.5 leading-snug"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    将当前工作空间切换为另一个新的文件夹
                  </p>
                </div>
              </button>

              <div
                className="my-1 border-t"
                style={{ borderColor: 'var(--dp-border)' }}
              />

              <div className="grid grid-cols-3 gap-1 px-1 py-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setFolderMenuOpen(false);
                    onPickFile();
                  }}
                  className="flex items-center justify-center gap-1 px-1.5 py-1.5 rounded-lg border text-[11px] font-medium hover:bg-black/5 dark:hover:bg-white/5 transition"
                  style={{ borderColor: 'var(--dp-border)' }}
                >
                  <FilePlus2 className="w-3.5 h-3.5 shrink-0" />
                  <span>打开文件</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFolderMenuOpen(false);
                    onNewScratchpad();
                  }}
                  className="flex items-center justify-center gap-1 px-1.5 py-1.5 rounded-lg border text-[11px] font-medium text-emerald-700 dark:text-emerald-300 border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/15 transition"
                >
                  <Code2 className="w-3.5 h-3.5 shrink-0" />
                  <span>代码页</span>
                </button>
                {onNewNotebook && (
                  <button
                    type="button"
                    onClick={() => {
                      setFolderMenuOpen(false);
                      onNewNotebook();
                    }}
                    className="flex items-center justify-center gap-1 px-1.5 py-1.5 rounded-lg border text-[11px] font-medium text-orange-700 dark:text-orange-300 border-orange-500/35 bg-orange-500/10 hover:bg-orange-500/15 transition"
                  >
                    <BookOpen className="w-3.5 h-3.5 shrink-0" />
                    <span>Notebook</span>
                  </button>
                )}
              </div>

              {unmountedRecents.length > 0 && (
                <>
                  <div
                    className="my-1 border-t"
                    style={{ borderColor: 'var(--dp-border)' }}
                  />
                  <div className="px-2 py-1">
                    <div
                      className="text-[10.5px] font-semibold mb-1"
                      style={{ color: 'var(--dp-text-muted)' }}
                    >
                      🕒 快速挂载最近工程路径
                    </div>
                    <div className="space-y-1">
                      {unmountedRecents.map((dir) => {
                        const base = getPathBasename(dir);
                        return (
                          <div
                            key={dir}
                            className="flex items-center justify-between gap-1.5 px-2 py-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/5"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setFolderMenuOpen(false);
                                onOpenRecentInNewWorkspace(dir);
                              }}
                              title={`在新工作空间中打开：${dir}`}
                              className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                            >
                              <FolderOpen className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                              <span className="truncate font-medium">{base}</span>
                            </button>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => {
                                  setFolderMenuOpen(false);
                                  onAppendRecentFolder(dir);
                                }}
                                title={`追加为并列路径：${dir}`}
                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25 transition"
                              >
                                +并列
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setFolderMenuOpen(false);
                                  onOpenRecentInNewWorkspace(dir);
                                }}
                                title={`在新空间打开：${dir}`}
                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-500/15 text-blue-700 dark:text-sky-300 hover:bg-blue-500/25 transition"
                              >
                                新空间
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onPickFile}
          title="打开本地文件 (Markdown / PDF / Python / 代码 · Ctrl+O)"
          aria-label="打开文件"
          className="p-1.5 rounded-lg border transition hover:opacity-85 shrink-0"
          style={{
            borderColor: 'var(--dp-border)',
            backgroundColor: 'var(--dp-elevated)',
            color: 'var(--dp-text-secondary)',
          }}
        >
          <FilePlus2 className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onNewScratchpad}
          title="新建轻量代码实验页 (Python / JS / TS / PowerShell / Rust · Ctrl+N)"
          aria-label="新建代码"
          className="p-1.5 rounded-lg border transition hover:opacity-90 shrink-0 text-emerald-700 dark:text-emerald-300 border-emerald-500/40 bg-emerald-500/10"
        >
          <Code2 className="w-3.5 h-3.5" />
        </button>

        {onNewNotebook && (
          <button
            type="button"
            data-topbar-new-notebook="true"
            onClick={onNewNotebook}
            title="新建交互式 Jupyter Notebook (.ipynb) — 支持分段运行 Python、Matplotlib 绘图与 Pandas 表格"
            aria-label="新建 Jupyter Notebook"
            className="flex items-center gap-1 px-1.5 py-1 rounded-lg border transition hover:opacity-90 shrink-0 text-[11px] font-semibold text-orange-700 dark:text-orange-300 border-orange-500/40 bg-orange-500/10"
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span className="hidden 2xl:inline">Notebook</span>
          </button>
        )}

        <div
          aria-hidden="true"
          className="h-4 w-px mx-0.5 shrink-0"
          style={{ backgroundColor: 'var(--dp-border-strong)', opacity: 0.7 }}
        />
      </div>

      {/* Center-Left Flexible Lane: Multi-Workspace 0ms Switcher Pills */}
      <div className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto no-scrollbar py-0.5">
        {workspaces.map((ws, idx) => {
          const isActive = ws.id === activeWorkspaceId;
          const accent =
            WORKSPACE_ACCENTS[ws.accentIndex % WORKSPACE_ACCENTS.length];
          const label = formatWorkspaceSessionLabel(ws);
          const openTabCount = ws.leftTabs.length + ws.rightTabs.length;
          const hasDirty =
            ws.leftTabs.some((t) => t.isDirty) ||
            ws.rightTabs.some((t) => t.isDirty);
          const canCloseOrReset =
            workspaces.length > 1 ||
            ws.rootPaths.length > 0 ||
            openTabCount > 0;
          const shortcutHint = idx < 9 ? `Alt+${idx + 1}` : '';
          const rootsTooltip =
            ws.rootPaths.length > 0
              ? ws.rootPaths.map((p, i) => `  ${i + 1}. ${p}`).join('\n')
              : '  (尚未挂载文件夹)';

          return (
            <div
              key={ws.id}
              data-workspace-pill={ws.id}
              onClick={() => onSelectWorkspace(ws.id)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                startRename(ws);
              }}
              onAuxClick={(e) => {
                if (e.button === 1 && canCloseOrReset) {
                  e.preventDefault();
                  onCloseWorkspace(ws.id);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setCtxMenu({ x: e.clientX, y: e.clientY, ws });
              }}
              title={`工作空间：${label}${shortcutHint ? ` (${shortcutHint})` : ''}\n挂载路径：\n${rootsTooltip}\n\n提示：单击 0ms 切换空间 · 双击重命名 · 右键管理目录`}
              style={{
                backgroundColor: isActive ? 'var(--dp-elevated)' : 'transparent',
                borderColor: isActive ? accent.border : 'var(--dp-border)',
                color: isActive ? 'var(--dp-text)' : 'var(--dp-text-secondary)',
                boxShadow: isActive ? '0 1px 2px rgba(0,0,0,0.06)' : undefined,
              }}
              className={`group flex items-center gap-1.5 px-2 py-1 rounded-lg border cursor-pointer transition shrink-0 max-w-[200px] ${
                isActive
                  ? 'font-semibold'
                  : 'hover:bg-black/5 dark:hover:bg-white/5 opacity-85 hover:opacity-100'
              }`}
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: accent.dot }}
              />

              {renamingId === ws.id ? (
                <input
                  ref={renameInputRef}
                  type="text"
                  value={renameDraft}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => commitRename(ws.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitRename(ws.id);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setRenamingId(null);
                    }
                  }}
                  placeholder="输入空间名称..."
                  className="w-24 bg-transparent outline-none text-xs font-semibold border-b border-blue-500"
                />
              ) : (
                <span className="truncate text-[11.5px] leading-tight">
                  {label}
                </span>
              )}

              {ws.rootPaths.length > 1 && (
                <span
                  className="px-1 py-0.2 rounded text-[10px] font-bold shrink-0"
                  style={{
                    backgroundColor: accent.badgeBg,
                    color: accent.dot,
                  }}
                  title={`此空间已并列挂载 ${ws.rootPaths.length} 个工作路径`}
                >
                  +{ws.rootPaths.length - 1}
                </span>
              )}

              {hasDirty && (
                <span
                  className="text-[10px] text-amber-500 leading-none shrink-0"
                  title="此空间内有尚未保存的修改"
                >
                  ●
                </span>
              )}

              {openTabCount > 0 && (
                <span
                  className="text-[10px] font-mono px-1 rounded shrink-0 opacity-75"
                  style={{
                    backgroundColor: isActive
                      ? 'var(--dp-sidebar)'
                      : 'var(--dp-surface)',
                    color: 'var(--dp-text-muted)',
                  }}
                  title={`已打开 ${openTabCount} 个标签页`}
                >
                  {openTabCount}
                </span>
              )}

              {canCloseOrReset && (
                <button
                  type="button"
                  title={
                    workspaces.length > 1
                      ? '关闭此工作空间（不会删除本地文件）'
                      : '清空并重置当前工作空间'
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseWorkspace(ws.id);
                  }}
                  className={`p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/15 transition shrink-0 ${
                    isActive
                      ? 'opacity-65 hover:opacity-100'
                      : 'opacity-0 group-hover:opacity-75 hover:!opacity-100'
                  }`}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          );
        })}

        {/* Compact New Workspace / Append Parallel Folder / Blank Workspace triggers */}
        <button
          type="button"
          onClick={onPickFolderNewWorkspace}
          title="在新工作空间中打开文件夹 (Ctrl+Shift+O)"
          aria-label="新空间打开"
          className="flex items-center gap-0.5 px-1.5 py-1 rounded-lg border border-dashed text-[11px] font-semibold transition hover:border-blue-500/60 hover:bg-blue-500/10 shrink-0"
          style={{
            borderColor: 'var(--dp-border-strong)',
            color: 'var(--dp-accent)',
          }}
        >
          <Plus className="w-3.5 h-3.5" />
          <span className="hidden 2xl:inline">新空间</span>
        </button>

        <button
          type="button"
          onClick={() => onAddParallelFolderToWorkspace()}
          title="向当前工作空间追加并列文件夹 (Ctrl+Alt+O)"
          aria-label="追加并列路径"
          className="p-1 rounded-lg border transition hover:border-emerald-500/50 hover:bg-emerald-500/10 shrink-0"
          style={{
            borderColor: 'var(--dp-border)',
            color: 'var(--dp-text-secondary)',
          }}
        >
          <FolderPlus className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
        </button>

        <button
          type="button"
          onClick={onCreateBlankWorkspace}
          title="新建纯净空白工作空间（用于临时实验脚本或草稿）"
          aria-label="新建空白工作空间"
          className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition shrink-0"
          style={{ color: 'var(--dp-text-muted)' }}
        >
          <Sparkles className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Right Cluster: Compact Quick Open, Console, Split, Zoom, Theme & Outline */}
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={onOpenQuickSearch}
          title={`快速跳转文件或输入 > 执行命令${quickOpenShortcut ? ` (${quickOpenShortcut})` : ''}`}
          aria-label="快速跳转文件或命令"
          className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg border text-xs transition hover:opacity-90 lg:w-36 xl:w-44"
          style={{
            backgroundColor: 'var(--dp-sidebar)',
            borderColor: 'var(--dp-border-strong)',
            color: 'var(--dp-text-muted)',
          }}
        >
          <span className="flex items-center gap-1.5 min-w-0 truncate">
            <Search className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden lg:inline truncate text-[11.5px]">
              跳转或命令...
            </span>
          </span>
          {quickOpenShortcut && (
            <kbd
              className="hidden xl:inline-block px-1 py-0.2 rounded text-[10px] font-mono border shrink-0"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              {quickOpenShortcut}
            </kbd>
          )}
        </button>

        <button
          type="button"
          onClick={onToggleConsole}
          title={consoleTooltip}
          aria-label="切换控制台"
          className="relative flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold border transition"
          style={{
            borderColor: consoleOpen ? 'var(--dp-accent)' : 'var(--dp-border)',
            backgroundColor: consoleOpen ? 'var(--dp-accent-soft)' : 'transparent',
            color: consoleOpen ? 'var(--dp-accent)' : 'var(--dp-text-secondary)',
          }}
        >
          {isCodeRunning ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-500" />
          ) : (
            <Terminal className="w-3.5 h-3.5" />
          )}
          <span className="hidden 2xl:inline max-w-[92px] truncate font-normal text-[11px]">
            {cwdShort || '控制台'}
          </span>
          {cwdShort && (
            <span
              aria-hidden="true"
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                isCwdAuto ? 'bg-emerald-500' : 'bg-amber-500'
              }`}
            />
          )}
        </button>

        <button
          type="button"
          onClick={onToggleSplit}
          title={splitMode ? '退出左右双栏对照' : '开启左右双栏同屏对照'}
          aria-label={splitMode ? '退出分屏' : '双栏对照'}
          className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold border transition"
          style={{
            borderColor: splitMode ? 'var(--dp-accent)' : 'var(--dp-border)',
            backgroundColor: splitMode ? 'var(--dp-accent-soft)' : 'transparent',
            color: splitMode ? 'var(--dp-accent)' : 'var(--dp-text-secondary)',
          }}
        >
          <Columns2 className="w-3.5 h-3.5" />
          <span className="hidden 2xl:inline">{splitMode ? '退出分屏' : '双栏'}</span>
        </button>

        {/* Compact Font size / Zoom stepper */}
        <div
          className="hidden xl:flex items-center rounded-lg border px-0.5 py-0.5 text-xs"
          style={{ borderColor: 'var(--dp-border)' }}
          title="按住 Ctrl + 鼠标滚轮自由放大缩小"
        >
          <button
            type="button"
            onClick={() => onChangeFontSize(-1)}
            title="缩小显示 (Ctrl + -)"
            className="p-0.5 rounded hover:opacity-75"
          >
            <Minus className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={onResetFontSize}
            title="点击重置为 100% 默认大小 (16px / Ctrl+0)"
            className="px-1 font-mono text-[10.5px] min-w-[36px] text-center hover:opacity-80 cursor-pointer"
          >
            {zoomPctOverride ?? Math.round((fontSize / 16) * 100)}%
          </button>
          <button
            type="button"
            onClick={() => onChangeFontSize(1)}
            title="放大显示 (Ctrl + +)"
            className="p-0.5 rounded hover:opacity-75"
          >
            <Plus className="w-3 h-3" />
          </button>
        </div>

        {/* Contextual Markdown Page Width Selector */}
        {activeDocKind === 'markdown' && (
          <button
            type="button"
            onClick={onCycleWidth}
            title="切换 Markdown 阅读版心宽度"
            className="hidden 2xl:inline-block px-2 py-1 rounded-lg text-[11px] border transition hover:opacity-80"
            style={{
              borderColor: 'var(--dp-border)',
              color: 'var(--dp-text-secondary)',
            }}
          >
            {widthLabelOverride || widthLabels[contentWidth]}
          </button>
        )}

        {/* 3-Mode Eye-Care Theme Switcher */}
        <div
          className="flex items-center rounded-lg border p-0.5"
          style={{ borderColor: 'var(--dp-border)' }}
        >
          <button
            type="button"
            onClick={() => onChangeTheme('light')}
            title="晴空纸白主题"
            className="p-1 rounded-md transition"
            style={{
              backgroundColor: theme === 'light' ? 'var(--dp-accent-soft)' : 'transparent',
              color: theme === 'light' ? 'var(--dp-accent)' : 'var(--dp-text-muted)',
            }}
          >
            <Sun className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onChangeTheme('sepia')}
            title="暖阳羊皮纸护眼主题"
            className="p-1 rounded-md transition"
            style={{
              backgroundColor: theme === 'sepia' ? 'var(--dp-accent-soft)' : 'transparent',
              color: theme === 'sepia' ? 'var(--dp-accent)' : 'var(--dp-text-muted)',
            }}
          >
            <Sunset className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onChangeTheme('dark')}
            title="深空极夜暗色主题"
            className="p-1 rounded-md transition"
            style={{
              backgroundColor: theme === 'dark' ? 'var(--dp-accent-soft)' : 'transparent',
              color: theme === 'dark' ? 'var(--dp-accent)' : 'var(--dp-text-muted)',
            }}
          >
            <Moon className="w-3.5 h-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={onToggleToc}
          title={
            supportsOutline
              ? '显示/隐藏右侧章节与代码符号大纲'
              : '切换到 Markdown 或代码/JSON 文件可查看章节与函数结构大纲'
          }
          aria-label="切换大纲"
          className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold border transition ${
            supportsOutline ? '' : 'opacity-50'
          }`}
          style={{
            borderColor:
              tocOpen && supportsOutline ? 'var(--dp-accent)' : 'var(--dp-border)',
            backgroundColor:
              tocOpen && supportsOutline ? 'var(--dp-accent-soft)' : 'transparent',
            color:
              tocOpen && supportsOutline ? 'var(--dp-accent)' : 'var(--dp-text-secondary)',
          }}
        >
          <ListTree className="w-3.5 h-3.5" />
          <span className="hidden 2xl:inline">大纲</span>
        </button>

        {onToggleAgentPanel && (
          <button
            type="button"
            data-toggle-agent-panel="true"
            onClick={onToggleAgentPanel}
            title={
              agentPanelOpen
                ? `收起右侧 AI Agent 对话面板 (${agentShortcut || 'Ctrl+I'})`
                : `打开右侧 AI Agent 对话面板：直连本地 Antigravity / Codex / Claude 双向同步 (${agentShortcut || 'Ctrl+I'})`
            }
            aria-label="切换 AI Agent 面板"
            className="relative flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold border transition shadow-sm"
            style={{
              borderColor: agentPanelOpen ? 'var(--dp-accent)' : 'var(--dp-border-strong)',
              backgroundColor: agentPanelOpen ? 'var(--dp-accent)' : 'var(--dp-accent-soft)',
              color: agentPanelOpen ? '#ffffff' : 'var(--dp-accent)',
            }}
          >
            {isAgentStreaming ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : (
              <Bot className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="hidden md:inline">AI Agent</span>
            {isAgentStreaming && (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0"
              />
            )}
          </button>
        )}
      </div>

      {/* Workspace Pill Right-Click Context Menu */}
      {ctxMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            left: `${Math.min(ctxMenu.x, window.innerWidth - 220)}px`,
            top: `${Math.min(ctxMenu.y, window.innerHeight - 180)}px`,
            backgroundColor: 'var(--dp-elevated)',
            borderColor: 'var(--dp-border-strong)',
            color: 'var(--dp-text)',
          }}
          className="fixed z-50 w-52 py-1 rounded-xl border shadow-xl text-xs"
        >
          <button
            type="button"
            onClick={() => startRename(ctxMenu.ws)}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
          >
            <Edit3 className="w-3.5 h-3.5 opacity-75" />
            <span>重命名此工作空间...</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const targetId = ctxMenu.ws.id;
              setCtxMenu(null);
              onAddParallelFolderToWorkspace(targetId);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
          >
            <FolderPlus className="w-3.5 h-3.5 text-emerald-500" />
            <span>追加并列文件夹...</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const targetId = ctxMenu.ws.id;
              setCtxMenu(null);
              onRefreshWorkspace(targetId);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
          >
            <RefreshCw className="w-3.5 h-3.5 opacity-75" />
            <span>刷新此空间目录树</span>
          </button>
          {(workspaces.length > 1 ||
            ctxMenu.ws.rootPaths.length > 0 ||
            ctxMenu.ws.leftTabs.length + ctxMenu.ws.rightTabs.length > 0) && (
            <>
              <div
                className="my-1 border-t"
                style={{ borderColor: 'var(--dp-border)' }}
              />
              <button
                type="button"
                onClick={() => {
                  const targetId = ctxMenu.ws.id;
                  setCtxMenu(null);
                  onCloseWorkspace(targetId);
                }}
                className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10"
              >
                <X className="w-3.5 h-3.5" />
                <span>
                  {workspaces.length > 1 ? '关闭此工作空间' : '清空重置当前空间'}
                </span>
              </button>
            </>
          )}
        </div>
      )}
    </header>
  );
};
