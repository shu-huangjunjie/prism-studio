import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  DownloadCloud,
  FileText,
  FolderOpen,
  History,
  Info,
  Keyboard,
  Languages,
  Loader2,
  MenuSquare,
  Minimize2,
  Moon,
  Power,
  RefreshCw,
  Rocket,
  RotateCcw,
  Search,
  Settings,
  Sliders,
  Sun,
  Sunset,
  Trash2,
  X,
} from 'lucide-react';
import { api as vaultApi } from '@vault/api/client';
import type { ArchivedFolderStatus } from '@vault/types';
import {
  clearOfficePreviewCache,
  getOfficeCacheStats,
  getOfficeEnginesInfo,
  isTauriRuntime,
  revealInExplorer,
} from '@prism/api/client';
import type {
  ContentWidth,
  OfficeCacheStats,
  OfficeEnginesInfo,
  ThemeMode,
} from '@prism/types';
import { formatFileSize } from '@prism/utils/pathUtils';
import { useI18n } from '@vault/i18n';
import type { AppRuntimeInfo } from '../utils/appUpdater';
import {
  BUILTIN_FIXED_SHORTCUTS,
  captureShortcutFromEvent,
  computeKeybindingOverrides,
  findShortcutConflicts,
  formatShortcutParts,
  getDefaultKeybindings,
  normalizeShortcutString,
  setShortcutCaptureActive,
  SHORTCUT_ACTIONS,
  SHORTCUT_CATEGORY_LABELS,
  type ResolvedKeybindings,
  type ShortcutActionDef,
  type ShortcutActionId,
  type ShortcutCategory,
} from '../utils/keybindings';

export type SettingsTabId = 'shortcuts' | 'general' | 'office' | 'about';

export interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTabId;
  onClose: () => void;
  // Shortcuts
  keybindings: ResolvedKeybindings;
  onChangeKeybindings: (next: ResolvedKeybindings) => void;
  // Appearance & General
  theme: ThemeMode;
  onChangeTheme: (next: ThemeMode) => void;
  uiZoom: number;
  onChangeUiZoom: (next: number) => void;
  fontSize: number;
  onChangeFontSize: (next: number) => void;
  contentWidth: ContentWidth;
  onChangeContentWidth: (next: ContentWidth) => void;
  // Auto-start & system integration
  autoStartEnabled: boolean;
  autoStartBusy: boolean;
  onToggleAutoStart: () => void;
  onOpenQuickLaunch?: () => void;
  restoreTabsOnStartup?: boolean;
  onToggleRestoreTabs?: () => void;
  closeToTray?: boolean;
  onToggleCloseToTray?: () => void;
  globalHotkeyEnabled?: boolean;
  globalHotkey?: string;
  globalHotkeyError?: string | null;
  onUpdateGlobalHotkey?: (enabled: boolean, shortcut: string) => void;
  contextMenuEnabled?: boolean;
  contextMenuBusy?: boolean;
  onToggleContextMenu?: () => void;
  // Runtime & Updates
  currentVersion: string;
  runtimeInfo: AppRuntimeInfo;
  hasUpdate: boolean;
  updateVersion: string | null;
  onOpenUpdater: () => void;
}

const DEFAULT_BINDINGS = getDefaultKeybindings();

