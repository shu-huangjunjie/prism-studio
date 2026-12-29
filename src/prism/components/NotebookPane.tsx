import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Cpu,
  Download,
  Eraser,
  FileCode2,
  FileText,
  Loader2,
  Pencil,
  Play,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Square,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import {
  isTauriRuntime,
  notebookExecuteCell,
  notebookInspectVariables,
  notebookInterruptKernel,
  notebookRestartKernel,
  notebookStartKernel,
  notebookStopKernel,
  pickSaveDocument,
  readMarkdownDocument,
  saveTextDocument,
  subscribeNotebookEvents,
} from '@/api/client';
import { NotebookCellOutput } from '@/components/NotebookCellOutput';
import type {
  HeadingItem,
  NotebookCell,
  NotebookCellType,
  NotebookDocument,
  NotebookKernelEvent,
  NotebookKernelInfo,
  NotebookVariable,
  RuntimeProfile,
  SaveResult,
  ThemeMode,
} from '@/types';
import { renderMarkdownToHtml } from '@/utils/markdownRenderer';
import {
  appendNotebookOutput,
  createBlankNotebook,
  createNotebookCell,
  exportNotebookToMarkdown,
  exportNotebookToPythonScript,
  extractNotebookOutline,
  parseNotebookJson,
  serializeNotebookJson,
} from '@/utils/notebookUtils';
import { slashToWindowsPath } from '@/utils/pathUtils';
import { useExternalFileWatch } from '@/hooks/useExternalFileWatch';

const LazyNotebookCellEditor = React.lazy(
  () => import('@/components/NotebookCellEditor')
);

const NB_AUTOSAVE_KEY = 'prism_nb_autosave_v1';

function loadNbAutoSave(): boolean {
  try {
    return localStorage.getItem(NB_AUTOSAVE_KEY) === 'true';
  } catch {
    return false;
  }
}

