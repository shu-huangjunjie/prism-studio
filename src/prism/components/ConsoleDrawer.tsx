import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns2,
  Copy,
  CornerDownLeft,
  Edit3,
  Eraser,
  FolderOpen,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  PanelRight,
  Play,
  Plus,
  RotateCw,
  Search,
  Square,
  Sun,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  isTauriRuntime,
  listTerminalProfiles,
  resizeTerminal,
  startInteractiveTerminal,
  stopInteractiveTerminal,
  subscribeTerminalExit,
  subscribeTerminalOutput,
  writeTerminalInput,
} from '@/api/client';
import type { XtermTerminalHandle } from '@/components/XtermTerminalView';
import type {
  ConsoleChunk,
  RunDoneEvent,
  RuntimeProfile,
  TerminalProfile,
  ThemeMode,
} from '@/types';
import { getPathBasename } from '@/utils/workspaceUtils';

const LazyXtermTerminalView = React.lazy(
  () => import('@/components/XtermTerminalView')
);

const DEFAULT_PROFILE_STORAGE_KEY = 'prism_term_default_profile_v1';
const TERM_FONT_SIZE_STORAGE_KEY = 'prism_term_font_size_v1';
const TERM_COLOR_PREF_STORAGE_KEY = 'prism_term_color_pref_v1';

const TERMINAL_ACCENT_COLORS = [
  { id: '', label: '默认', dot: '#38bdf8' },
  { id: '#3b82f6', label: '蓝色', dot: '#3b82f6' },
  { id: '#10b981', label: '绿色', dot: '#10b981' },
  { id: '#f59e0b', label: '橙色', dot: '#f59e0b' },
  { id: '#a855f7', label: '紫色', dot: '#a855f7' },
  { id: '#ef4444', label: '红色', dot: '#ef4444' },
  { id: '#06b6d4', label: '青色', dot: '#06b6d4' },
];

export interface WorkingDirOption {
  path: string;
  label: string;
}

export interface TerminalLaunchRequest {
  seq: number;
  cwd?: string | null;
  profileId?: string | null;
  split?: boolean;
}

interface TerminalPaneInstance {
  sessionId: string;
  profileId: string;
  profileName: string;
  shellKind: string;
  customTitle?: string;
  accentColor?: string;
  cwd: string;
  pid: number;
  exitedCode: number | null;
}

interface TerminalGroup {
  id: string;
  panes: TerminalPaneInstance[];
}

export interface ConsoleDrawerProps {
  open: boolean;
  onClose: () => void;
  isRunning: boolean;
  runLabel: string;
  chunks: ConsoleChunk[];
  lastDone: RunDoneEvent | null;
  onStopRun: () => void;
  onClear: () => void;
  onRunCommand?: (command: string) => void;
  workspaceDir?: string | null;
  cwdMode?: string; // 'auto' or explicit directory path
  availableDirs?: WorkingDirOption[];
  onChangeCwdMode?: (nextMode: string) => void;
  runtimes: RuntimeProfile[];
  preferredPython: string | null;
  onChangePreferredPython: (executable: string) => void;
  fontSize?: number;
  theme?: ThemeMode;
  launchRequest?: TerminalLaunchRequest | null;
}