const KeycapStrip: React.FC<{ binding: string }> = ({ binding }) => {
  const parts = formatShortcutParts(binding);
  if (parts.length === 0) {
    return (
      <span
        className="px-2 py-0.5 rounded-md text-[11px] italic border"
        style={{
          color: 'var(--dp-text-muted)',
          borderColor: 'var(--dp-border)',
          backgroundColor: 'var(--dp-surface)',
        }}
      >
        未绑定
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1">
      {parts.map((part, idx) => (
        <React.Fragment key={`${part}-${idx}`}>
          {idx > 0 && (
            <span className="text-[10px] opacity-45 font-mono">+</span>
          )}
          <kbd
            className="px-1.5 py-0.5 rounded-md text-[11px] font-mono font-semibold border shadow-[0_1px_0_rgba(15,23,42,0.08)]"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text)',
            }}
          >
            {part}
          </kbd>
        </React.Fragment>
      ))}
    </span>
  );
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab = 'shortcuts',
  onClose,
  keybindings,
  onChangeKeybindings,
  theme,
  onChangeTheme,
  uiZoom,
  onChangeUiZoom,
  fontSize,
  onChangeFontSize,
  contentWidth,
  onChangeContentWidth,
  autoStartEnabled,
  autoStartBusy,
  onToggleAutoStart,
  onOpenQuickLaunch,
  restoreTabsOnStartup = true,
  onToggleRestoreTabs,
  closeToTray = true,
  onToggleCloseToTray,
  globalHotkeyEnabled = true,
  globalHotkey = 'Ctrl+Alt+Space',
  globalHotkeyError = null,
  onUpdateGlobalHotkey,
  contextMenuEnabled = false,
  contextMenuBusy = false,
  onToggleContextMenu,
  currentVersion,
  runtimeInfo,
  hasUpdate,
  updateVersion,
  onOpenUpdater,
}) => {
  const { locale, toggleLocale } = useI18n();
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<ShortcutCategory | 'all'>('all');

  // Shortcut live recording state
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [recordingGlobalHotkey, setRecordingGlobalHotkey] = useState<boolean>(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{
    actionId: ShortcutActionId;
    candidate: string;
    conflicts: ShortcutActionDef[];
  } | null>(null);

  // Office engines & cache stats
  const [enginesInfo, setEnginesInfo] = useState<OfficeEnginesInfo | null>(null);
  const [cacheStats, setCacheStats] = useState<OfficeCacheStats | null>(null);
  const [loadingOfficeMeta, setLoadingOfficeMeta] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);

  // Dedicated archived conversations folder status
  const [archivedFolder, setArchivedFolder] = useState<ArchivedFolderStatus | null>(null);
  const [archivedFolderBusy, setArchivedFolderBusy] = useState(false);

  const refreshArchivedFolder = useCallback(async () => {
    try {
      const status = await vaultApi.getArchivedFolderStatus();
      setArchivedFolder(status);
    } catch {
      // Ignore in mocked/headless tests
    }
  }, []);

  useEffect(() => {
    if (open && activeTab === 'general') {
      void refreshArchivedFolder();
    }
  }, [open, activeTab, refreshArchivedFolder]);

  const handleOpenArchivedFolder = async () => {
    setArchivedFolderBusy(true);
    try {
      const next = await vaultApi.openArchivedConversationsFolder();
      setArchivedFolder(next);
    } finally {
      setArchivedFolderBusy(false);
    }
  };

  const handlePickArchivedFolder = async () => {
    setArchivedFolderBusy(true);
    try {
      const picked = await vaultApi.pickFolderPath(archivedFolder?.folder_path);
      if (picked) {
        const next = await vaultApi.setArchivedConversationsDir(picked);
        setArchivedFolder(next);
      }
    } finally {
      setArchivedFolderBusy(false);
    }
  };

  const handleResetArchivedFolder = async () => {
    setArchivedFolderBusy(true);
    try {
      const next = await vaultApi.setArchivedConversationsDir(null);
      setArchivedFolder(next);
    } finally {
      setArchivedFolderBusy(false);
    }
  };

  const handleSyncArchivedFolder = async () => {
    setArchivedFolderBusy(true);
    try {
      const next = await vaultApi.syncArchivedConversationsFolder();
      setArchivedFolder(next);
    } finally {
      setArchivedFolderBusy(false);
    }
  };

  // Sync initial tab on open
  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setRecordingId(null);
      setRecordingGlobalHotkey(false);
      setCaptureError(null);
      setPendingConflict(null);
    }
  }, [open, initialTab]);

  // Pause global shortcuts while capturing a new combo
  useEffect(() => {
    setShortcutCaptureActive(open && (recordingId !== null || recordingGlobalHotkey));
    return () => {
      setShortcutCaptureActive(false);
    };
  }, [open, recordingId, recordingGlobalHotkey]);

  // Load Office engine & cache info when Office tab is viewed
  const refreshOfficeMeta = useCallback(async () => {
    setLoadingOfficeMeta(true);
    try {
      const [engines, stats] = await Promise.all([
        getOfficeEnginesInfo(),
        getOfficeCacheStats(),
      ]);
      setEnginesInfo(engines);
      setCacheStats(stats);
    } catch {
      // Ignore probe failures in browser preview
    } finally {
      setLoadingOfficeMeta(false);
    }
  }, []);

  useEffect(() => {
    if (open && activeTab === 'office') {
      void refreshOfficeMeta();
    }
  }, [open, activeTab, refreshOfficeMeta]);

  const modifiedCount = useMemo(
    () => Object.keys(computeKeybindingOverrides(keybindings)).length,
    [keybindings]
  );

  const commitBinding = useCallback(
    (actionId: ShortcutActionId, nextShortcut: string, clearConflicts = false) => {
      const next: ResolvedKeybindings = { ...keybindings };
      if (clearConflicts && nextShortcut) {
        const conflicts = findShortcutConflicts(next, actionId, nextShortcut);
        for (const c of conflicts) {
          next[c.id] = '';
        }
      }
      next[actionId] = nextShortcut;
      onChangeKeybindings(next);
      setRecordingId(null);
      setCaptureError(null);
      setPendingConflict(null);
    },
    [keybindings, onChangeKeybindings]
  );

  // Live keydown capture when recording a shortcut or pressing Esc to close modal
  useEffect(() => {
    if (!open) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (recordingGlobalHotkey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
          setRecordingGlobalHotkey(false);
          setCaptureError(null);
          return;
        }
        const { shortcut, error } = captureShortcutFromEvent(e);
        if (error) {
          setCaptureError(error);
          return;
        }
        if (shortcut) {
          setRecordingGlobalHotkey(false);
          setCaptureError(null);
          onUpdateGlobalHotkey?.(true, shortcut);
        }
        return;
      }

      if (recordingId) {
        e.preventDefault();
        e.stopPropagation();

        if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
          setRecordingId(null);
          setCaptureError(null);
          setPendingConflict(null);
          return;
        }
        if (
          (e.key === 'Backspace' || e.key === 'Delete') &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.shiftKey &&
          !e.metaKey
        ) {
          commitBinding(recordingId, '');
          return;
        }

        const { shortcut, error } = captureShortcutFromEvent(e);
        if (error) {
          setCaptureError(error);
          return;
        }
        if (!shortcut) {
          return;
        }

        const conflicts = findShortcutConflicts(keybindings, recordingId, shortcut);
        if (conflicts.length > 0) {
          setCaptureError(null);
          setPendingConflict({ actionId: recordingId, candidate: shortcut, conflicts });
          setRecordingId(null);
          return;
        }

        commitBinding(recordingId, shortcut);
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, recordingId, recordingGlobalHotkey, keybindings, commitBinding, onClose, onUpdateGlobalHotkey]);

  const filteredActions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return SHORTCUT_ACTIONS.filter((a) => {
      if (categoryFilter !== 'all' && a.category !== categoryFilter) {
        return false;
      }
      if (!q) return true;
      const cur = keybindings[a.id] || '';
      return (
        a.label.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        cur.toLowerCase().includes(q) ||
        a.defaultShortcut.toLowerCase().includes(q) ||
        SHORTCUT_CATEGORY_LABELS[a.category].toLowerCase().includes(q)
      );
    });
  }, [categoryFilter, keybindings, searchQuery]);

  const groupedActions = useMemo(() => {
    const groups: Array<{ category: ShortcutCategory; items: ShortcutActionDef[] }> = [];
    const order: ShortcutCategory[] = ['global', 'workbench', 'files', 'reading'];
    for (const cat of order) {
      const items = filteredActions.filter((a) => a.category === cat);
      if (items.length > 0) {
        groups.push({ category: cat, items });
      }
    }
    return groups;
  }, [filteredActions]);

  const handleResetAllShortcuts = () => {
    onChangeKeybindings(getDefaultKeybindings());
    setRecordingId(null);
    setCaptureError(null);
    setPendingConflict(null);
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const next = await clearOfficePreviewCache();
      setCacheStats(next);
    } finally {
      setClearingCache(false);
    }
  };

  if (!open) return null;

  const navItems: Array<{
    id: SettingsTabId;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: string | number;
  }> = [
    {
      id: 'shortcuts',
      label: '快捷键',
      icon: Keyboard,
      badge: modifiedCount > 0 ? modifiedCount : undefined,
    },
    { id: 'general', label: '通用与外观', icon: Sliders },
    { id: 'office', label: '办公与缓存', icon: FileText },
    {
      id: 'about',
      label: '关于与更新',
      icon: Info,
      badge: hasUpdate ? '新' : undefined,
    },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="棱镜工坊设置中心"
      data-settings-modal="true"
      className="fixed inset-0 z-[130] flex items-center justify-center bg-black/45 backdrop-blur-[2px] p-4 select-none"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !recordingId && !recordingGlobalHotkey) {
          onClose();
        }
      }}
    >
      <div
        className="w-full max-w-4xl h-[min(82vh,680px)] rounded-2xl border shadow-2xl flex flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--dp-surface)',
          borderColor: 'var(--dp-border-strong)',
          color: 'var(--dp-text)',
        }}
      >
        {/* Top Modal Header */}
        <div
          className="h-12 px-4 border-b flex items-center justify-between shrink-0"
          style={{
            backgroundColor: 'var(--dp-sidebar)',
            borderColor: 'var(--dp-border)',
          }}
        >
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-lg bg-blue-600/15 text-blue-600 dark:text-sky-400 flex items-center justify-center">
              <Settings className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold leading-tight">设置中心</h2>
              <p
                className="text-[11px] leading-tight"
                style={{ color: 'var(--dp-text-muted)' }}
              >
                自定义全局与工作台快捷键、外观缩放、开机自启动与办公文档缓存
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition"
            style={{ color: 'var(--dp-text-secondary)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body: Left Nav + Right Tab Content */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left Settings Sidebar */}
          <aside
            className="w-44 shrink-0 border-r p-2.5 flex flex-col gap-1"
            style={{
              backgroundColor: 'var(--dp-sidebar)',
              borderColor: 'var(--dp-border)',
            }}
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.id);
                    setRecordingId(null);
                    setCaptureError(null);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-medium transition ${
                    active
                      ? 'bg-blue-600 text-white shadow-xs font-semibold'
                      : 'hover:bg-black/5 dark:hover:bg-white/10'
                  }`}
                  style={active ? undefined : { color: 'var(--dp-text-secondary)' }}
                >
                  <span className="flex items-center gap-2">
                    <Icon className="w-3.5 h-3.5" />
                    <span>{item.label}</span>
                  </span>
                  {item.badge !== undefined && (
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none ${
                        active
                          ? 'bg-white/20 text-white'
                          : 'bg-blue-500/15 text-blue-600 dark:text-sky-300'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}

            <div className="flex-1" />

            <div
              className="px-2.5 py-2 rounded-xl border text-[10.5px] space-y-0.5"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
                color: 'var(--dp-text-muted)',
              }}
            >
              <div className="font-semibold" style={{ color: 'var(--dp-text-secondary)' }}>
                PrismStudio v{currentVersion}
              </div>
              <div>
                {runtimeInfo.arch.toUpperCase()} · {runtimeInfo.isPortable ? '便携版' : '安装版'}
              </div>
            </div>
          </aside>

          {/* Right Content Pane */}
          <main className="flex-1 min-w-0 overflow-y-auto p-5">
            {activeTab === 'shortcuts' && (
              <div className="space-y-4">
                {/* Search + Filter + Reset All */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    className="flex-1 min-w-[220px] flex items-center gap-2 px-3 py-1.5 rounded-xl border"
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border-strong)',
                    }}
                  >
                    <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索功能名称或快捷键，如 Ctrl+P / 双栏 / 控制台..."
                      className="flex-1 bg-transparent outline-none text-xs"
                      style={{ color: 'var(--dp-text)' }}
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery('')}
                        className="opacity-60 hover:opacity-100"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={modifiedCount === 0}
                    onClick={handleResetAllShortcuts}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:opacity-85 transition disabled:opacity-40"
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border-strong)',
                      color: 'var(--dp-text)',
                    }}
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>全部恢复默认{modifiedCount > 0 ? ` (${modifiedCount})` : ''}</span>
                  </button>
                </div>

                {/* Category Filter Chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ['all', '全部'],
                      ['global', SHORTCUT_CATEGORY_LABELS.global],
                      ['workbench', SHORTCUT_CATEGORY_LABELS.workbench],
                      ['files', SHORTCUT_CATEGORY_LABELS.files],
                      ['reading', SHORTCUT_CATEGORY_LABELS.reading],
                    ] as const
                  ).map(([cat, label]) => {
                    const active = categoryFilter === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setCategoryFilter(cat)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition ${
                          active
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'hover:bg-black/5 dark:hover:bg-white/10'
                        }`}
                        style={
                          active
                            ? undefined
                            : {
                                backgroundColor: 'var(--dp-sidebar)',
                                borderColor: 'var(--dp-border)',
                                color: 'var(--dp-text-secondary)',
                              }
                        }
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {/* Live Capture Error or Conflict Confirmation Banner */}
                {captureError && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{captureError}</span>
                  </div>
                )}

                {pendingConflict && (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-500/12 px-4 py-3 text-xs space-y-2">
                    <div className="flex items-center gap-2 font-semibold text-amber-800 dark:text-amber-200">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>
                        快捷键 <KeycapStrip binding={pendingConflict.candidate} /> 与「
                        {pendingConflict.conflicts.map((c) => c.label).join('、')}」冲突
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          commitBinding(
                            pendingConflict.actionId,
                            pendingConflict.candidate,
                            true
                          )
                        }
                        className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold transition"
                      >
                        替换并清空冲突项
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingConflict(null)}
                        className="px-3 py-1 rounded-lg border hover:opacity-85 transition"
                        style={{
                          backgroundColor: 'var(--dp-surface)',
                          borderColor: 'var(--dp-border-strong)',
                        }}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {/* Grouped Editable Shortcut List */}
                {groupedActions.length === 0 ? (
                  <div
                    className="py-10 text-center text-xs"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    未找到匹配的快捷键设置
                  </div>
                ) : (
                  <div className="space-y-4">
                    {groupedActions.map((group) => (
                      <section key={group.category} className="space-y-1.5">
                        <h3
                          className="text-[11px] font-bold uppercase tracking-wider px-1"
                          style={{ color: 'var(--dp-text-muted)' }}
                        >
                          {SHORTCUT_CATEGORY_LABELS[group.category]}
                        </h3>
                        <div
                          className="rounded-xl border divide-y overflow-hidden"
                          style={{
                            backgroundColor: 'var(--dp-sidebar)',
                            borderColor: 'var(--dp-border)',
                          }}
                        >
                          {group.items.map((item) => {
                            const cur = keybindings[item.id] ?? '';
                            const isModified =
                              (cur === '' ? '' : normalizeShortcutString(cur)) !==
                              DEFAULT_BINDINGS[item.id];
                            const isRecording = recordingId === item.id;

                            return (
                              <div
                                key={item.id}
                                data-shortcut-row={item.id}
                                className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
                                style={{ borderColor: 'var(--dp-border)' }}
                              >
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs font-semibold">
                                      {item.label}
                                    </span>
                                    {isModified && (
                                      <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-blue-500/15 text-blue-600 dark:text-sky-300">
                                        已自定义
                                      </span>
                                    )}
                                  </div>
                                  <p
                                    className="text-[11px] leading-snug"
                                    style={{ color: 'var(--dp-text-muted)' }}
                                  >
                                    {item.description}
                                  </p>
                                </div>

                                <div className="flex items-center gap-1.5 shrink-0">
                                  {isRecording ? (
                                    <div className="flex items-center gap-2 px-3 py-1 rounded-lg bg-blue-600 text-white text-[11px] font-semibold shadow-sm animate-pulse">
                                      <span>按下组合键…（Esc 取消 / Backspace 清空）</span>
                                    </div>
                                  ) : (
                                    <>
                                      <KeycapStrip binding={cur} />
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setPendingConflict(null);
                                          setCaptureError(null);
                                          setRecordingId(item.id);
                                        }}
                                        className="px-2 py-1 rounded-lg border text-[11px] font-medium hover:bg-blue-600 hover:text-white hover:border-blue-600 transition"
                                        style={{
                                          backgroundColor: 'var(--dp-surface)',
                                          borderColor: 'var(--dp-border-strong)',
                                        }}
                                      >
                                        修改
                                      </button>
                                      {cur !== '' && (
                                        <button
                                          type="button"
                                          title="清空此快捷键"
                                          aria-label={`清空 ${item.label} 快捷键`}
                                          onClick={() => commitBinding(item.id, '')}
                                          className="p-1 rounded-lg border hover:text-rose-500 transition"
                                          style={{
                                            backgroundColor: 'var(--dp-surface)',
                                            borderColor: 'var(--dp-border)',
                                            color: 'var(--dp-text-muted)',
                                          }}
                                        >
                                          <X className="w-3 h-3" />
                                        </button>
                                      )}
                                      {isModified && (
                                        <button
                                          type="button"
                                          title={`恢复默认 (${DEFAULT_BINDINGS[item.id]})`}
                                          aria-label={`恢复 ${item.label} 默认快捷键`}
                                          onClick={() =>
                                            commitBinding(item.id, DEFAULT_BINDINGS[item.id])
                                          }
                                          className="p-1 rounded-lg border hover:text-blue-600 transition"
                                          style={{
                                            backgroundColor: 'var(--dp-surface)',
                                            borderColor: 'var(--dp-border)',
                                            color: 'var(--dp-text-muted)',
                                          }}
                                        >
                                          <RotateCcw className="w-3 h-3" />
                                        </button>
                                      )}
                                    </>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>
                    ))}
                  </div>
                )}

                {/* Built-in Fixed Shortcuts Reference */}
                <section
                  className="rounded-xl border p-3.5 space-y-2"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <h4
                    className="text-[11px] font-bold"
                    style={{ color: 'var(--dp-text-secondary)' }}
                  >
                    内置固定快捷键速查
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                    {BUILTIN_FIXED_SHORTCUTS.map((entry) => (
                      <div
                        key={entry.keys}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border"
                        style={{
                          backgroundColor: 'var(--dp-surface)',
                          borderColor: 'var(--dp-border)',
                        }}
                      >
                        <span style={{ color: 'var(--dp-text-secondary)' }}>
                          {entry.label}
                        </span>
                        <code className="font-mono text-[10.5px] font-semibold shrink-0">
                          {entry.keys}
                        </code>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            )}

            {activeTab === 'general' && (
              <div className="space-y-4">
                {/* Quick Launch Tools Entry (consolidated from bottom rail) */}
                {onOpenQuickLaunch && (
                  <section
                    className="rounded-xl border p-4 flex flex-wrap items-center justify-between gap-3"
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border)',
                    }}
                  >
                    <div className="space-y-0.5">
                      <div className="text-xs font-bold flex items-center gap-1.5">
                        <Rocket className="w-3.5 h-3.5 text-blue-500" />
                        <span>快捷启动工作台（快启）</span>
                      </div>
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        快速识别并拉起本机 AI 客户端、IDE 与终端（随时可按 Ctrl+L 唤起）
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenQuickLaunch();
                      }}
                      className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition"
                    >
                      <Rocket className="w-3.5 h-3.5" />
                      <span>打开快捷启动</span>
                    </button>
                  </section>
                )}

                {/* Theme Selector */}
                <section
                  className="rounded-xl border p-4 space-y-3"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <div className="text-xs font-bold">外观主题</div>
                  <div className="grid grid-cols-3 gap-2.5">
                    {(
                      [
                        ['light', '晴空纸白', '高对比清爽亮色', Sun],
                        ['sepia', '暖阳羊皮纸', '长时间阅读护眼', Sunset],
                        ['dark', '深空极夜', '夜间低眩光暗色', Moon],
                      ] as const
                    ).map(([mode, title, desc, Icon]) => {
                      const active = theme === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => onChangeTheme(mode)}
                          className={`p-3 rounded-xl border text-left space-y-1 transition ${
                            active
                              ? 'border-blue-600 ring-2 ring-blue-500/25 bg-blue-500/10'
                              : 'hover:opacity-85'
                          }`}
                          style={
                            active
                              ? undefined
                              : {
                                  backgroundColor: 'var(--dp-surface)',
                                  borderColor: 'var(--dp-border)',
                                }
                          }
                        >
                          <div className="flex items-center gap-1.5 text-xs font-semibold">
                            <Icon className="w-3.5 h-3.5 text-blue-500" />
                            <span>{title}</span>
                          </div>
                          <div
                            className="text-[10.5px]"
                            style={{ color: 'var(--dp-text-muted)' }}
                          >
                            {desc}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* UI Zoom + Document Font Size + Content Width */}
                <section
                  className="rounded-xl border p-4 space-y-4"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <div className="text-xs font-bold">缩放与阅读排版</div>

                  <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <div className="font-semibold">全局界面缩放</div>
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        缩放外围导航、侧栏与面板比例（70% ～ 180%）
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="range"
                        min={70}
                        max={180}
                        step={5}
                        value={Math.round(uiZoom * 100)}
                        onChange={(e) => onChangeUiZoom(Number(e.target.value) / 100)}
                        className="w-32 accent-blue-600"
                      />
                      <span className="font-mono w-11 text-right font-semibold">
                        {Math.round(uiZoom * 100)}%
                      </span>
                      <button
                        type="button"
                        onClick={() => onChangeUiZoom(1)}
                        className="px-2 py-1 rounded-lg border text-[11px] hover:opacity-85"
                        style={{
                          backgroundColor: 'var(--dp-surface)',
                          borderColor: 'var(--dp-border-strong)',
                        }}
                      >
                        重置
                      </button>
                    </div>
                  </div>

                  <div
                    className="pt-3 border-t flex flex-wrap items-center justify-between gap-3 text-xs"
                    style={{ borderColor: 'var(--dp-border)' }}
                  >
                    <div>
                      <div className="font-semibold">文档与代码默认字号</div>
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        控制 Markdown 与代码编辑区字号（12px ～ 26px）
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="range"
                        min={12}
                        max={26}
                        step={1}
                        value={fontSize}
                        onChange={(e) => onChangeFontSize(Number(e.target.value))}
                        className="w-32 accent-blue-600"
                      />
                      <span className="font-mono w-11 text-right font-semibold">
                        {fontSize}px
                      </span>
                    </div>
                  </div>

                  <div
                    className="pt-3 border-t flex flex-wrap items-center justify-between gap-3 text-xs"
                    style={{ borderColor: 'var(--dp-border)' }}
                  >
                    <div>
                      <div className="font-semibold">Markdown 阅读版心宽度</div>
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        控制正文最大行宽，平衡长文阅读舒适度与大表格展示
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {(
                        [
                          ['narrow', '紧凑窄版'],
                          ['comfortable', '舒适标准'],
                          ['wide', '宽屏全景'],
                        ] as const
                      ).map(([w, label]) => (
                        <button
                          key={w}
                          type="button"
                          onClick={() => onChangeContentWidth(w)}
                          className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium transition ${
                            contentWidth === w
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'hover:opacity-85'
                          }`}
                          style={
                            contentWidth === w
                              ? undefined
                              : {
                                  backgroundColor: 'var(--dp-surface)',
                                  borderColor: 'var(--dp-border-strong)',
                                }
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>

                {/* System: Auto-start & Language */}
                <section
                  className="rounded-xl border p-4 space-y-3.5"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <div className="text-xs font-bold">系统集成与语言</div>

                  <div className="flex items-center justify-between gap-3 text-xs">
                    <div className="space-y-0.5">
                      <div className="font-semibold flex items-center gap-1.5">
                        <Power className="w-3.5 h-3.5 text-emerald-500" />
                        <span>Windows 开机自动启动</span>
                      </div>
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        写入当前用户登录自启项（免管理员权限，安装版与便携版均支持）
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={autoStartBusy}
                      aria-pressed={autoStartEnabled}
                      onClick={onToggleAutoStart}
                      className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition disabled:opacity-50 ${
                        autoStartEnabled
                          ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                          : 'hover:opacity-85'
                      }`}
                      style={
                        autoStartEnabled
                          ? undefined
                          : {
                              backgroundColor: 'var(--dp-surface)',
                              borderColor: 'var(--dp-border-strong)',
                            }
                      }
                    >
                      {autoStartEnabled ? '已开启（点击关闭）' : '未开启（点击开启）'}
                    </button>
                  </div>

                  {/* Session Tab Restore */}
                  {onToggleRestoreTabs && (
                    <div
                      className="pt-3 border-t flex items-center justify-between gap-3 text-xs"
                      style={{ borderColor: 'var(--dp-border)' }}
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold flex items-center gap-1.5">
                          <History className="w-3.5 h-3.5 text-blue-500" />
                          <span>重启自动恢复上次打开的标签页与双栏布局</span>
                        </div>
                        <div
                          className="text-[11px]"
                          style={{ color: 'var(--dp-text-muted)' }}
                        >
                          配合开机自启，每天开机直接回到昨晚正在看的 PPT / PDF / 代码现场
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-pressed={restoreTabsOnStartup}
                        onClick={onToggleRestoreTabs}
                        className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition ${
                          restoreTabsOnStartup
                            ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                            : 'hover:opacity-85'
                        }`}
                        style={
                          restoreTabsOnStartup
                            ? undefined
                            : {
                                backgroundColor: 'var(--dp-surface)',
                                borderColor: 'var(--dp-border-strong)',
                              }
                        }
                      >
                        {restoreTabsOnStartup ? '已开启' : '已关闭'}
                      </button>
                    </div>
                  )}

                  {/* Close to System Tray */}
                  {onToggleCloseToTray && (
                    <div
                      className="pt-3 border-t flex items-center justify-between gap-3 text-xs"
                      style={{ borderColor: 'var(--dp-border)' }}
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold flex items-center gap-1.5">
                          <Minimize2 className="w-3.5 h-3.5 text-indigo-500" />
                          <span>关闭窗口时最小化到系统托盘驻留</span>
                        </div>
                        <div
                          className="text-[11px]"
                          style={{ color: 'var(--dp-text-muted)' }}
                        >
                          点右上角 × 隐藏到右下角托盘图标不退出（右键托盘图标可彻底退出）
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-pressed={closeToTray}
                        onClick={onToggleCloseToTray}
                        className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition ${
                          closeToTray
                            ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                            : 'hover:opacity-85'
                        }`}
                        style={
                          closeToTray
                            ? undefined
                            : {
                                backgroundColor: 'var(--dp-surface)',
                                borderColor: 'var(--dp-border-strong)',
                              }
                        }
                      >
                        {closeToTray ? '托盘驻留' : '直接退出'}
                      </button>
                    </div>
                  )}

                  {/* Windows Global Summon Hotkey */}
                  {onUpdateGlobalHotkey && (
                    <div
                      className="pt-3 border-t space-y-2 text-xs"
                      style={{ borderColor: 'var(--dp-border)' }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-0.5">
                          <div className="font-semibold flex items-center gap-1.5">
                            <Keyboard className="w-3.5 h-3.5 text-violet-500" />
                            <span>系统级全局热键唤起（老板键）</span>
                          </div>
                          <div
                            className="text-[11px]"
                            style={{ color: 'var(--dp-text-muted)' }}
                          >
                            在任意软件里按下此热键，秒速显示 / 隐藏 PrismStudio 窗口
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {recordingGlobalHotkey ? (
                            <span className="px-3 py-1 rounded-lg bg-blue-600 text-white text-[11px] font-semibold animate-pulse">
                              请按下全局组合键…（Esc 取消）
                            </span>
                          ) : (
                            <>
                              <KeycapStrip binding={globalHotkey} />
                              <button
                                type="button"
                                onClick={() => {
                                  setCaptureError(null);
                                  setRecordingGlobalHotkey(true);
                                }}
                                className="px-2 py-1 rounded-lg border text-[11px] font-medium hover:bg-blue-600 hover:text-white hover:border-blue-600 transition"
                                style={{
                                  backgroundColor: 'var(--dp-surface)',
                                  borderColor: 'var(--dp-border-strong)',
                                }}
                              >
                                修改热键
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            aria-pressed={globalHotkeyEnabled}
                            onClick={() =>
                              onUpdateGlobalHotkey(!globalHotkeyEnabled, globalHotkey)
                            }
                            className={`px-3 py-1 rounded-xl text-[11px] font-semibold border transition ${
                              globalHotkeyEnabled
                                ? 'bg-emerald-600 text-white border-emerald-600'
                                : 'hover:opacity-85'
                            }`}
                            style={
                              globalHotkeyEnabled
                                ? undefined
                                : {
                                    backgroundColor: 'var(--dp-surface)',
                                    borderColor: 'var(--dp-border-strong)',
                                  }
                            }
                          >
                            {globalHotkeyEnabled ? '已启用' : '已关闭'}
                          </button>
                        </div>
                      </div>
                      {globalHotkeyError && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-300">
                          {globalHotkeyError}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Windows Explorer Context Menu */}
                  {onToggleContextMenu && (
                    <div
                      className="pt-3 border-t flex items-center justify-between gap-3 text-xs"
                      style={{ borderColor: 'var(--dp-border)' }}
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold flex items-center gap-1.5">
                          <MenuSquare className="w-3.5 h-3.5 text-sky-500" />
                          <span>Windows 右键菜单「用 PrismStudio 打开」</span>
                        </div>
                        <div
                          className="text-[11px]"
                          style={{ color: 'var(--dp-text-muted)' }}
                        >
                          在资源管理器任意文件、文件夹或空白处右键即可直接用 PrismStudio 打开（免管理员权限）
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={contextMenuBusy}
                        aria-pressed={contextMenuEnabled}
                        onClick={onToggleContextMenu}
                        className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition disabled:opacity-50 ${
                          contextMenuEnabled
                            ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                            : 'hover:opacity-85'
                        }`}
                        style={
                          contextMenuEnabled
                            ? undefined
                            : {
                                backgroundColor: 'var(--dp-surface)',
                                borderColor: 'var(--dp-border-strong)',
                              }
                        }
                      >
                        {contextMenuEnabled ? '已集成（点击移除）' : '未集成（点击添加）'}
                      </button>
                    </div>
                  )}

                  <div
                    className="pt-3 border-t flex items-center justify-between gap-3 text-xs"
                    style={{ borderColor: 'var(--dp-border)' }}
                  >
                    <div className="space-y-0.5">
                      <div className="font-semibold flex items-center gap-1.5">
                        <Languages className="w-3.5 h-3.5 text-blue-500" />
                        <span>界面显示语言（会话库与导航栏）</span>
                      </div>
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        当前：{locale === 'zh' ? '简体中文' : 'English'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={toggleLocale}
                      className="px-3 py-1.5 rounded-xl border text-xs font-semibold hover:opacity-85 transition"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                      }}
                    >
                      切换为 {locale === 'zh' ? 'English' : '简体中文'}
                    </button>
                  </div>
                </section>

                {/* Dedicated Archived Conversations Folder */}
                <section
                  className="rounded-xl border p-4 space-y-3"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="text-xs font-bold flex items-center gap-1.5">
                        <Archive className="w-3.5 h-3.5 text-amber-500" />
                        <span>已归档会话专属文件夹</span>
                        {archivedFolder && (
                          <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300">
                            {archivedFolder.archived_count} 条
                          </span>
                        )}
                      </div>
                      <p
                        className="text-[11px] leading-relaxed"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        在 Antigravity / Codex 或本软件中已归档的会话不会显示在软件列表中，而是自动整理存放在下方独立文件夹（按客户端与项目分类为 Markdown + JSON），方便随时查阅。
                      </p>
                    </div>
                  </div>

                  <div
                    className="px-3 py-2 rounded-lg border text-[11px] font-mono break-all select-text"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border)',
                      color: 'var(--dp-text-secondary)',
                    }}
                  >
                    {archivedFolder?.folder_path || '加载中…'}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      disabled={archivedFolderBusy}
                      onClick={() => void handleOpenArchivedFolder()}
                      className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold flex items-center gap-1.5 transition disabled:opacity-50"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>打开文件夹</span>
                    </button>
                    <button
                      type="button"
                      disabled={archivedFolderBusy}
                      onClick={() => void handlePickArchivedFolder()}
                      className="px-3 py-1.5 rounded-xl border font-semibold hover:opacity-85 transition disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                      }}
                    >
                      更改存放位置…
                    </button>
                    {archivedFolder?.is_custom && (
                      <button
                        type="button"
                        disabled={archivedFolderBusy}
                        onClick={() => void handleResetArchivedFolder()}
                        className="px-3 py-1.5 rounded-xl border font-medium hover:opacity-85 transition disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--dp-surface)',
                          borderColor: 'var(--dp-border)',
                          color: 'var(--dp-text-secondary)',
                        }}
                      >
                        恢复默认路径
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={archivedFolderBusy}
                      onClick={() => void handleSyncArchivedFolder()}
                      className="px-3 py-1.5 rounded-xl border font-medium flex items-center gap-1 hover:opacity-85 transition disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border)',
                        color: 'var(--dp-text-secondary)',
                      }}
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${archivedFolderBusy ? 'animate-spin' : ''}`}
                      />
                      <span>立即同步</span>
                    </button>
                  </div>
                </section>
              </div>
            )}

            {activeTab === 'office' && (
              <div className="space-y-4">
                <section
                  className="rounded-xl border p-4 space-y-3"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-bold">本机办公文档渲染引擎检测</div>
                      <p
                        className="text-[11px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        PrismStudio 会自动调用以下已检测到的本地引擎导出高清版式，无办公软件时自动降级为纯 Rust 离线解析。
                      </p>
                    </div>
                    {loadingOfficeMeta && (
                      <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    {[
                      {
                        label: 'Microsoft PowerPoint',
                        ok: Boolean(enginesInfo?.hasMsPowerpoint),
                        desc: '.pptx / .ppt / .ppsx 高清幻灯片',
                      },
                      {
                        label: 'Microsoft Word',
                        ok: Boolean(enginesInfo?.hasMsWord),
                        desc: '.docx / .doc / .rtf 高清原版与目录书签',
                      },
                      {
                        label: 'Microsoft Excel',
                        ok: Boolean(enginesInfo?.hasMsExcel),
                        desc: '.xlsx / .xls 打印版式与图表',
                      },
                      {
                        label: 'WPS Office',
                        ok: Boolean(
                          enginesInfo?.wpsPptProgId ||
                            enginesInfo?.wpsWordProgId ||
                            enginesInfo?.wpsExcelProgId
                        ),
                        desc: '.wps / .et / .dps 及兼容文档',
                      },
                      {
                        label: 'LibreOffice (soffice)',
                        ok: Boolean(enginesInfo?.libreofficePath),
                        desc: '.odt / .odp / .ods 及通用跨平台回退',
                      },
                      {
                        label: 'PrismStudio 内置 Rust 引擎',
                        ok: true,
                        desc: '零依赖秒开 Excel 交互表格、PPT 大纲备注与 Word 速览',
                      },
                    ].map((eng) => (
                      <div
                        key={eng.label}
                        className="rounded-xl border p-3 flex items-start justify-between gap-2"
                        style={{
                          backgroundColor: 'var(--dp-surface)',
                          borderColor: 'var(--dp-border)',
                        }}
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="font-semibold text-xs">{eng.label}</div>
                          <div
                            className="text-[10.5px]"
                            style={{ color: 'var(--dp-text-muted)' }}
                          >
                            {eng.desc}
                          </div>
                        </div>
                        <span
                          className={`shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                            eng.ok
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-slate-500/12 text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {eng.ok && <CheckCircle2 className="w-3 h-3" />}
                          <span>{eng.ok ? '已就绪' : '未安装'}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                </section>

                <section
                  className="rounded-xl border p-4 space-y-3"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <div className="text-xs font-bold">办公高清预览磁盘缓存</div>
                  <p
                    className="text-[11px]"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    首次渲染大体积 PPT / Word 后会自动缓存 PDF，下次点击 4ms 秒开（系统上限 60 份或 512 MB 自动淘汰）。
                  </p>
                  <div className="grid grid-cols-2 gap-2.5 text-xs">
                    <div
                      className="rounded-lg border px-3 py-2"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border)',
                      }}
                    >
                      <div className="text-[10.5px]" style={{ color: 'var(--dp-text-muted)' }}>
                        已缓存高清文档
                      </div>
                      <div className="font-mono font-bold text-sm">
                        {cacheStats?.pdfCount ?? 0} 份
                      </div>
                    </div>
                    <div
                      className="rounded-lg border px-3 py-2"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border)',
                      }}
                    >
                      <div className="text-[10.5px]" style={{ color: 'var(--dp-text-muted)' }}>
                        缓存占用空间
                      </div>
                      <div className="font-mono font-bold text-sm">
                        {formatFileSize(cacheStats?.totalBytes ?? 0)}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={clearingCache || !isTauriRuntime()}
                      onClick={() => void handleClearCache()}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 transition disabled:opacity-45"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                      }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{clearingCache ? '正在清理...' : '一键清理预览缓存'}</span>
                    </button>
                    {cacheStats?.cacheDir && isTauriRuntime() && (
                      <button
                        type="button"
                        onClick={() => void revealInExplorer(cacheStats.cacheDir)}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:opacity-85 transition"
                        style={{
                          backgroundColor: 'var(--dp-surface)',
                          borderColor: 'var(--dp-border-strong)',
                        }}
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        <span>打开缓存目录</span>
                      </button>
                    )}
                  </div>
                </section>
              </div>
            )}

            {activeTab === 'about' && (
              <div className="space-y-4">
                <section
                  className="rounded-xl border p-5 space-y-3"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="text-base font-bold">棱镜工坊 PrismStudio</div>
                      <div
                        className="text-xs mt-0.5"
                        style={{ color: 'var(--dp-text-secondary)' }}
                      >
                        一体化代码实验、全格式办公/科研文档研读与 AI 会话管理工作台
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-full text-xs font-mono font-bold bg-blue-500/15 text-blue-600 dark:text-sky-300">
                      v{currentVersion}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs pt-2">
                    <div
                      className="rounded-lg border px-3 py-2"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border)',
                      }}
                    >
                      <div className="text-[10.5px]" style={{ color: 'var(--dp-text-muted)' }}>
                        运行架构与形态
                      </div>
                      <div className="font-mono font-semibold">
                        Windows {runtimeInfo.arch.toUpperCase()} ·{' '}
                        {runtimeInfo.isPortable ? '便携版 (Portable)' : '安装版 (NSIS)'}
                      </div>
                    </div>
                    <div
                      className="rounded-lg border px-3 py-2"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border)',
                      }}
                    >
                      <div className="text-[10.5px]" style={{ color: 'var(--dp-text-muted)' }}>
                        开源仓库与更新源
                      </div>
                      <div className="font-mono font-semibold truncate">
                        github.com/shu-huangjunjie/prism-studio
                      </div>
                    </div>
                  </div>

                  {runtimeInfo.exePath && (
                    <div
                      className="rounded-lg border px-3 py-2 text-xs"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border)',
                      }}
                    >
                      <div className="text-[10.5px]" style={{ color: 'var(--dp-text-muted)' }}>
                        当前程序路径
                      </div>
                      <div className="font-mono text-[11px] break-all">
                        {runtimeInfo.exePath}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenUpdater();
                      }}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-xs transition"
                    >
                      <DownloadCloud className="w-3.5 h-3.5" />
                      <span>
                        {hasUpdate && updateVersion
                          ? `立即升级至 v${updateVersion}`
                          : '检查应用更新'}
                      </span>
                    </button>
                  </div>
                </section>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
};

export default SettingsModal;