function formatDurationBadge(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export interface NotebookPaneProps {
  tabId: string;
  filePath: string;
  initialName?: string;
  isScratchpad?: boolean;
  initialContent?: string;
  workspaceDir?: string | null;
  assetBaseUrl: string;
  theme: ThemeMode;
  fontSize: number;
  isActive: boolean;
  externalCheckTick?: number;
  scrollTargetHeadingId?: string | null;
  onHeadingsChange?: (items: HeadingItem[]) => void;
  runtimes: RuntimeProfile[];
  preferredPython: string | null;
  onChangePreferredPython: (executable: string) => void;
  onDirtyChange?: (tabId: string, isDirty: boolean) => void;
  onSavedAs?: (tabId: string, saved: SaveResult, language: string) => void;
  onOpenExportedContent?: (params: {
    kind: 'code' | 'markdown';
    language: string;
    name: string;
    content: string;
  }) => void;
}

export const NotebookPane: React.FC<NotebookPaneProps> = ({
  tabId,
  filePath,
  initialName,
  isScratchpad = false,
  initialContent = '',
  workspaceDir,
  assetBaseUrl,
  theme,
  fontSize,
  isActive,
  externalCheckTick = 0,
  scrollTargetHeadingId,
  onHeadingsChange,
  runtimes,
  preferredPython,
  onChangePreferredPython,
  onDirtyChange,
  onSavedAs,
  onOpenExportedContent,
}) => {
  // Stable kernel session ID for the lifetime of this mounted tab instance
  const sessionIdRef = useRef<string>(
    `nb-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`
  );
  const sessionId = sessionIdRef.current;

  const pythonRuntimes = useMemo(
    () => runtimes.filter((r) => r.language === 'python'),
    [runtimes]
  );

  const [selectedPython, setSelectedPython] = useState<string>(
    () =>
      (preferredPython &&
      pythonRuntimes.some((r) => r.executable === preferredPython)
        ? preferredPython
        : pythonRuntimes[0]?.executable) || ''
  );

  useEffect(() => {
    if (
      !selectedPython &&
      (preferredPython || pythonRuntimes[0]?.executable)
    ) {
      setSelectedPython(
        (preferredPython &&
        pythonRuntimes.some((r) => r.executable === preferredPython)
          ? preferredPython
          : pythonRuntimes[0]?.executable) || ''
      );
    }
  }, [preferredPython, pythonRuntimes, selectedPython]);

  const [notebook, setNotebook] = useState<NotebookDocument>(() =>
    createBlankNotebook()
  );
  const [savedSnapshot, setSavedSnapshot] = useState<string>('');
  const [docName, setDocName] = useState<string>(
    initialName || filePath.split(/[\\/]/).pop() || '未命名.ipynb'
  );
  const [parentSlashPath, setParentSlashPath] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(!isScratchpad);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState<number>(0);

  const [activeCellId, setActiveCellId] = useState<string | null>(null);
  const [focusSeq, setFocusSeq] = useState<number>(0);
  const [editingMarkdownIds, setEditingMarkdownIds] = useState<
    Record<string, boolean>
  >({});
  const [collapsedOutputIds, setCollapsedOutputIds] = useState<
    Record<string, boolean>
  >({});

  // Kernel lifecycle & execution state
  const [kernelInfo, setKernelInfo] = useState<NotebookKernelInfo | null>(null);
  const [kernelState, setKernelState] = useState<
    'stopped' | 'starting' | 'idle' | 'busy'
  >('stopped');
  const [kernelError, setKernelError] = useState<string | null>(null);
  const [runningCellId, setRunningCellId] = useState<string | null>(null);
  const [queuedCellIds, setQueuedCellIds] = useState<string[]>([]);

  // Variable Explorer state
  const [varsOpen, setVarsOpen] = useState<boolean>(false);
  const [varsLoading, setVarsLoading] = useState<boolean>(false);
  const [variables, setVariables] = useState<NotebookVariable[]>([]);

  // Save / export / lightbox UI state
  const [autoSave, setAutoSave] = useState<boolean>(loadNbAutoSave);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [toast, setToast] = useState<string | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState<boolean>(false);
  const [lightboxImg, setLightboxImg] = useState<string | null>(null);
  const [externalChangedOnDisk, setExternalChangedOnDisk] =
    useState<boolean>(false);

  const notebookRef = useRef<NotebookDocument>(notebook);
  notebookRef.current = notebook;
  const savedSnapshotRef = useRef<string>(savedSnapshot);
  savedSnapshotRef.current = savedSnapshot;
  const isDirtyRef = useRef<boolean>(false);
  const kernelInfoRef = useRef<NotebookKernelInfo | null>(kernelInfo);
  kernelInfoRef.current = kernelInfo;
  const execQueueRef = useRef<string[]>([]);
  const runningExecRef = useRef<{ execId: string; cellId: string } | null>(null);
  const execPromiseResolversRef = useRef<Map<string, (status: string) => void>>(
    new Map()
  );
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const cellDomMapRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const varsOpenRef = useRef<boolean>(varsOpen);
  varsOpenRef.current = varsOpen;

  const showToast = useCallback((msg: string, durationMs = 2400) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => setToast(null), durationMs);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      void notebookStopKernel(sessionId);
    };
  }, [sessionId]);

  // Close export menu on outside click / Escape
  useEffect(() => {
    if (!exportMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        exportMenuRef.current &&
        !exportMenuRef.current.contains(e.target as Node)
      ) {
        setExportMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [exportMenuOpen]);

  // Load .ipynb from disk or initialize scratchpad notebook
  useEffect(() => {
    let cancelled = false;
    if (isScratchpad) {
      const initialNb = initialContent.trim()
        ? (() => {
            try {
              return parseNotebookJson(initialContent);
            } catch {
              return createBlankNotebook(initialContent);
            }
          })()
        : createBlankNotebook();
      setNotebook(initialNb);
      setSavedSnapshot('');
      setDocName(initialName || '未命名.ipynb');
      setParentSlashPath(
        workspaceDir ? workspaceDir.replace(/\\/g, '/') : ''
      );
      setActiveCellId(initialNb.cells[0]?.id ?? null);
      setLoading(false);
      setLoadError(null);
      return;
    }

    setLoading(true);
    setLoadError(null);
    readMarkdownDocument(filePath)
      .then((loaded) => {
        if (cancelled) return;
        const parsed = parseNotebookJson(loaded.content);
        const canonical = serializeNotebookJson(parsed);
        setNotebook(parsed);
        setSavedSnapshot(canonical);
        setDocName(loaded.name);
        setParentSlashPath(loaded.parentSlashPath);
        setActiveCellId((prev) =>
          prev && parsed.cells.some((c) => c.id === prev)
            ? prev
            : (parsed.cells[0]?.id ?? null)
        );
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [filePath, initialContent, initialName, isScratchpad, reloadTick, workspaceDir]);

  const currentSerialized = useMemo(
    () => serializeNotebookJson(notebook),
    [notebook]
  );

  const isDirty = useMemo(() => {
    if (loading) return false;
    if (isScratchpad) {
      return notebook.cells.some(
        (c) => c.source.trim().length > 0 || c.outputs.length > 0
      );
    }
    return currentSerialized !== savedSnapshot;
  }, [currentSerialized, isScratchpad, loading, notebook.cells, savedSnapshot]);
  isDirtyRef.current = isDirty;

  // Real-time external disk sync for .ipynb notebooks
  const syncNotebookFromDisk = useCallback(async () => {
    if (isScratchpad) return;
    try {
      const loaded = await readMarkdownDocument(filePath);
      const parsed = parseNotebookJson(loaded.content);
      const canonical = serializeNotebookJson(parsed);
      if (canonical === savedSnapshotRef.current) return;
      if (!isDirtyRef.current) {
        setNotebook(parsed);
        setSavedSnapshot(canonical);
        setDocName(loaded.name);
        setParentSlashPath(loaded.parentSlashPath);
        setActiveCellId((prev) =>
          prev && parsed.cells.some((c) => c.id === prev)
            ? prev
            : (parsed.cells[0]?.id ?? null)
        );
        setExternalChangedOnDisk(false);
        showToast('已同步最新 .ipynb 修改');
      } else {
        setExternalChangedOnDisk(true);
      }
    } catch {
      // Ignore transient lock or partial JSON while external writer flushes
    }
  }, [filePath, isScratchpad, showToast]);

  const { markLocalSave } = useExternalFileWatch({
    filePath,
    enabled: !isScratchpad,
    isActive,
    externalCheckTick,
    debounceMs: 220,
    allowEmpty: false,
    onExternalChange: () => {
      void syncNotebookFromDisk();
    },
  });

  useEffect(() => {
    onDirtyChange?.(tabId, isDirty);
  }, [isDirty, onDirtyChange, tabId]);

  // Push Outline items (Markdown headings + Python classes/functions) to OutlineToc
  useEffect(() => {
    if (!onHeadingsChange) return;
    const timer = window.setTimeout(() => {
      onHeadingsChange(extractNotebookOutline(notebook.cells));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [notebook.cells, onHeadingsChange]);

  // Jump to cell when clicking an item in OutlineToc
  useEffect(() => {
    if (!scrollTargetHeadingId || !scrollTargetHeadingId.startsWith('nb-cell::')) {
      return;
    }
    const targetCellId = scrollTargetHeadingId.slice('nb-cell::'.length);
    setActiveCellId(targetCellId);
    const el = cellDomMapRef.current.get(targetCellId);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [scrollTargetHeadingId]);

  const effectiveWorkingDir = useMemo(() => {
    if (!isScratchpad && parentSlashPath) {
      return slashToWindowsPath(parentSlashPath);
    }
    return workspaceDir || null;
  }, [isScratchpad, parentSlashPath, workspaceDir]);

  const refreshVariables = useCallback(async () => {
    if (!kernelInfoRef.current) return;
    setVarsLoading(true);
    try {
      const list = await notebookInspectVariables(sessionId);
      setVariables(list);
    } catch {
      // ignore if busy
    } finally {
      setVarsLoading(false);
    }
  }, [sessionId]);

  // Subscribe to real-time kernel events from Rust
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    const handleEvent = (evt: NotebookKernelEvent) => {
      if (evt.sessionId !== sessionId) return;

      if (evt.eventType === 'started') {
        setKernelState('busy');
        if (evt.cellId) {
          setRunningCellId(evt.cellId);
          setNotebook((prev) => ({
            ...prev,
            cells: prev.cells.map((c) =>
              c.id === evt.cellId
                ? {
                    ...c,
                    execution_count: evt.executionCount ?? c.execution_count,
                    outputs: [],
                    lastDurationMs: null,
                  }
                : c
            ),
          }));
        }
      } else if (evt.eventType === 'output' && evt.cellId && evt.output) {
        const out = evt.output;
        setNotebook((prev) => ({
          ...prev,
          cells: prev.cells.map((c) =>
            c.id === evt.cellId
              ? { ...c, outputs: appendNotebookOutput(c.outputs, out) }
              : c
          ),
        }));
      } else if (evt.eventType === 'clear_output' && evt.cellId) {
        setNotebook((prev) => ({
          ...prev,
          cells: prev.cells.map((c) =>
            c.id === evt.cellId ? { ...c, outputs: [] } : c
          ),
        }));
      } else if (evt.eventType === 'done') {
        const eid = evt.execId || '';
        runningExecRef.current = null;
        setRunningCellId(null);
        setKernelState('idle');
        if (evt.cellId) {
          setNotebook((prev) => ({
            ...prev,
            cells: prev.cells.map((c) =>
              c.id === evt.cellId
                ? {
                    ...c,
                    execution_count: evt.executionCount ?? c.execution_count,
                    lastDurationMs: evt.durationMs ?? null,
                  }
                : c
            ),
          }));
        }
        const resolver = execPromiseResolversRef.current.get(eid);
        if (resolver) {
          execPromiseResolversRef.current.delete(eid);
          resolver(evt.status || 'ok');
        }
        if (varsOpenRef.current) {
          void refreshVariables();
        }
      } else if (evt.eventType === 'kernel_exited') {
        setKernelInfo(null);
        setKernelState('stopped');
        setRunningCellId(null);
        runningExecRef.current = null;
        execQueueRef.current = [];
        setQueuedCellIds([]);
        for (const [, resolve] of execPromiseResolversRef.current) {
          resolve('exited');
        }
        execPromiseResolversRef.current.clear();
      }
    };

    subscribeNotebookEvents(handleEvent)
      .then((fn) => {
        unlisten = fn;
      })
      .catch(console.error);

    return () => {
      unlisten?.();
    };
  }, [refreshVariables, sessionId]);

  const ensureKernelStarted = useCallback(
    async (pythonOverride?: string): Promise<NotebookKernelInfo> => {
      const targetPy = pythonOverride ?? selectedPython;
      if (
        kernelInfoRef.current &&
        (!targetPy ||
          kernelInfoRef.current.pythonExecutable.toLowerCase() ===
            targetPy.toLowerCase())
      ) {
        return kernelInfoRef.current;
      }
      setKernelState('starting');
      setKernelError(null);
      try {
        const info = await notebookStartKernel({
          sessionId,
          pythonExecutable: targetPy || null,
          workingDir: effectiveWorkingDir,
        });
        setKernelInfo(info);
        setKernelState('idle');
        return info;
      } catch (err) {
        setKernelState('stopped');
        setKernelError(String(err));
        throw err;
      }
    },
    [effectiveWorkingDir, selectedPython, sessionId]
  );

  const runSingleCellAwait = useCallback(
    async (cellId: string): Promise<string> => {
      const cell = notebookRef.current.cells.find((c) => c.id === cellId);
      if (!cell || cell.cell_type !== 'code') return 'skipped';

      await ensureKernelStarted();

      setRunningCellId(cellId);
      setKernelState('busy');
      setKernelError(null);

      // Clear previous outputs immediately for responsive feedback
      setNotebook((prev) => ({
        ...prev,
        cells: prev.cells.map((c) =>
          c.id === cellId ? { ...c, outputs: [], lastDurationMs: null } : c
        ),
      }));

      const execId = await notebookExecuteCell({
        sessionId,
        cellId,
        code: cell.source,
      });

      if (!isTauriRuntime()) {
        setRunningCellId(null);
        setKernelState('idle');
        return 'ok';
      }

      runningExecRef.current = { execId, cellId };
      return new Promise<string>((resolve) => {
        execPromiseResolversRef.current.set(execId, resolve);
      });
    },
    [ensureKernelStarted, sessionId]
  );

  const drainExecQueue = useCallback(async () => {
    if (runningExecRef.current) return;
    while (execQueueRef.current.length > 0) {
      const nextId = execQueueRef.current.shift()!;
      setQueuedCellIds([...execQueueRef.current]);
      try {
        const status = await runSingleCellAwait(nextId);
        // Stop remaining queued cells on error or kernel exit (standard Jupyter Run All behavior)
        if (status === 'error' || status === 'exited') {
          execQueueRef.current = [];
          setQueuedCellIds([]);
          break;
        }
      } catch (err) {
        setKernelError(String(err));
        execQueueRef.current = [];
        setQueuedCellIds([]);
        break;
      }
    }
  }, [runSingleCellAwait]);

  const enqueueCells = useCallback(
    (cellIds: string[]) => {
      const codeIds = cellIds.filter((id) => {
        const c = notebookRef.current.cells.find((cell) => cell.id === id);
        return c?.cell_type === 'code';
      });
      if (codeIds.length === 0) return;
      for (const id of codeIds) {
        if (!execQueueRef.current.includes(id)) {
          execQueueRef.current.push(id);
        }
      }
      setQueuedCellIds([...execQueueRef.current]);
      void drainExecQueue();
    },
    [drainExecQueue]
  );

  const handleInterrupt = useCallback(async () => {
    execQueueRef.current = [];
    setQueuedCellIds([]);
    try {
      await notebookInterruptKernel(sessionId);
      showToast('已发送中断信号 (KeyboardInterrupt)');
    } catch (err) {
      setKernelError(String(err));
    }
  }, [sessionId, showToast]);

  const handleRestartKernel = useCallback(
    async (pythonOverride?: string) => {
      execQueueRef.current = [];
      setQueuedCellIds([]);
      runningExecRef.current = null;
      setRunningCellId(null);
      setKernelState('starting');
      setKernelError(null);
      try {
        const info = await notebookRestartKernel({
          sessionId,
          pythonExecutable: (pythonOverride ?? selectedPython) || null,
          workingDir: effectiveWorkingDir,
        });
        setKernelInfo(info);
        setKernelState('idle');
        setVariables([]);
        showToast(`内核已重启（Python ${info.pythonVersion}）`);
      } catch (err) {
        setKernelState('stopped');
        setKernelError(String(err));
      }
    },
    [effectiveWorkingDir, selectedPython, sessionId, showToast]
  );

  const handleSwitchPython = useCallback(
    (nextExe: string) => {
      setSelectedPython(nextExe);
      onChangePreferredPython(nextExe);
      if (kernelInfoRef.current) {
        void handleRestartKernel(nextExe);
      }
    },
    [handleRestartKernel, onChangePreferredPython]
  );

  // Cell mutation helpers
  const updateCellSource = useCallback((cellId: string, source: string) => {
    setNotebook((prev) => ({
      ...prev,
      cells: prev.cells.map((c) => (c.id === cellId ? { ...c, source } : c)),
    }));
  }, []);

  const insertCell = useCallback(
    (
      index: number,
      cellType: NotebookCellType,
      focusNew = true
    ): NotebookCell => {
      const created = createNotebookCell(cellType, '');
      setNotebook((prev) => {
        const next = prev.cells.slice();
        const clamped = Math.max(0, Math.min(index, next.length));
        next.splice(clamped, 0, created);
        return { ...prev, cells: next };
      });
      if (focusNew) {
        setActiveCellId(created.id);
        setFocusSeq((s) => s + 1);
        if (cellType === 'markdown') {
          setEditingMarkdownIds((prev) => ({ ...prev, [created.id]: true }));
        }
      }
      return created;
    },
    []
  );

  const deleteCell = useCallback((cellId: string) => {
    setNotebook((prev) => {
      if (prev.cells.length <= 1) {
        const fresh = createNotebookCell('code', '');
        setActiveCellId(fresh.id);
        return { ...prev, cells: [fresh] };
      }
      const idx = prev.cells.findIndex((c) => c.id === cellId);
      const next = prev.cells.filter((c) => c.id !== cellId);
      const fallback = next[Math.min(idx, next.length - 1)];
      setActiveCellId((cur) => (cur === cellId ? (fallback?.id ?? null) : cur));
      return { ...prev, cells: next };
    });
  }, []);

  const moveCell = useCallback((cellId: string, direction: -1 | 1) => {
    setNotebook((prev) => {
      const idx = prev.cells.findIndex((c) => c.id === cellId);
      const target = idx + direction;
      if (idx < 0 || target < 0 || target >= prev.cells.length) return prev;
      const next = prev.cells.slice();
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return { ...prev, cells: next };
    });
  }, []);

  const toggleCellType = useCallback((cellId: string) => {
    setNotebook((prev) => ({
      ...prev,
      cells: prev.cells.map((c) => {
        if (c.id !== cellId) return c;
        const nextType: NotebookCellType =
          c.cell_type === 'code' ? 'markdown' : 'code';
        if (nextType === 'markdown') {
          setEditingMarkdownIds((m) => ({ ...m, [cellId]: true }));
        }
        return {
          ...c,
          cell_type: nextType,
          outputs: nextType === 'code' ? c.outputs : [],
          execution_count: nextType === 'code' ? c.execution_count : null,
        };
      }),
    }));
  }, []);

  const clearCellOutput = useCallback((cellId: string) => {
    setNotebook((prev) => ({
      ...prev,
      cells: prev.cells.map((c) =>
        c.id === cellId
          ? { ...c, outputs: [], execution_count: null, lastDurationMs: null }
          : c
      ),
    }));
  }, []);

  const clearAllOutputs = useCallback(() => {
    setNotebook((prev) => ({
      ...prev,
      cells: prev.cells.map((c) => ({
        ...c,
        outputs: [],
        execution_count: null,
        lastDurationMs: null,
      })),
    }));
    showToast('已清空所有单元格输出');
  }, [showToast]);

  const handleRunCellAction = useCallback(
    (cellId: string, mode: 'stay' | 'advance' | 'insert-below') => {
      const cells = notebookRef.current.cells;
      const idx = cells.findIndex((c) => c.id === cellId);
      if (idx === -1) return;
      const cell = cells[idx];

      if (cell.cell_type === 'markdown') {
        setEditingMarkdownIds((prev) => ({ ...prev, [cellId]: false }));
      } else {
        enqueueCells([cellId]);
      }

      if (mode === 'insert-below') {
        insertCell(idx + 1, 'code', true);
      } else if (mode === 'advance') {
        const nextCell = cells[idx + 1];
        if (nextCell) {
          setActiveCellId(nextCell.id);
          setFocusSeq((s) => s + 1);
        } else {
          insertCell(idx + 1, 'code', true);
        }
      }
    },
    [enqueueCells, insertCell]
  );

  // Save .ipynb to disk (native Save-As for scratchpads)
  const handleSave = useCallback(
    async (silent = false) => {
      if (isSaving) return;
      const serialized = serializeNotebookJson(notebookRef.current);
      let targetPath = filePath;

      if (isScratchpad) {
        if (silent) return;
        const suggestedName = docName.toLowerCase().endsWith('.ipynb')
          ? docName
          : `${docName}.ipynb`;
        const picked = await pickSaveDocument(
          workspaceDir ?? null,
          suggestedName
        );
        if (!picked) return;
        targetPath = picked.toLowerCase().endsWith('.ipynb')
          ? picked
          : `${picked}.ipynb`;
      }

      setIsSaving(true);
      try {
        const saved = await saveTextDocument(targetPath, serialized);
        markLocalSave({ modifiedMs: saved.modifiedMs, sizeBytes: saved.sizeBytes });
        setSavedSnapshot(serialized);
        setDocName(saved.name);
        setExternalChangedOnDisk(false);
        if (isScratchpad && onSavedAs) {
          onSavedAs(tabId, saved, 'notebook');
        }
        if (!silent) {
          showToast('已保存 .ipynb 文件');
        }
      } catch (err) {
        setKernelError(`保存 Notebook 失败：${String(err)}`);
      } finally {
        setIsSaving(false);
      }
    },
    [
      docName,
      filePath,
      isSaving,
      isScratchpad,
      markLocalSave,
      onSavedAs,
      showToast,
      tabId,
      workspaceDir,
    ]
  );

  // Debounced auto-save for persisted .ipynb files
  useEffect(() => {
    if (!autoSave || isScratchpad || !isDirty || loading) return;
    const timer = window.setTimeout(() => {
      void handleSave(true);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [autoSave, handleSave, isDirty, isScratchpad, loading]);

  // Global Ctrl+S when this Notebook tab is active
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, isActive]);

  const handleExportAs = useCallback(
    (format: 'python' | 'markdown') => {
      setExportMenuOpen(false);
      const base = docName.replace(/\.ipynb$/i, '') || 'notebook';
      if (format === 'python') {
        const content = exportNotebookToPythonScript(notebookRef.current);
        onOpenExportedContent?.({
          kind: 'code',
          language: 'python',
          name: `${base}.py`,
          content,
        });
        showToast(`已生成 Python 脚本：${base}.py`);
      } else {
        const content = exportNotebookToMarkdown(notebookRef.current);
        onOpenExportedContent?.({
          kind: 'markdown',
          language: 'markdown',
          name: `${base}.md`,
          content,
        });
        showToast(`已生成 Markdown 文档：${base}.md`);
      }
    },
    [docName, onOpenExportedContent, showToast]
  );

  const kernelStatusBadge = useMemo(() => {
    if (kernelState === 'starting') {
      return {
        dot: 'bg-amber-400 animate-pulse',
        text: '正在启动内核...',
        tone: 'text-amber-700 dark:text-amber-300 border-amber-500/35 bg-amber-500/10',
      };
    }
    if (kernelState === 'busy') {
      return {
        dot: 'bg-amber-500 animate-ping',
        text: `运行中${kernelInfo ? ` · Py ${kernelInfo.pythonVersion}` : ''}`,
        tone: 'text-amber-700 dark:text-amber-300 border-amber-500/40 bg-amber-500/12',
      };
    }
    if (kernelState === 'idle' && kernelInfo) {
      return {
        dot: 'bg-emerald-500',
        text: `Python ${kernelInfo.pythonVersion} · 就绪`,
        tone: 'text-emerald-700 dark:text-emerald-300 border-emerald-500/35 bg-emerald-500/10',
      };
    }
    return {
      dot: 'bg-slate-400',
      text: '内核待命（运行时自动启动）',
      tone: 'border-[var(--dp-border-strong)] bg-[var(--dp-surface)] text-[var(--dp-text-secondary)]',
    };
  }, [kernelInfo, kernelState]);

  if (loading) {
    return (
      <div
        className="h-full w-full flex items-center justify-center gap-2 text-xs"
        style={{ color: 'var(--dp-text-muted)' }}
      >
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>正在解析 Jupyter Notebook...</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="h-full w-full flex flex-col items-center justify-center p-8 text-center space-y-3">
        <AlertTriangle className="w-8 h-8 text-rose-500" />
        <div className="text-sm font-bold">无法打开此 Notebook 文件</div>
        <p className="text-xs max-w-md" style={{ color: 'var(--dp-text-muted)' }}>
          {loadError}
        </p>
        <button
          type="button"
          onClick={() => setReloadTick((t) => t + 1)}
          className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700"
        >
          重试读取
        </button>
      </div>
    );
  }

  const codeCellCount = notebook.cells.filter((c) => c.cell_type === 'code').length;

  return (
    <div
      data-notebook-pane="true"
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--dp-bg)' }}
    >
      {/* Sticky Top Notebook Toolbar */}
      <div
        data-nb-toolbar="true"
        className="px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs shrink-0 select-none z-20"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
        }}
      >
        {/* Left: Notebook title + cell actions */}
        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
          <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/35 shrink-0">
            IPYNB
          </span>
          <span
            className="font-semibold truncate max-w-[180px]"
            title={isScratchpad ? '尚未保存的临时 Notebook' : filePath}
          >
            {docName}
          </span>
          {isDirty && (
            <span
              data-nb-dirty-badge="true"
              className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10.5px] font-semibold"
            >
              ● 未保存
            </span>
          )}
          <span
            className="hidden xl:inline text-[11px]"
            style={{ color: 'var(--dp-text-muted)' }}
          >
            {notebook.cells.length} 单元格
          </span>

          <div
            className="h-4 w-px mx-0.5"
            style={{ backgroundColor: 'var(--dp-border-strong)' }}
          />

          <button
            type="button"
            data-nb-add-code="true"
            onClick={() => {
              const idx = activeCellId
                ? notebook.cells.findIndex((c) => c.id === activeCellId) + 1
                : notebook.cells.length;
              insertCell(idx, 'code', true);
            }}
            title="在当前单元格下方插入 Python 代码单元格"
            className="flex items-center gap-1 px-2 py-1 rounded-md border font-medium hover:border-blue-500 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            <Plus className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            <span>代码</span>
          </button>

          <button
            type="button"
            data-nb-add-md="true"
            onClick={() => {
              const idx = activeCellId
                ? notebook.cells.findIndex((c) => c.id === activeCellId) + 1
                : notebook.cells.length;
              insertCell(idx, 'markdown', true);
            }}
            title="在当前单元格下方插入 Markdown 笔记单元格"
            className="flex items-center gap-1 px-2 py-1 rounded-md border font-medium hover:border-blue-500 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            <Plus className="w-3.5 h-3.5 text-blue-600 dark:text-sky-400" />
            <span>Markdown</span>
          </button>

          <button
            type="button"
            data-nb-run-all="true"
            disabled={codeCellCount === 0}
            onClick={() =>
              enqueueCells(
                notebook.cells
                  .filter((c) => c.cell_type === 'code')
                  .map((c) => c.id)
              )
            }
            title="按顺序运行全部代码单元格"
            className="flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white font-semibold transition"
          >
            <PlayCircle className="w-3.5 h-3.5" />
            <span>全部运行</span>
          </button>

          {kernelState === 'busy' && (
            <button
              type="button"
              data-nb-interrupt="true"
              onClick={() => void handleInterrupt()}
              title="中断当前正在运行的代码单元格（保留内存变量）"
              className="flex items-center gap-1 px-2 py-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white font-semibold transition"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>中断</span>
            </button>
          )}

          <button
            type="button"
            data-nb-restart="true"
            onClick={() => void handleRestartKernel()}
            title="重启 Python 内核（清空所有内存变量并重新初始化环境）"
            className="flex items-center gap-1 px-2 py-1 rounded-md border hover:opacity-85 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text-secondary)',
            }}
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span className="hidden md:inline">重启内核</span>
          </button>

          <button
            type="button"
            data-nb-clear-all="true"
            onClick={clearAllOutputs}
            title="清空所有单元格的输出"
            className="p-1.5 rounded-md border hover:opacity-85 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text-secondary)',
            }}
          >
            <Eraser className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Right: Kernel status, Python env selector, Variables, Save, Export */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {toast && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold text-[11px]">
              <Check className="w-3 h-3" />
              <span>{toast}</span>
            </span>
          )}

          {/* Python Environment Picker */}
          {pythonRuntimes.length > 0 && (
            <div
              className="flex items-center gap-1 px-1.5 py-0.5 rounded-md border"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
              }}
              title="切换 Notebook 使用的 Python 环境（切换后将自动重启内核）"
            >
              <Cpu className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <select
                aria-label="选择 Notebook Python 环境"
                value={selectedPython}
                onChange={(e) => handleSwitchPython(e.target.value)}
                className="bg-transparent outline-none text-[11px] font-medium max-w-[165px] cursor-pointer"
                style={{ color: 'var(--dp-text)' }}
              >
                {pythonRuntimes.map((rt) => (
                  <option
                    key={rt.executable}
                    value={rt.executable}
                    style={{ color: '#0f172a', backgroundColor: '#ffffff' }}
                  >
                    {rt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Kernel status pill */}
          <button
            type="button"
            data-nb-kernel-status={kernelState}
            onClick={() => {
              if (kernelState === 'stopped') {
                void ensureKernelStarted();
              }
            }}
            title={
              kernelInfo
                ? `内核进程 PID: ${kernelInfo.pid}\n解释器: ${kernelInfo.pythonExecutable}\n工作目录: ${kernelInfo.workingDir}`
                : '点击立即预热启动 Python 内核'
            }
            className={`hidden sm:inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium transition ${kernelStatusBadge.tone}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${kernelStatusBadge.dot}`} />
            <span>{kernelStatusBadge.text}</span>
          </button>

          {/* Variable Explorer toggle */}
          <button
            type="button"
            data-nb-vars-btn="true"
            onClick={() => {
              const next = !varsOpen;
              setVarsOpen(next);
              if (next) void refreshVariables();
            }}
            title="查看当前 Python 内核内存中的变量、数组形状与预览"
            className="flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition"
            style={{
              backgroundColor: varsOpen
                ? 'var(--dp-accent-soft)'
                : 'var(--dp-surface)',
              borderColor: varsOpen
                ? 'var(--dp-accent)'
                : 'var(--dp-border-strong)',
              color: varsOpen ? 'var(--dp-accent)' : 'var(--dp-text-secondary)',
            }}
          >
            <Table2 className="w-3.5 h-3.5" />
            <span>变量</span>
          </button>

          {/* Save */}
          <button
            type="button"
            data-nb-save-btn="true"
            disabled={isSaving}
            onClick={() => void handleSave(false)}
            title={isScratchpad ? '另存为 .ipynb 文件 (Ctrl+S)' : '保存 .ipynb 文件 (Ctrl+S)'}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-md font-semibold text-[11.5px] transition ${
              isDirty
                ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-sm'
                : 'border hover:opacity-85'
            }`}
            style={
              isDirty
                ? undefined
                : {
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border-strong)',
                    color: 'var(--dp-text-secondary)',
                  }
            }
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isScratchpad ? '另存为' : '保存'}</span>
          </button>

          {!isScratchpad && (
            <button
              type="button"
              onClick={() => {
                setAutoSave((prev) => {
                  const next = !prev;
                  try {
                    localStorage.setItem(NB_AUTOSAVE_KEY, String(next));
                  } catch {
                    // ignore
                  }
                  return next;
                });
              }}
              title="开启后停止编辑 1.5 秒自动保存 .ipynb"
              className="hidden 2xl:inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition"
              style={{
                backgroundColor: autoSave
                  ? 'rgba(16, 185, 129, 0.12)'
                  : 'var(--dp-surface)',
                borderColor: autoSave
                  ? 'rgba(16, 185, 129, 0.4)'
                  : 'var(--dp-border-strong)',
                color: autoSave ? '#059669' : 'var(--dp-text-muted)',
              }}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  autoSave ? 'bg-emerald-500' : 'bg-slate-400'
                }`}
              />
              <span>自动保存</span>
            </button>
          )}

          {/* Export dropdown */}
          {onOpenExportedContent && (
            <div ref={exportMenuRef} className="relative">
              <button
                type="button"
                data-nb-export-btn="true"
                onClick={() => setExportMenuOpen((v) => !v)}
                title="导出为 .py 脚本或 Markdown 文档"
                className="p-1.5 rounded-md border hover:opacity-85 transition"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                  color: 'var(--dp-text-secondary)',
                }}
              >
                <Download className="w-3.5 h-3.5" />
              </button>
              {exportMenuOpen && (
                <div
                  className="absolute right-0 top-full mt-1.5 w-48 rounded-xl border shadow-xl p-1 z-40 text-xs space-y-0.5"
                  style={{
                    backgroundColor: 'var(--dp-elevated)',
                    borderColor: 'var(--dp-border-strong)',
                  }}
                >
                  <button
                    type="button"
                    data-nb-export-py="true"
                    onClick={() => handleExportAs('python')}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <FileCode2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>导出为 Python (.py)</span>
                  </button>
                  <button
                    type="button"
                    data-nb-export-md="true"
                    onClick={() => handleExportAs('markdown')}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <FileText className="w-3.5 h-3.5 text-blue-600 dark:text-sky-400" />
                    <span>导出为 Markdown (.md)</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Kernel error banner */}
      {kernelError && (
        <div className="px-3 py-1.5 border-b bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-2 shrink-0">
          <span className="truncate">{kernelError}</span>
          <button
            type="button"
            onClick={() => setKernelError(null)}
            className="underline shrink-0"
          >
            关闭
          </button>
        </div>
      )}

      {/* Collapsible Live Variable Explorer */}
      {varsOpen && (
        <div
          data-nb-vars-panel="true"
          className="border-b px-3 py-2 shrink-0 max-h-52 overflow-auto text-xs"
          style={{
            backgroundColor: 'var(--dp-surface)',
            borderColor: 'var(--dp-border)',
          }}
        >
          <div className="flex items-center justify-between mb-1.5">
            <span className="font-bold flex items-center gap-1.5">
              <Table2 className="w-3.5 h-3.5" style={{ color: 'var(--dp-accent)' }} />
              <span>内存变量查看器（{variables.length} 项）</span>
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void refreshVariables()}
                disabled={varsLoading || !kernelInfo}
                className="flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] hover:opacity-85 disabled:opacity-40"
                style={{ borderColor: 'var(--dp-border-strong)' }}
              >
                <RefreshCw
                  className={`w-3 h-3 ${varsLoading ? 'animate-spin' : ''}`}
                />
                <span>刷新</span>
              </button>
              <button
                type="button"
                onClick={() => setVarsOpen(false)}
                className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
                aria-label="关闭变量查看器"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {!kernelInfo ? (
            <div className="py-2 text-[11.5px]" style={{ color: 'var(--dp-text-muted)' }}>
              内核尚未启动。运行任意代码单元格后，即可在此实时查看变量、NumPy 数组与 PyTorch 张量维度。
            </div>
          ) : variables.length === 0 ? (
            <div className="py-2 text-[11.5px]" style={{ color: 'var(--dp-text-muted)' }}>
              当前命名空间暂无自定义变量。
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-[11.5px] font-mono">
              <thead>
                <tr
                  className="border-b"
                  style={{
                    borderColor: 'var(--dp-border)',
                    color: 'var(--dp-text-muted)',
                  }}
                >
                  <th className="py-1 pr-3 font-semibold">变量名</th>
                  <th className="py-1 pr-3 font-semibold">类型</th>
                  <th className="py-1 pr-3 font-semibold">形状 / 长度</th>
                  <th className="py-1 font-semibold">值预览</th>
                </tr>
              </thead>
              <tbody>
                {variables.map((v) => (
                  <tr
                    key={v.name}
                    className="border-b last:border-b-0"
                    style={{ borderColor: 'var(--dp-border)' }}
                  >
                    <td
                      className="py-1 pr-3 font-semibold"
                      style={{ color: 'var(--dp-accent)' }}
                    >
                      {v.name}
                    </td>
                    <td className="py-1 pr-3 opacity-80">{v.typeName}</td>
                    <td className="py-1 pr-3 text-emerald-600 dark:text-emerald-400">
                      {v.shape || '—'}
                    </td>
                    <td className="py-1 truncate max-w-[380px] opacity-85">
                      {v.preview}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {externalChangedOnDisk && (
        <div
          data-nb-external-banner="true"
          className="px-4 py-1.5 border-b text-[11.5px] flex items-center justify-between gap-2 shrink-0 bg-amber-500/12 border-amber-500/35 text-amber-800 dark:text-amber-200"
        >
          <span>检测到外部已修改磁盘上的 .ipynb 文件，当前有未保存的编辑。</span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setExternalChangedOnDisk(false);
                setReloadTick((t) => t + 1);
                showToast('已从磁盘重新加载 Notebook');
              }}
              className="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-700 text-white font-semibold text-[11px]"
            >
              重新加载最新内容
            </button>
            <button
              type="button"
              onClick={() => setExternalChangedOnDisk(false)}
              className="px-2 py-0.5 rounded border border-amber-500/40 hover:bg-amber-500/15 text-[11px]"
            >
              保留当前编辑
            </button>
          </div>
        </div>
      )}

      {/* Main Scrollable Notebook Canvas */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-5 pb-36">
        <div className="max-w-5xl mx-auto space-y-2">
          {notebook.cells.map((cell, index) => {
            const isSelected = activeCellId === cell.id;
            const isRunning = runningCellId === cell.id;
            const isQueued = queuedCellIds.includes(cell.id);
            const isCode = cell.cell_type === 'code';
            const isMdEditing =
              !isCode &&
              (Boolean(editingMarkdownIds[cell.id]) || !cell.source.trim());
            const isOutputCollapsed = Boolean(collapsedOutputIds[cell.id]);

            return (
              <React.Fragment key={cell.id}>
                <div
                  ref={(el) => {
                    if (el) cellDomMapRef.current.set(cell.id, el);
                    else cellDomMapRef.current.delete(cell.id);
                  }}
                  data-nb-cell-id={cell.id}
                  data-nb-cell-type={cell.cell_type}
                  onMouseDown={() => setActiveCellId(cell.id)}
                  className="group relative rounded-xl border transition-shadow"
                  style={{
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: isSelected
                      ? 'var(--dp-accent)'
                      : 'var(--dp-border)',
                    boxShadow: isSelected
                      ? '0 0 0 1px var(--dp-accent), 0 4px 16px rgba(15, 23, 42, 0.06)'
                      : undefined,
                  }}
                >
                  {/* Cell Top Mini Action Bar */}
                  <div
                    className={`px-2.5 py-1 border-b flex items-center justify-between gap-2 text-[11px] rounded-t-xl transition ${
                      isSelected
                        ? 'opacity-100'
                        : 'opacity-75 group-hover:opacity-100'
                    }`}
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border)',
                    }}
                  >
                    <div className="flex items-center gap-2">
                      {isCode ? (
                        <button
                          type="button"
                          data-nb-run-cell={cell.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isRunning) {
                              void handleInterrupt();
                            } else {
                              handleRunCellAction(cell.id, 'stay');
                            }
                          }}
                          title={
                            isRunning
                              ? '停止当前单元格'
                              : '运行此单元格 (Shift+Enter 运行并向下 / Ctrl+Enter 原地运行)'
                          }
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold transition ${
                            isRunning
                              ? 'bg-rose-600 text-white hover:bg-rose-700'
                              : 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-600 hover:text-white'
                          }`}
                        >
                          {isRunning ? (
                            <>
                              <Loader2 className="w-3 h-3 animate-spin" />
                              <span>停止</span>
                            </>
                          ) : (
                            <>
                              <Play className="w-3 h-3 fill-current" />
                              <span>运行</span>
                            </>
                          )}
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-nb-toggle-md-edit={cell.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditingMarkdownIds((prev) => ({
                              ...prev,
                              [cell.id]: !isMdEditing,
                            }));
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold bg-blue-500/12 text-blue-700 dark:text-sky-300 hover:bg-blue-600 hover:text-white transition"
                        >
                          {isMdEditing ? (
                            <>
                              <Check className="w-3 h-3" />
                              <span>渲染预览</span>
                            </>
                          ) : (
                            <>
                              <Pencil className="w-3 h-3" />
                              <span>编辑 Markdown</span>
                            </>
                          )}
                        </button>
                      )}

                      <span
                        className="font-mono text-[10.5px]"
                        style={{ color: 'var(--dp-text-muted)' }}
                      >
                        {isCode
                          ? isRunning
                            ? 'In [*]'
                            : isQueued
                              ? 'In [排队]'
                              : `In [${cell.execution_count ?? ' '}]`
                          : 'Markdown'}
                      </span>

                      {isCode && cell.lastDurationMs !== null && cell.lastDurationMs !== undefined && (
                        <span className="text-[10.5px] font-mono text-emerald-600 dark:text-emerald-400">
                          ✓ {formatDurationBadge(cell.lastDurationMs)}
                        </span>
                      )}
                    </div>

                    {/* Right Cell Controls */}
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => moveCell(cell.id, -1)}
                        disabled={index === 0}
                        title="上移单元格"
                        className="p-1 rounded hover:bg-black/8 dark:hover:bg-white/10 disabled:opacity-30"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveCell(cell.id, 1)}
                        disabled={index === notebook.cells.length - 1}
                        title="下移单元格"
                        className="p-1 rounded hover:bg-black/8 dark:hover:bg-white/10 disabled:opacity-30"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleCellType(cell.id)}
                        title={
                          isCode
                            ? '转为 Markdown 笔记单元格'
                            : '转为 Python 代码单元格'
                        }
                        className="p-1 rounded hover:bg-black/8 dark:hover:bg-white/10"
                      >
                        {isCode ? (
                          <FileText className="w-3.5 h-3.5" />
                        ) : (
                          <Code2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(cell.source);
                          showToast('已复制单元格内容');
                        }}
                        title="复制单元格源码"
                        className="p-1 rounded hover:bg-black/8 dark:hover:bg-white/10"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      {isCode && cell.outputs.length > 0 && (
                        <button
                          type="button"
                          onClick={() => clearCellOutput(cell.id)}
                          title="清空此单元格输出"
                          className="p-1 rounded hover:bg-black/8 dark:hover:bg-white/10"
                        >
                          <Eraser className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        data-nb-delete-cell={cell.id}
                        onClick={() => deleteCell(cell.id)}
                        title="删除此单元格"
                        className="p-1 rounded hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Cell Body */}
                  {isCode || isMdEditing ? (
                    <div className="px-1 py-0.5">
                      <Suspense
                        fallback={
                          <textarea
                            value={cell.source}
                            onChange={(e) =>
                              updateCellSource(cell.id, e.target.value)
                            }
                            className="w-full min-h-[56px] p-2 bg-transparent font-mono text-xs outline-none resize-y"
                          />
                        }
                      >
                        <LazyNotebookCellEditor
                          value={cell.source}
                          cellType={cell.cell_type}
                          theme={theme}
                          fontSize={fontSize}
                          autoFocus={isSelected}
                          focusSeq={isSelected ? focusSeq : 0}
                          onChange={(nextVal) =>
                            updateCellSource(cell.id, nextVal)
                          }
                          onFocus={() => setActiveCellId(cell.id)}
                          onRunAndAdvance={() =>
                            handleRunCellAction(cell.id, 'advance')
                          }
                          onRunInPlace={() =>
                            handleRunCellAction(cell.id, 'stay')
                          }
                          onRunAndInsertBelow={() =>
                            handleRunCellAction(cell.id, 'insert-below')
                          }
                          onSaveShortcut={() => void handleSave(false)}
                        />
                      </Suspense>
                    </div>
                  ) : (
                    <div
                      data-nb-md-preview={cell.id}
                      onDoubleClick={() =>
                        setEditingMarkdownIds((prev) => ({
                          ...prev,
                          [cell.id]: true,
                        }))
                      }
                      title="双击编辑此 Markdown 单元格"
                      className="dp-markdown-body px-4 py-3 cursor-text"
                      style={{ fontSize: `${fontSize}px` }}
                      dangerouslySetInnerHTML={{
                        __html: renderMarkdownToHtml(
                          cell.source,
                          parentSlashPath,
                          assetBaseUrl
                        ).html,
                      }}
                    />
                  )}

                  {/* Code Cell Output Region */}
                  {isCode && cell.outputs.length > 0 && (
                    <div
                      className="border-t px-3 py-2.5 rounded-b-xl"
                      style={{
                        borderColor: 'var(--dp-border)',
                        backgroundColor: 'var(--dp-bg)',
                      }}
                    >
                      <div className="flex items-center justify-between mb-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedOutputIds((prev) => ({
                              ...prev,
                              [cell.id]: !isOutputCollapsed,
                            }))
                          }
                          className="inline-flex items-center gap-1 text-[10.5px] font-mono font-medium hover:underline"
                          style={{ color: 'var(--dp-text-muted)' }}
                        >
                          {isOutputCollapsed ? (
                            <ChevronRight className="w-3 h-3" />
                          ) : (
                            <ChevronDown className="w-3 h-3" />
                          )}
                          <span>
                            {cell.execution_count
                              ? `Out [${cell.execution_count}]`
                              : '输出'}
                            {isOutputCollapsed
                              ? `（已折叠 ${cell.outputs.length} 项）`
                              : ''}
                          </span>
                        </button>
                      </div>
                      {!isOutputCollapsed && (
                        <NotebookCellOutput
                          outputs={cell.outputs}
                          parentSlashPath={parentSlashPath}
                          assetBaseUrl={assetBaseUrl}
                          onZoomImage={setLightboxImg}
                        />
                      )}
                    </div>
                  )}
                </div>

                {/* Subtle Between-Cell Insert Divider */}
                <div className="group/add h-4 flex items-center justify-center relative">
                  <div
                    className="w-full h-px opacity-0 group-hover/add:opacity-100 transition"
                    style={{ backgroundColor: 'var(--dp-border-strong)' }}
                  />
                  <div className="absolute flex items-center gap-1.5 opacity-0 group-hover/add:opacity-100 transition">
                    <button
                      type="button"
                      onClick={() => insertCell(index + 1, 'code', true)}
                      className="px-2 py-0.5 rounded-full border text-[10.5px] font-medium shadow-xs hover:border-blue-500 transition flex items-center gap-1"
                      style={{
                        backgroundColor: 'var(--dp-elevated)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text-secondary)',
                      }}
                    >
                      <Plus className="w-3 h-3 text-emerald-500" />
                      <span>代码</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => insertCell(index + 1, 'markdown', true)}
                      className="px-2 py-0.5 rounded-full border text-[10.5px] font-medium shadow-xs hover:border-blue-500 transition flex items-center gap-1"
                      style={{
                        backgroundColor: 'var(--dp-elevated)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text-secondary)',
                      }}
                    >
                      <Plus className="w-3 h-3 text-blue-500" />
                      <span>Markdown</span>
                    </button>
                  </div>
                </div>
              </React.Fragment>
            );
          })}

          {/* Bottom Quick Append Bar */}
          <div className="pt-2 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => insertCell(notebook.cells.length, 'code', true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-dashed text-xs font-medium hover:border-emerald-500 hover:text-emerald-600 dark:hover:text-emerald-400 transition"
              style={{
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新增代码单元格</span>
            </button>
            <button
              type="button"
              onClick={() =>
                insertCell(notebook.cells.length, 'markdown', true)
              }
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-dashed text-xs font-medium hover:border-blue-500 hover:text-blue-600 dark:hover:text-sky-400 transition"
              style={{
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新增 Markdown 单元格</span>
            </button>
          </div>
        </div>
      </div>

      {/* Output Figure Lightbox */}
      {lightboxImg && (
        <div
          onClick={() => setLightboxImg(null)}
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-w-[92vw] max-h-[90vh] bg-white rounded-xl p-3 shadow-2xl"
          >
            <img
              src={lightboxImg}
              alt="Notebook Figure Zoom"
              className="max-w-[88vw] max-h-[82vh] object-contain block"
            />
            <button
              type="button"
              onClick={() => setLightboxImg(null)}
              aria-label="关闭大图预览"
              className="absolute -top-3 -right-3 w-7 h-7 rounded-full bg-slate-900 text-white flex items-center justify-center shadow-lg hover:bg-slate-700"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default NotebookPane;