function loadStoredDefaultProfile(): string {
  try {
    return localStorage.getItem(DEFAULT_PROFILE_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function loadStoredTermFontSize(): number {
  try {
    const raw = Number(localStorage.getItem(TERM_FONT_SIZE_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 10 && raw <= 24) return Math.round(raw);
  } catch {
    // ignore
  }
  return 13;
}

function loadStoredColorPref(): 'dark' | 'follow-app' {
  try {
    return localStorage.getItem(TERM_COLOR_PREF_STORAGE_KEY) === 'follow-app'
      ? 'follow-app'
      : 'dark';
  } catch {
    return 'dark';
  }
}

function shellBadge(shellKind: string): { label: string; colorClass: string } {
  switch (shellKind) {
    case 'pwsh':
      return {
        label: 'PS7',
        colorClass: 'bg-sky-500/20 text-sky-400 border-sky-500/40',
      };
    case 'powershell':
      return {
        label: 'PS',
        colorClass: 'bg-blue-500/20 text-blue-400 border-blue-500/40',
      };
    case 'cmd':
      return {
        label: 'CMD',
        colorClass: 'bg-slate-500/25 text-slate-300 border-slate-500/40',
      };
    case 'bash':
      return {
        label: 'SH',
        colorClass: 'bg-amber-500/20 text-amber-400 border-amber-500/40',
      };
    case 'wsl':
      return {
        label: 'WSL',
        colorClass: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40',
      };
    case 'python':
      return {
        label: 'PY',
        colorClass: 'bg-teal-500/20 text-teal-300 border-teal-500/40',
      };
    default:
      return {
        label: '>_',
        colorClass: 'bg-slate-500/20 text-slate-300 border-slate-500/40',
      };
  }
}

let groupSeq = 0;

export const ConsoleDrawer: React.FC<ConsoleDrawerProps> = ({
  open,
  onClose,
  isRunning,
  runLabel,
  chunks,
  lastDone,
  onStopRun,
  onClear,
  onRunCommand,
  workspaceDir,
  cwdMode = 'auto',
  availableDirs = [],
  onChangeCwdMode,
  runtimes,
  preferredPython,
  onChangePreferredPython,
  fontSize = 16,
  theme = 'dark',
  launchRequest,
}) => {
  const [height, setHeight] = useState<number>(280);
  const [maximized, setMaximized] = useState<boolean>(false);
  const [drawerTab, setDrawerTab] = useState<'terminal' | 'runner'>('terminal');
  const [copied, setCopied] = useState(false);

  // Code runner quick command input
  const [cmdInput, setCmdInput] = useState('');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const runnerScrollRef = useRef<HTMLDivElement>(null);

  // VS Code Multi-Terminal + Split Groups state
  const [profiles, setProfiles] = useState<TerminalProfile[]>([]);
  const [defaultProfileId, setDefaultProfileId] = useState<string>(
    loadStoredDefaultProfile
  );
  const [groups, setGroups] = useState<TerminalGroup[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [startingTerm, setStartingTerm] = useState<boolean>(false);
  const [termError, setTermError] = useState<string | null>(null);
  const [profileMenuOpen, setProfileMenuOpen] = useState<boolean>(false);
  const [tabsSidebarOpen, setTabsSidebarOpen] = useState<boolean>(true);
  const [termFontSize, setTermFontSize] = useState<number>(
    loadStoredTermFontSize
  );
  const [termColorPref, setTermColorPref] = useState<'dark' | 'follow-app'>(
    loadStoredColorPref
  );

  // Inline rename & sidebar context menu
  const [renamingSid, setRenamingSid] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const [sidebarCtx, setSidebarCtx] = useState<{
    x: number;
    y: number;
    groupId: string;
    pane: TerminalPaneInstance;
  } | null>(null);

  const profileMenuRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const xtermHandlesRef = useRef<Map<string, XtermTerminalHandle>>(new Map());
  const writerCallbacksRef = useRef<Map<string, (data: string) => void>>(
    new Map()
  );
  const pendingOutputBuffersRef = useRef<Map<string, string[]>>(new Map());
  const groupsRef = useRef<TerminalGroup[]>(groups);
  groupsRef.current = groups;
  const activeGroupIdRef = useRef<string | null>(activeGroupId);
  activeGroupIdRef.current = activeGroupId;
  const lastHandledLaunchSeqRef = useRef<number>(0);
  const spawningRef = useRef<boolean>(false);
  const autoSpawnedOpenRef = useRef<boolean>(false);

  const effectiveTermColorMode: 'dark' | 'light' =
    termColorPref === 'follow-app' && theme !== 'dark' ? 'light' : 'dark';
  const isLightPanel = effectiveTermColorMode === 'light' && drawerTab === 'terminal';

  // Discover available local shells (PowerShell, CMD, Git Bash, WSL, Python envs)
  useEffect(() => {
    let active = true;
    listTerminalProfiles(workspaceDir || null)
      .then((list) => {
        if (!active) return;
        setProfiles(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [workspaceDir]);

  // Global subscription to Rust ConPTY output & exit events for ALL active sessions
  useEffect(() => {
    let mounted = true;
    let unlistenOut: (() => void) | undefined;
    let unlistenExit: (() => void) | undefined;

    subscribeTerminalOutput((payload) => {
      if (!mounted) return;
      const writer = writerCallbacksRef.current.get(payload.sessionId);
      if (writer) {
        writer(payload.text);
      } else {
        const buf = pendingOutputBuffersRef.current.get(payload.sessionId) || [];
        buf.push(payload.text);
        if (buf.length > 400) buf.splice(0, buf.length - 400);
        pendingOutputBuffersRef.current.set(payload.sessionId, buf);
      }
    })
      .then((fn) => {
        if (mounted) unlistenOut = fn;
        else fn();
      })
      .catch(console.error);

    subscribeTerminalExit((payload) => {
      if (!mounted) return;
      setGroups((prev) =>
        prev.map((g) => ({
          ...g,
          panes: g.panes.map((p) =>
            p.sessionId === payload.sessionId
              ? { ...p, exitedCode: payload.exitCode ?? 0 }
              : p
          ),
        }))
      );
    })
      .then((fn) => {
        if (mounted) unlistenExit = fn;
        else fn();
      })
      .catch(console.error);

    return () => {
      mounted = false;
      unlistenOut?.();
      unlistenExit?.();
    };
  }, []);

  // Cleanup all ConPTY processes on full unmount
  useEffect(() => {
    return () => {
      for (const g of groupsRef.current) {
        for (const p of g.panes) {
          void stopInteractiveTerminal(p.sessionId).catch(() => {});
        }
      }
    };
  }, []);

  const registerWriter = useCallback(
    (sessionId: string, writer: ((data: string) => void) | null): string => {
      if (writer) {
        writerCallbacksRef.current.set(sessionId, writer);
        const buffered = pendingOutputBuffersRef.current.get(sessionId);
        pendingOutputBuffersRef.current.delete(sessionId);
        return buffered ? buffered.join('') : '';
      }
      writerCallbacksRef.current.delete(sessionId);
      return '';
    },
    []
  );

  const resolveEffectiveProfileId = useCallback(
    (explicitId?: string | null): string | null => {
      if (explicitId) return explicitId;
      if (
        defaultProfileId &&
        profiles.some((p) => p.id === defaultProfileId)
      ) {
        return defaultProfileId;
      }
      return profiles.find((p) => p.isDefault)?.id || profiles[0]?.id || null;
    },
    [defaultProfileId, profiles]
  );

  const spawnTerminal = useCallback(
    async (opts?: {
      profileId?: string | null;
      cwd?: string | null;
      splitIntoGroupId?: string | null;
    }) => {
      spawningRef.current = true;
      autoSpawnedOpenRef.current = true;
      setStartingTerm(true);
      setTermError(null);
      setDrawerTab('terminal');
      try {
        const chosenProfile = resolveEffectiveProfileId(opts?.profileId);
        const targetCwd = opts?.cwd ?? workspaceDir ?? null;
        const info = await startInteractiveTerminal({
          cwd: targetCwd,
          profileId: chosenProfile,
          cols: 110,
          rows: 22,
        });

        const pane: TerminalPaneInstance = {
          sessionId: info.sessionId,
          profileId: info.profileId,
          profileName: info.profileName,
          shellKind: info.shellKind,
          cwd: info.cwd,
          pid: info.pid,
          exitedCode: null,
        };

        if (!isTauriRuntime()) {
          pendingOutputBuffersRef.current.set(info.sessionId, [
            `\x1b[1;36mPrismStudio 集成终端 (演示模式 · ${info.profileName})\x1b[0m\r\n` +
              `\x1b[90m工作目录: ${info.cwd}\x1b[0m\r\n` +
              `PS ${getPathBasename(info.cwd)}> `,
          ]);
        }

        const splitGroupId = opts?.splitIntoGroupId || null;
        if (
          splitGroupId &&
          groupsRef.current.some((g) => g.id === splitGroupId)
        ) {
          setGroups((prev) =>
            prev.map((g) =>
              g.id === splitGroupId ? { ...g, panes: [...g.panes, pane] } : g
            )
          );
          setActiveGroupId(splitGroupId);
          setActiveSessionId(pane.sessionId);
        } else {
          groupSeq += 1;
          const gid = `term-group-${groupSeq}`;
          setGroups((prev) => [...prev, { id: gid, panes: [pane] }]);
          setActiveGroupId(gid);
          setActiveSessionId(pane.sessionId);
        }
      } catch (err) {
        setTermError(`启动终端失败：${String(err)}`);
      } finally {
        spawningRef.current = false;
        setStartingTerm(false);
      }
    },
    [resolveEffectiveProfileId, workspaceDir]
  );

  const killPane = useCallback(
    async (groupId: string, sessionId: string) => {
      void stopInteractiveTerminal(sessionId).catch(() => {});
      writerCallbacksRef.current.delete(sessionId);
      pendingOutputBuffersRef.current.delete(sessionId);
      xtermHandlesRef.current.delete(sessionId);

      const next: TerminalGroup[] = [];
      for (const g of groupsRef.current) {
        if (g.id !== groupId) {
          next.push(g);
          continue;
        }
        const remaining = g.panes.filter((p) => p.sessionId !== sessionId);
        if (remaining.length > 0) {
          next.push({ ...g, panes: remaining });
        }
      }

      setGroups(next);

      const stillExists = next.some((g) =>
        g.panes.some((p) => p.sessionId === activeSessionId)
      );
      if (!stillExists) {
        const fallbackGroup =
          next.find((g) => g.id === groupId) || next[next.length - 1] || null;
        setActiveGroupId(fallbackGroup?.id ?? null);
        setActiveSessionId(
          fallbackGroup?.panes[fallbackGroup.panes.length - 1]?.sessionId ??
            null
        );
      }

      // Match VS Code behavior: killing the last remaining terminal closes the panel
      if (next.length === 0) {
        autoSpawnedOpenRef.current = true;
        onClose();
      }
    },
    [activeSessionId, onClose]
  );

  const restartPane = useCallback(
    async (groupId: string, oldPane: TerminalPaneInstance) => {
      void stopInteractiveTerminal(oldPane.sessionId).catch(() => {});
      writerCallbacksRef.current.delete(oldPane.sessionId);
      pendingOutputBuffersRef.current.delete(oldPane.sessionId);
      xtermHandlesRef.current.delete(oldPane.sessionId);

      try {
        const info = await startInteractiveTerminal({
          cwd: oldPane.cwd || workspaceDir || null,
          profileId: oldPane.profileId,
          cols: 110,
          rows: 22,
        });
        const replacement: TerminalPaneInstance = {
          sessionId: info.sessionId,
          profileId: info.profileId,
          profileName: info.profileName,
          shellKind: info.shellKind,
          customTitle: oldPane.customTitle,
          accentColor: oldPane.accentColor,
          cwd: info.cwd,
          pid: info.pid,
          exitedCode: null,
        };
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? {
                  ...g,
                  panes: g.panes.map((p) =>
                    p.sessionId === oldPane.sessionId ? replacement : p
                  ),
                }
              : g
          )
        );
        setActiveSessionId(replacement.sessionId);
      } catch (err) {
        setTermError(`重启终端失败：${String(err)}`);
      }
    },
    [workspaceDir]
  );

  // Reset auto-spawn guard whenever the drawer is hidden
  useEffect(() => {
    if (!open) {
      autoSpawnedOpenRef.current = false;
    }
  }, [open]);

  // Lazily spawn the first terminal when panel opens on the Terminal tab
  // (skipped if an explicit launchRequest is already queued in the same render)
  useEffect(() => {
    const hasPendingLaunch = Boolean(
      launchRequest && launchRequest.seq > lastHandledLaunchSeqRef.current
    );
    if (
      open &&
      drawerTab === 'terminal' &&
      groups.length === 0 &&
      !startingTerm &&
      !spawningRef.current &&
      !autoSpawnedOpenRef.current &&
      !hasPendingLaunch
    ) {
      autoSpawnedOpenRef.current = true;
      void spawnTerminal();
    }
  }, [drawerTab, groups.length, launchRequest, open, spawnTerminal, startingTerm]);

  // Refit & focus active xterm immediately when reopening drawer (VS Code Ctrl+` feel)
  useEffect(() => {
    if (!open || drawerTab !== 'terminal' || !activeSessionId) return;
    const raf = requestAnimationFrame(() => {
      const handle = xtermHandlesRef.current.get(activeSessionId);
      handle?.fit();
      handle?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [activeSessionId, drawerTab, open]);

  // Handle external launch / split / open-in-folder requests from Workbench or Sidebar
  useEffect(() => {
    if (!launchRequest || launchRequest.seq <= lastHandledLaunchSeqRef.current) {
      return;
    }
    lastHandledLaunchSeqRef.current = launchRequest.seq;
    autoSpawnedOpenRef.current = true;
    setDrawerTab('terminal');
    void spawnTerminal({
      cwd: launchRequest.cwd ?? workspaceDir ?? null,
      profileId: launchRequest.profileId ?? null,
      splitIntoGroupId: launchRequest.split ? activeGroupIdRef.current : null,
    });
  }, [launchRequest, spawnTerminal, workspaceDir]);

  // Auto-switch to Code Runner tab ONLY when user triggers F5 code execution
  useEffect(() => {
    if (isRunning) {
      setDrawerTab('runner');
    }
  }, [isRunning]);

  // Auto-scroll runner log
  useEffect(() => {
    const el = runnerScrollRef.current;
    if (!el || !open || drawerTab !== 'runner') return;
    el.scrollTop = el.scrollHeight;
  }, [chunks, drawerTab, open]);

  // Close profile menu & sidebar context menu on outside click / Esc
  useEffect(() => {
    if (!profileMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        profileMenuRef.current &&
        !profileMenuRef.current.contains(e.target as Node)
      ) {
        setProfileMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProfileMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [profileMenuOpen]);

  useEffect(() => {
    if (!sidebarCtx) return;
    const close = () => setSidebarCtx(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [sidebarCtx]);

  useEffect(() => {
    if (renamingSid) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renamingSid]);

  const adjustTermFontSize = useCallback((delta: number) => {
    setTermFontSize((prev) => {
      const next = Math.min(24, Math.max(10, prev + delta));
      try {
        localStorage.setItem(TERM_FONT_SIZE_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const setDefaultProfile = useCallback((profileId: string) => {
    setDefaultProfileId(profileId);
    try {
      localStorage.setItem(DEFAULT_PROFILE_STORAGE_KEY, profileId);
    } catch {
      // ignore
    }
  }, []);

  const toggleColorPref = useCallback(() => {
    setTermColorPref((prev) => {
      const next = prev === 'dark' ? 'follow-app' : 'dark';
      try {
        localStorage.setItem(TERM_COLOR_PREF_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const commitRename = useCallback(
    (sessionId: string) => {
      const trimmed = renameDraft.trim();
      setGroups((prev) =>
        prev.map((g) => ({
          ...g,
          panes: g.panes.map((p) =>
            p.sessionId === sessionId
              ? { ...p, customTitle: trimmed || undefined }
              : p
          ),
        }))
      );
      setRenamingSid(null);
    },
    [renameDraft]
  );

  const setPaneAccentColor = useCallback((sessionId: string, color: string) => {
    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        panes: g.panes.map((p) =>
          p.sessionId === sessionId
            ? { ...p, accentColor: color || undefined }
            : p
        ),
      }))
    );
  }, []);

  const totalTerminalCount = useMemo(
    () => groups.reduce((acc, g) => acc + g.panes.length, 0),
    [groups]
  );

  const activeGroup = useMemo(
    () => groups.find((g) => g.id === activeGroupId) || groups[0] || null,
    [activeGroupId, groups]
  );

  const activePane = useMemo(() => {
    if (!activeGroup) return null;
    return (
      activeGroup.panes.find((p) => p.sessionId === activeSessionId) ||
      activeGroup.panes[0] ||
      null
    );
  }, [activeGroup, activeSessionId]);

  const pythonRuntimes = runtimes.filter((r) => r.language === 'python');
  const activePythonExe =
    preferredPython &&
    pythonRuntimes.some((r) => r.executable === preferredPython)
      ? preferredPython
      : pythonRuntimes[0]?.executable || '';

  const workspaceShort = workspaceDir
    ? getPathBasename(workspaceDir)
    : '本地目录';
  const isAutoCwd = !cwdMode || cwdMode === 'auto';

  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = height;
    setMaximized(false);

    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      const maxH = Math.max(420, Math.floor(window.innerHeight * 0.78));
      const next = Math.min(maxH, Math.max(150, startHeight + delta));
      setHeight(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleCopyRunnerOutput = async () => {
    const fullText = chunks.map((c) => c.text).join('');
    await navigator.clipboard.writeText(fullText);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const submitCommand = () => {
    const trimmed = cmdInput.trim();
    if (!trimmed || !onRunCommand) return;
    setCmdHistory((prev) =>
      [trimmed, ...prev.filter((c) => c !== trimmed)].slice(0, 40)
    );
    setHistoryIdx(-1);
    setCmdInput('');
    onRunCommand(trimmed);
  };

  const renderRunnerStatusBadge = () => {
    if (isRunning) {
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 text-[11px] font-semibold">
          <Loader2 className="w-3 h-3 animate-spin" />
          正在运行...
        </span>
      );
    }
    if (!lastDone) return null;
    const sec = (lastDone.durationMs / 1000).toFixed(2);
    if (lastDone.killed) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[11px] font-semibold">
          ⏹ 已手动停止 ({sec}s)
        </span>
      );
    }
    if (lastDone.exitCode === 0) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[11px] font-semibold">
          <CheckCircle2 className="w-3 h-3" />
          执行成功 ({sec}s)
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 text-[11px] font-semibold">
        <XCircle className="w-3 h-3" />
        退出码 {lastDone.exitCode ?? -1} ({sec}s)
      </span>
    );
  };

  // Never unmount when hidden if sessions exist — preserves live VS Code ConPTY shells!
  if (!open && groups.length === 0 && chunks.length === 0) {
    return null;
  }

  const panelHeightStyle = maximized ? '70vh' : `${height}px`;

  return (
    <div
      data-vscode-terminal-panel="true"
      style={{
        height: open ? panelHeightStyle : '0px',
        display: open ? 'flex' : 'none',
      }}
      className={`shrink-0 flex-col border-t select-text z-20 ${
        isLightPanel
          ? 'bg-white text-slate-800 border-slate-200'
          : 'bg-[#181c24] text-slate-200 border-slate-700/90'
      }`}
    >
      {/* Top Drag Resize Handle */}
      <div
        onMouseDown={startResize}
        title="上下拖拽调整底部面板高度"
        className="h-1 w-full cursor-row-resize hover:bg-sky-500/70 transition shrink-0"
      />

      {/* VS Code-style Panel Header Bar */}
      <div
        className={`h-8 px-3 border-b flex items-center justify-between gap-2 text-xs select-none shrink-0 ${
          isLightPanel
            ? 'bg-slate-50 border-slate-200 text-slate-700'
            : 'bg-[#141820] border-slate-800 text-slate-300'
        }`}
      >
        {/* Left: VS Code Underline Panel Tabs (终端 | 输出) */}
        <div className="flex items-center gap-4 h-full min-w-0">
          <button
            type="button"
            data-panel-tab="terminal"
            onClick={() => setDrawerTab('terminal')}
            className={`relative h-full flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wide transition ${
              drawerTab === 'terminal'
                ? isLightPanel
                  ? 'text-slate-900'
                  : 'text-white'
                : 'opacity-65 hover:opacity-100'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>终端</span>
            {totalTerminalCount > 0 && (
              <span
                className={`px-1.5 py-0 rounded-full text-[10px] font-mono ${
                  isLightPanel
                    ? 'bg-slate-200 text-slate-700'
                    : 'bg-slate-700/80 text-slate-200'
                }`}
              >
                {totalTerminalCount}
              </span>
            )}
            {drawerTab === 'terminal' && (
              <span
                className="absolute bottom-0 left-0 right-0 h-[2px] rounded-full"
                style={{ backgroundColor: isLightPanel ? '#2563eb' : '#38bdf8' }}
              />
            )}
          </button>

          <button
            type="button"
            data-panel-tab="runner"
            onClick={() => setDrawerTab('runner')}
            className={`relative h-full flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wide transition ${
              drawerTab === 'runner'
                ? isLightPanel
                  ? 'text-slate-900'
                  : 'text-white'
                : 'opacity-65 hover:opacity-100'
            }`}
          >
            <Play className="w-3 h-3" />
            <span>输出</span>
            {isRunning && (
              <Loader2 className="w-3 h-3 animate-spin text-sky-400" />
            )}
            {drawerTab === 'runner' && (
              <span
                className="absolute bottom-0 left-0 right-0 h-[2px] rounded-full"
                style={{ backgroundColor: isLightPanel ? '#2563eb' : '#38bdf8' }}
              />
            )}
          </button>

          {drawerTab === 'runner' && runLabel && (
            <span className="opacity-70 truncate max-w-[180px]" title={runLabel}>
              {runLabel}
            </span>
          )}
          {drawerTab === 'runner' && renderRunnerStatusBadge()}
        </div>

        {/* Right: VS Code Terminal Action Cluster */}
        <div className="flex items-center gap-1 shrink-0">
          {/* Multi-Root Working Directory Switcher */}
          {onChangeCwdMode && availableDirs.length > 0 && (
            <div
              className={`hidden lg:flex items-center gap-1 border rounded px-1.5 py-0.5 mr-1 ${
                isLightPanel
                  ? 'bg-white border-slate-300 text-slate-700'
                  : 'bg-slate-800/85 border-slate-700 text-slate-200'
              }`}
              title={`新建终端与运行代码的默认目录：${workspaceDir || '默认'}`}
            >
              <FolderOpen className="w-3 h-3 text-amber-400 shrink-0" />
              <select
                value={
                  isAutoCwd || availableDirs.some((d) => d.path === cwdMode)
                    ? cwdMode
                    : 'auto'
                }
                onChange={(e) => onChangeCwdMode(e.target.value)}
                className="bg-transparent text-[11px] max-w-[180px] truncate outline-none cursor-pointer"
              >
                <option
                  value="auto"
                  style={{ backgroundColor: '#141820', color: '#e2e8f0' }}
                >
                  ⚡ 跟随当前文件 ({workspaceShort})
                </option>
                {availableDirs.map((d) => (
                  <option
                    key={d.path}
                    value={d.path}
                    style={{ backgroundColor: '#141820', color: '#e2e8f0' }}
                  >
                    📌 {d.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {drawerTab === 'terminal' ? (
            <>
              {/* VS Code `+ v` New Terminal & Profile Dropdown */}
              <div ref={profileMenuRef} className="relative flex items-center">
                <button
                  type="button"
                  data-term-new-btn="true"
                  disabled={startingTerm}
                  onClick={() => void spawnTerminal()}
                  title="新建终端 (Ctrl+Shift+`)"
                  aria-label="新建终端"
                  className={`p-1 rounded-l transition ${
                    isLightPanel
                      ? 'hover:bg-slate-200 text-slate-700'
                      : 'hover:bg-slate-800 text-slate-200'
                  }`}
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-term-profile-dropdown="true"
                  onClick={() => setProfileMenuOpen((v) => !v)}
                  title="选择 Shell 配置文件（PowerShell / CMD / Git Bash / WSL / Python 环境）"
                  aria-label="选择终端配置文件"
                  className={`p-1 rounded-r transition ${
                    isLightPanel
                      ? 'hover:bg-slate-200 text-slate-700'
                      : 'hover:bg-slate-800 text-slate-200'
                  }`}
                >
                  <ChevronDown className="w-3 h-3" />
                </button>

                {profileMenuOpen && (
                  <div
                    data-term-profile-menu="true"
                    className={`absolute right-0 top-full mt-1 w-72 rounded-xl border shadow-2xl p-1.5 z-50 text-xs space-y-0.5 ${
                      isLightPanel
                        ? 'bg-white border-slate-200 text-slate-800'
                        : 'bg-[#252526] border-slate-700 text-slate-100'
                    }`}
                  >
                    <div className="px-2 py-1 text-[10.5px] font-semibold opacity-60 flex items-center justify-between">
                      <span>新建终端配置文件</span>
                      <span className="font-mono text-[10px]">ConPTY</span>
                    </div>
                    {profiles.map((prof) => {
                      const badge = shellBadge(prof.shellKind);
                      const isDef =
                        resolveEffectiveProfileId(null) === prof.id;
                      return (
                        <div
                          key={prof.id}
                          className={`group/prof flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 transition ${
                            isLightPanel
                              ? 'hover:bg-slate-100'
                              : 'hover:bg-white/8'
                          }`}
                        >
                          <button
                            type="button"
                            data-term-launch-profile={prof.id}
                            onClick={() => {
                              setProfileMenuOpen(false);
                              void spawnTerminal({ profileId: prof.id });
                            }}
                            className="flex items-center gap-2 min-w-0 flex-1 text-left"
                          >
                            <span
                              className={`px-1 py-0.2 rounded text-[9.5px] font-extrabold border shrink-0 leading-tight ${badge.colorClass}`}
                            >
                              {badge.label}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="font-semibold truncate flex items-center gap-1.5">
                                <span className="truncate">{prof.name}</span>
                                {isDef && (
                                  <span className="text-[9.5px] px-1 rounded bg-blue-500/20 text-blue-400 shrink-0">
                                    默认
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] opacity-60 truncate">
                                {prof.description}
                              </div>
                            </div>
                          </button>
                          {!isDef && (
                            <button
                              type="button"
                              onClick={() => setDefaultProfile(prof.id)}
                              title="设为默认终端配置文件"
                              className="opacity-0 group-hover/prof:opacity-100 px-1.5 py-0.5 rounded text-[10px] border border-slate-500/40 hover:bg-blue-600 hover:text-white hover:border-blue-600 shrink-0 transition"
                            >
                              设为默认
                            </button>
                          )}
                        </div>
                      );
                    })}

                    <div className="my-1 border-t border-slate-500/25" />

                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        void spawnTerminal({
                          splitIntoGroupId: activeGroup?.id ?? null,
                        });
                      }}
                      className={`w-full px-2 py-1.5 rounded-lg flex items-center justify-between transition ${
                        isLightPanel
                          ? 'hover:bg-slate-100'
                          : 'hover:bg-white/8'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <Columns2 className="w-3.5 h-3.5 text-sky-400" />
                        <span>拆分当前终端</span>
                      </span>
                      <kbd className="text-[10px] font-mono opacity-60">
                        Ctrl+Shift+5
                      </kbd>
                    </button>

                    <button
                      type="button"
                      onClick={toggleColorPref}
                      className={`w-full px-2 py-1.5 rounded-lg flex items-center justify-between transition ${
                        isLightPanel
                          ? 'hover:bg-slate-100'
                          : 'hover:bg-white/8'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        {termColorPref === 'dark' ? (
                          <Moon className="w-3.5 h-3.5 text-indigo-400" />
                        ) : (
                          <Sun className="w-3.5 h-3.5 text-amber-400" />
                        )}
                        <span>终端主题配色</span>
                      </span>
                      <span className="text-[10.5px] font-medium text-sky-400">
                        {termColorPref === 'dark' ? 'VS Code 深色' : '跟随工作台'}
                      </span>
                    </button>
                  </div>
                )}
              </div>

              {/* Split Terminal */}
              <button
                type="button"
                data-term-split-btn="true"
                disabled={!activeGroup || startingTerm}
                onClick={() =>
                  void spawnTerminal({
                    splitIntoGroupId: activeGroup?.id ?? null,
                  })
                }
                title="左右拆分终端 (Ctrl+Shift+5)"
                aria-label="拆分终端"
                className={`p-1 rounded disabled:opacity-35 transition ${
                  isLightPanel
                    ? 'hover:bg-slate-200 text-slate-700'
                    : 'hover:bg-slate-800 text-slate-300'
                }`}
              >
                <Columns2 className="w-3.5 h-3.5" />
              </button>

              {/* Find in Terminal */}
              <button
                type="button"
                data-term-find-btn="true"
                disabled={!activePane}
                onClick={() => {
                  if (activePane) {
                    xtermHandlesRef.current.get(activePane.sessionId)?.openFind();
                  }
                }}
                title="在当前终端中查找 (Ctrl+F)"
                aria-label="查找终端内容"
                className={`p-1 rounded disabled:opacity-35 transition ${
                  isLightPanel
                    ? 'hover:bg-slate-200 text-slate-700'
                    : 'hover:bg-slate-800 text-slate-300'
                }`}
              >
                <Search className="w-3.5 h-3.5" />
              </button>

              {/* Clear Active Terminal */}
              <button
                type="button"
                data-term-clear-btn="true"
                disabled={!activePane}
                onClick={() => {
                  if (activePane) {
                    xtermHandlesRef.current.get(activePane.sessionId)?.clear();
                  }
                }}
                title="清空当前终端屏幕 (Ctrl+K)"
                aria-label="清空终端"
                className={`p-1 rounded disabled:opacity-35 transition ${
                  isLightPanel
                    ? 'hover:bg-slate-200 text-slate-700'
                    : 'hover:bg-slate-800 text-slate-300'
                }`}
              >
                <Eraser className="w-3.5 h-3.5" />
              </button>

              {/* Kill Active Terminal */}
              <button
                type="button"
                data-term-kill-btn="true"
                disabled={!activeGroup || !activePane}
                onClick={() => {
                  if (activeGroup && activePane) {
                    void killPane(activeGroup.id, activePane.sessionId);
                  }
                }}
                title="终止当前活动终端进程"
                aria-label="终止终端"
                className={`p-1 rounded disabled:opacity-35 transition ${
                  isLightPanel
                    ? 'hover:bg-rose-100 hover:text-rose-600 text-slate-700'
                    : 'hover:bg-rose-500/20 hover:text-rose-400 text-slate-300'
                }`}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>

              {/* Toggle Right-Side Terminal List */}
              <button
                type="button"
                data-term-toggle-sidebar="true"
                onClick={() => setTabsSidebarOpen((v) => !v)}
                title={tabsSidebarOpen ? '隐藏右侧终端列表' : '显示右侧终端列表'}
                aria-label="切换终端列表栏"
                className={`p-1 rounded transition ${
                  tabsSidebarOpen
                    ? isLightPanel
                      ? 'bg-blue-500/15 text-blue-600'
                      : 'bg-sky-500/20 text-sky-400'
                    : isLightPanel
                      ? 'hover:bg-slate-200 text-slate-600'
                      : 'hover:bg-slate-800 text-slate-400'
                }`}
              >
                <PanelRight className="w-3.5 h-3.5" />
              </button>
            </>
          ) : (
            <>
              {pythonRuntimes.length > 0 && (
                <select
                  value={activePythonExe}
                  onChange={(e) => onChangePreferredPython(e.target.value)}
                  title="切换默认 Python 解释器"
                  className="hidden sm:block bg-slate-800 text-slate-200 border border-slate-700 rounded px-2 py-0.5 text-[11px] max-w-[200px] truncate outline-none cursor-pointer"
                >
                  {pythonRuntimes.map((rt) => (
                    <option key={rt.id} value={rt.executable}>
                      {rt.label}
                    </option>
                  ))}
                </select>
              )}
              {isRunning && (
                <button
                  type="button"
                  onClick={onStopRun}
                  className="flex items-center gap-1 px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold text-[11px] transition"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  <span>停止</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleCopyRunnerOutput()}
                title="复制全部输出"
                className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-slate-800 text-slate-300 text-[11px] transition"
              >
                <Copy className="w-3 h-3" />
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
              <button
                type="button"
                onClick={onClear}
                title="清空运行输出"
                className="p-1 rounded hover:bg-slate-800 text-slate-300 transition"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </>
          )}

          <div
            className="h-3.5 w-px mx-0.5"
            style={{
              backgroundColor: isLightPanel ? '#cbd5e1' : '#334155',
            }}
          />

          {/* Maximize / Restore Panel Size (Classic VS Code ^ button) */}
          <button
            type="button"
            data-term-maximize-btn="true"
            onClick={() => setMaximized((v) => !v)}
            title={maximized ? '还原面板高度' : '最大化面板高度'}
            aria-label={maximized ? '还原面板高度' : '最大化面板高度'}
            className={`p-1 rounded transition ${
              isLightPanel
                ? 'hover:bg-slate-200 text-slate-700'
                : 'hover:bg-slate-800 text-slate-300'
            }`}
          >
            {maximized ? (
              <Minimize2 className="w-3.5 h-3.5" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" />
            )}
          </button>

          {/* Hide Panel (preserves live terminal sessions!) */}
          <button
            type="button"
            onClick={onClose}
            title="隐藏面板（后台终端进程继续运行 · Ctrl+` 随时呼出）"
            aria-label="隐藏终端面板"
            className={`p-1 rounded transition ${
              isLightPanel
                ? 'hover:bg-slate-200 text-slate-700'
                : 'hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Terminal Error Banner */}
      {drawerTab === 'terminal' && termError && (
        <div className="px-3 py-1 bg-rose-500/15 border-b border-rose-500/30 text-rose-400 text-xs flex items-center justify-between gap-2 shrink-0">
          <span className="truncate">{termError}</span>
          <button
            type="button"
            onClick={() => setTermError(null)}
            className="underline shrink-0"
          >
            关闭
          </button>
        </div>
      )}

      {/* Main Panel Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {/* === TAB 1: VS CODE INTEGRATED TERMINAL (Always mounted when open to preserve xterm state) === */}
        <div
          style={{ display: drawerTab === 'terminal' ? 'flex' : 'none' }}
          className="flex-1 min-w-0 min-h-0 flex overflow-hidden"
        >
          {/* Left: Active Terminal Group Split Panes */}
          <div className="flex-1 min-w-0 min-h-0 relative flex overflow-hidden">
            {groups.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 text-xs opacity-70">
                {startingTerm ? (
                  <div className="flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                    <span>正在启动 Windows ConPTY 集成终端...</span>
                  </div>
                ) : (
                  <>
                    <span>当前没有打开的终端会话</span>
                    <button
                      type="button"
                      onClick={() => void spawnTerminal()}
                      className="px-3 py-1 rounded-md bg-blue-600 hover:bg-blue-700 text-white font-semibold flex items-center gap-1"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>新建终端</span>
                    </button>
                  </>
                )}
              </div>
            ) : (
              groups.map((group) => {
                const isGroupActive = group.id === activeGroup?.id;
                return (
                  <div
                    key={group.id}
                    data-term-group={group.id}
                    style={{ display: isGroupActive ? 'flex' : 'none' }}
                    className="flex-1 min-w-0 min-h-0 flex divide-x divide-slate-700/70"
                  >
                    {group.panes.map((pane) => {
                      const isPaneActive =
                        isGroupActive && pane.sessionId === activePane?.sessionId;
                      return (
                        <Suspense
                          key={pane.sessionId}
                          fallback={
                            <div className="flex-1 flex items-center justify-center text-xs opacity-60">
                              <Loader2 className="w-4 h-4 animate-spin mr-2" />
                              加载终端画布...
                            </div>
                          }
                        >
                          <LazyXtermTerminalView
                            ref={(handle) => {
                              if (handle) {
                                xtermHandlesRef.current.set(
                                  pane.sessionId,
                                  handle
                                );
                              } else {
                                xtermHandlesRef.current.delete(pane.sessionId);
                              }
                            }}
                            sessionId={pane.sessionId}
                            isActivePane={isPaneActive}
                            isVisible={
                              open && drawerTab === 'terminal' && isGroupActive
                            }
                            colorMode={effectiveTermColorMode}
                            fontSize={termFontSize}
                            exitedCode={pane.exitedCode}
                            onData={(data) => {
                              void writeTerminalInput(pane.sessionId, data).catch(
                                () => {}
                              );
                            }}
                            onResize={(cols, rows) => {
                              void resizeTerminal(
                                pane.sessionId,
                                cols,
                                rows
                              ).catch(() => {});
                            }}
                            onFocusPane={() => {
                              setActiveGroupId(group.id);
                              setActiveSessionId(pane.sessionId);
                            }}
                            onRegisterWriter={registerWriter}
                            onRequestNewTerminal={() => void spawnTerminal()}
                            onRequestSplit={() =>
                              void spawnTerminal({ splitIntoGroupId: group.id })
                            }
                            onRequestKill={() =>
                              void killPane(group.id, pane.sessionId)
                            }
                            onRequestRestart={() =>
                              void restartPane(group.id, pane)
                            }
                            onChangeTermFontSize={adjustTermFontSize}
                          />
                        </Suspense>
                      );
                    })}
                  </div>
                );
              })
            )}
          </div>

          {/* Right: Authentic VS Code Terminal Tabs Sidebar (Split-Aware Tree!) */}
          {tabsSidebarOpen && groups.length > 0 && (
            <aside
              data-term-tabs-sidebar="true"
              className={`w-44 sm:w-48 shrink-0 border-l overflow-y-auto py-1 px-1 space-y-0.5 select-none text-xs ${
                isLightPanel
                  ? 'bg-slate-50 border-slate-200 text-slate-700'
                  : 'bg-[#141820] border-slate-800 text-slate-300'
              }`}
            >
              {groups.map((group) => {
                const isSplit = group.panes.length > 1;
                return (
                  <div key={group.id} className="space-y-0.5">
                    {group.panes.map((pane, pIdx) => {
                      const isPaneSelected =
                        group.id === activeGroup?.id &&
                        pane.sessionId === activePane?.sessionId;
                      const badge = shellBadge(pane.shellKind);
                      const label = pane.customTitle || pane.profileName;
                      const isLastInSplit = pIdx === group.panes.length - 1;

                      return (
                        <div
                          key={pane.sessionId}
                          data-term-list-item={pane.sessionId}
                          onClick={() => {
                            setActiveGroupId(group.id);
                            setActiveSessionId(pane.sessionId);
                            requestAnimationFrame(() => {
                              xtermHandlesRef.current
                                .get(pane.sessionId)
                                ?.focus();
                            });
                          }}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            setRenamingSid(pane.sessionId);
                            setRenameDraft(label);
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setSidebarCtx({
                              x: e.clientX,
                              y: e.clientY,
                              groupId: group.id,
                              pane,
                            });
                          }}
                          title={`${label}\n目录：${pane.cwd}\nPID：${pane.pid}\n双击重命名 · 右键更多操作`}
                          className={`group/item flex items-center justify-between gap-1 px-1.5 py-1 rounded-md cursor-pointer transition ${
                            isPaneSelected
                              ? isLightPanel
                                ? 'bg-blue-500/15 text-blue-700 font-semibold'
                                : 'bg-white/10 text-white font-semibold'
                              : isLightPanel
                                ? 'hover:bg-slate-200/70'
                                : 'hover:bg-white/5 opacity-80 hover:opacity-100'
                          }`}
                        >
                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                            {isSplit && (
                              <span className="font-mono text-[10px] opacity-45 shrink-0 select-none">
                                {isLastInSplit ? '└' : '├'}
                              </span>
                            )}
                            {pane.accentColor ? (
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: pane.accentColor }}
                              />
                            ) : (
                              <span
                                className={`px-1 rounded text-[9px] font-extrabold border leading-tight shrink-0 ${badge.colorClass}`}
                              >
                                {badge.label}
                              </span>
                            )}

                            {renamingSid === pane.sessionId ? (
                              <input
                                ref={renameInputRef}
                                type="text"
                                value={renameDraft}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onBlur={() => commitRename(pane.sessionId)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitRename(pane.sessionId);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setRenamingSid(null);
                                  }
                                }}
                                className="flex-1 min-w-0 px-1 py-0 rounded bg-slate-900 text-white border border-sky-500 outline-none text-[11px]"
                              />
                            ) : (
                              <span className="truncate text-[11.5px]">
                                {label}
                              </span>
                            )}

                            {pane.exitedCode !== null && (
                              <span
                                title={`已退出 (${pane.exitedCode})`}
                                className="text-[9.5px] px-1 rounded bg-rose-500/20 text-rose-400 shrink-0"
                              >
                                退出
                              </span>
                            )}
                          </div>

                          {/* Hover Quick Split & Kill */}
                          {renamingSid !== pane.sessionId && (
                            <div className="flex items-center gap-0.5 opacity-0 group-hover/item:opacity-100 shrink-0 transition">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void spawnTerminal({
                                    splitIntoGroupId: group.id,
                                  });
                                }}
                                title="拆分此终端"
                                className="p-0.5 rounded hover:bg-black/15 dark:hover:bg-white/15"
                              >
                                <Columns2 className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void killPane(group.id, pane.sessionId);
                                }}
                                title="终止此终端"
                                className="p-0.5 rounded hover:bg-rose-500/25 hover:text-rose-400"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </aside>
          )}
        </div>

        {/* === TAB 2: CODE RUNNER OUTPUT === */}
        {drawerTab === 'runner' && (
          <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-[#0d1117] text-slate-200">
            <div
              ref={runnerScrollRef}
              style={{
                fontSize: `${Math.max(10, Math.round(fontSize * 0.82))}px`,
              }}
              className="flex-1 overflow-y-auto px-4 py-2 font-mono leading-relaxed min-h-0"
            >
              {chunks.length === 0 ? (
                <div className="text-slate-500 text-xs py-2">
                  点击编辑器右上角「运行 (F5)」或 Markdown 代码块「▶ 运行代码」时，执行结果会实时输出在此；日常交互命令请切回左侧「终端」标签。
                </div>
              ) : (
                <pre className="m-0 whitespace-pre-wrap break-words font-mono">
                  {chunks.map((chunk, i) => (
                    <span
                      key={i}
                      className={
                        chunk.stream === 'stderr'
                          ? 'text-rose-400'
                          : chunk.stream === 'system'
                            ? 'text-sky-400 font-semibold'
                            : 'text-slate-200'
                      }
                    >
                      {chunk.text}
                    </span>
                  ))}
                </pre>
              )}
            </div>

            {onRunCommand && (
              <div className="h-8 px-3 bg-[#161b22] border-t border-slate-800 flex items-center gap-2 text-xs font-mono shrink-0">
                <span className="text-emerald-400 font-semibold flex items-center gap-1 shrink-0 select-none">
                  <span>PS {workspaceShort}</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </span>
                <input
                  type="text"
                  value={cmdInput}
                  onChange={(e) => setCmdInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      submitCommand();
                    } else if (e.key === 'ArrowUp' && cmdHistory.length > 0) {
                      e.preventDefault();
                      const next = Math.min(
                        cmdHistory.length - 1,
                        historyIdx + 1
                      );
                      setHistoryIdx(next);
                      setCmdInput(cmdHistory[next]);
                    } else if (e.key === 'ArrowDown') {
                      if (historyIdx > 0) {
                        e.preventDefault();
                        const next = historyIdx - 1;
                        setHistoryIdx(next);
                        setCmdInput(cmdHistory[next]);
                      } else if (historyIdx === 0) {
                        e.preventDefault();
                        setHistoryIdx(-1);
                        setCmdInput('');
                      }
                    }
                  }}
                  placeholder="单次执行命令（回车运行，完整交互请使用「终端」标签）..."
                  className="flex-1 bg-transparent text-slate-100 placeholder-slate-500 outline-none text-xs"
                />
                <button
                  type="button"
                  onClick={submitCommand}
                  disabled={!cmdInput.trim()}
                  className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-[11px] flex items-center gap-1 transition select-none"
                >
                  <CornerDownLeft className="w-3 h-3" />
                  <span>执行</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right-Click Context Menu for Terminal Tabs Sidebar */}
      {sidebarCtx && (
        <div
          style={{
            position: 'fixed',
            left: Math.min(sidebarCtx.x, window.innerWidth - 190),
            top: Math.min(sidebarCtx.y, window.innerHeight - 230),
          }}
          className={`z-[130] w-48 rounded-lg border shadow-2xl p-1 text-xs space-y-0.5 select-none ${
            isLightPanel
              ? 'bg-white border-slate-200 text-slate-800'
              : 'bg-[#252526] border-slate-700 text-slate-100'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              const p = sidebarCtx.pane;
              setSidebarCtx(null);
              setRenamingSid(p.sessionId);
              setRenameDraft(p.customTitle || p.profileName);
            }}
            className="w-full px-2.5 py-1.5 rounded flex items-center gap-2 hover:bg-blue-600 hover:text-white transition"
          >
            <Edit3 className="w-3.5 h-3.5" />
            <span>重命名</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const gid = sidebarCtx.groupId;
              setSidebarCtx(null);
              void spawnTerminal({ splitIntoGroupId: gid });
            }}
            className="w-full px-2.5 py-1.5 rounded flex items-center gap-2 hover:bg-blue-600 hover:text-white transition"
          >
            <Columns2 className="w-3.5 h-3.5" />
            <span>拆分终端</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const gid = sidebarCtx.groupId;
              const p = sidebarCtx.pane;
              setSidebarCtx(null);
              void restartPane(gid, p);
            }}
            className="w-full px-2.5 py-1.5 rounded flex items-center gap-2 hover:bg-blue-600 hover:text-white transition"
          >
            <RotateCw className="w-3.5 h-3.5" />
            <span>重启终端</span>
          </button>

          <div className="my-0.5 border-t border-slate-500/25" />
          <div className="px-2 py-1">
            <div className="text-[10px] opacity-60 mb-1">标签颜色</div>
            <div className="flex items-center gap-1.5">
              {TERMINAL_ACCENT_COLORS.map((c) => {
                const selected = (sidebarCtx.pane.accentColor || '') === c.id;
                return (
                  <button
                    key={c.label}
                    type="button"
                    title={c.label}
                    onClick={() => {
                      setPaneAccentColor(sidebarCtx.pane.sessionId, c.id);
                      setSidebarCtx(null);
                    }}
                    className="w-4 h-4 rounded-full flex items-center justify-center border border-white/25 hover:scale-110 transition"
                    style={{ backgroundColor: c.dot }}
                  >
                    {selected && <Check className="w-2.5 h-2.5 text-white" />}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="my-0.5 border-t border-slate-500/25" />
          <button
            type="button"
            onClick={() => {
              const gid = sidebarCtx.groupId;
              const sid = sidebarCtx.pane.sessionId;
              setSidebarCtx(null);
              void killPane(gid, sid);
            }}
            className="w-full px-2.5 py-1.5 rounded flex items-center gap-2 text-rose-500 hover:bg-rose-600 hover:text-white transition"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>终止终端</span>
          </button>
        </div>
      )}
    </div>
  );
};
