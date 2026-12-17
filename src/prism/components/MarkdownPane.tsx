import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { listen } from '@tauri-apps/api/event';
import { open as shellOpen } from '@tauri-apps/plugin-shell';
import {
  ArrowUp,
  Bold,
  Check,
  ChevronDown,
  ChevronUp,
  Code,
  Columns2,
  Copy,
  Eye,
  FileCode2,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  Link2,
  Link2Off,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Pencil,
  Printer,
  Quote,
  Redo2,
  RefreshCw,
  Save,
  Search,
  Sigma,
  Strikethrough,
  Table2,
  Undo2,
  WrapText,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  isTauriRuntime,
  openInContextVault,
  pickSaveDocument,
  readMarkdownDocument,
  saveTextDocument,
} from '@/api/client';
import type { CodeJumpTarget } from '@/components/CodeEditorPane';
import type { MarkdownEditorHandle } from '@/components/MarkdownSourceEditor';
import type { EditorCursorStatus } from '@/components/StatusBar';
import type {
  ContentWidth,
  HeadingItem,
  MarkdownDocument,
  RuntimeProfile,
  SaveResult,
  ThemeMode,
} from '@/types';
import { renderMarkdownToHtml } from '@/utils/markdownRenderer';
import { formatFileSize, slashToWindowsPath } from '@/utils/pathUtils';
import { isPathInsideRoot, pathsEqual } from '@/utils/workspaceUtils';

const LazyMarkdownSourceEditor = React.lazy(
  () => import('@/components/MarkdownSourceEditor')
);

export type MarkdownViewMode = 'preview' | 'split' | 'source';

const VIEW_MODE_STORAGE_KEY = 'prism_md_view_mode_v1';
const SPLIT_RATIO_STORAGE_KEY = 'prism_md_split_ratio_v1';
const AUTO_SAVE_STORAGE_KEY = 'prism_md_auto_save_v1';

interface MarkdownPaneProps {
  tabId: string;
  filePath: string;
  initialName?: string;
  isScratchpad?: boolean;
  initialContent?: string;
  defaultSaveDir?: string | null;
  assetBaseUrl: string;
  theme: ThemeMode;
  fontSize: number;
  contentWidth: ContentWidth;
  isActive: boolean;
  externalCheckTick?: number;
  scrollTargetHeadingId?: string | null;
  jumpTarget?: CodeJumpTarget | null;
  onHeadingsChange?: (headings: HeadingItem[]) => void;
  onCursorStatusChange?: (status: EditorCursorStatus | null) => void;
  onOpenLocalPath: (windowsPath: string, line?: number) => void;
  runtimes: RuntimeProfile[];
  preferredPython: string | null;
  onChangePreferredPython: (executable: string) => void;
  isRunning: boolean;
  onRunCode: (params: {
    language: string;
    code: string;
    filePath: string | null;
    workingDir?: string | null;
    isSavedFile: boolean;
  }) => void;
  onStopRun: () => void;
  onDirtyChange?: (tabId: string, isDirty: boolean) => void;
  onSavedAs?: (tabId: string, saved: SaveResult, language: string) => void;
}

// Cache rendered Mermaid SVGs in memory so tab switches & mode toggles stay instant
const mermaidSvgCache = new Map<string, string>();
let mermaidRenderSeq = 0;

interface ArticleBodyProps {
  html: string;
  onBodyClick: (e: React.MouseEvent<HTMLElement>) => void;
}

const MemoizedArticleBody = React.memo<ArticleBodyProps>(
  ({ html, onBodyClick }) => (
    <article
      onClick={onBodyClick}
      className="dp-markdown-body dp-scroll-beyond-end"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ),
  (prev, next) => prev.html === next.html
);

function loadSavedViewMode(): MarkdownViewMode {
  try {
    const raw = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (raw === 'preview' || raw === 'split' || raw === 'source') {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'preview';
}

function loadSavedSplitRatio(): number {
  try {
    const raw = Number(localStorage.getItem(SPLIT_RATIO_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 0.25 && raw <= 0.75) {
      return raw;
    }
  } catch {
    // ignore
  }
  return 0.5;
}

function loadSavedAutoSave(): boolean {
  try {
    return localStorage.getItem(AUTO_SAVE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function estimateWordStats(markdownText: string): { words: number; minutes: number } {
  const cleaned = markdownText
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~[\]()!-]/g, ' ');
  const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinWords = (
    cleaned.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9]+/g) || []
  ).length;
  const total = cjkCount + latinWords;
  const minutes = Math.max(1, Math.ceil(total / 380));
  return { words: total, minutes };
}

interface ScrollRestoreAnchor {
  ratio: number;
  headingIndex: number | null;
  sectionFraction: number;
  sourceLine: number | null;
}

/**
 * Extract 1-based line numbers for all ATX headings in Markdown source,
 * skipping fenced code blocks.
 */
function extractMarkdownHeadingLines(
  source: string
): Array<{ line: number; text: string }> {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let inFence: string | null = null;
  const headings: Array<{ line: number; text: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      continue;
    }
    if (inFence) continue;

    const hMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (hMatch) {
      const plain = hMatch[1]
        .replace(/[*_`~]/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .trim();
      headings.push({ line: i + 1, text: plain });
    }
  }
  return headings;
}

/**
 * Find the 1-based source line number for a Markdown ATX heading matching `targetText`,
 * skipping fenced code blocks so Outline clicks accurately jump in CodeMirror.
 */
function findHeadingLineInMarkdown(
  source: string,
  targetText: string,
  preferredHeadingIdx: number
): number | null {
  const headings = extractMarkdownHeadingLines(source);

  if (
    preferredHeadingIdx >= 0 &&
    preferredHeadingIdx < headings.length &&
    headings[preferredHeadingIdx].text.toLowerCase() ===
      targetText.trim().toLowerCase()
  ) {
    return headings[preferredHeadingIdx].line;
  }

  const normalized = targetText.trim().toLowerCase();
  const exact = headings.find((h) => h.text.toLowerCase() === normalized);
  if (exact) return exact.line;
  const partial = headings.find((h) =>
    h.text.toLowerCase().includes(normalized)
  );
  return partial ? partial.line : null;
}

export const MarkdownPane: React.FC<MarkdownPaneProps> = ({
  tabId,
  filePath,
  initialName,
  isScratchpad = false,
  initialContent,
  defaultSaveDir,
  assetBaseUrl,
  theme,
  fontSize,
  contentWidth,
  isActive,
  externalCheckTick = 0,
  scrollTargetHeadingId,
  jumpTarget,
  onHeadingsChange,
  onCursorStatusChange,
  onOpenLocalPath,
  onRunCode,
  onDirtyChange,
  onSavedAs,
}) => {
  const [doc, setDoc] = useState<MarkdownDocument | null>(null);
  const [savedContent, setSavedContent] = useState<string>('');
  const [draftContent, setDraftContent] = useState<string>('');
  const [previewContent, setPreviewContent] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [viewMode, setViewMode] = useState<MarkdownViewMode>(loadSavedViewMode);
  const [splitRatio, setSplitRatio] = useState<number>(loadSavedSplitRatio);
  const [syncScroll, setSyncScroll] = useState<boolean>(true);
  const [wordWrap, setWordWrap] = useState<boolean>(true);
  const [autoSave, setAutoSave] = useState<boolean>(loadSavedAutoSave);

  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveToast, setSaveToast] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [externalChangedOnDisk, setExternalChangedOnDisk] =
    useState<boolean>(false);

  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [lightboxZoom, setLightboxZoom] = useState(1);

  // Reading UX enhancements: progress bar, back-to-top, copy toast, in-page search
  const [scrollProgress, setScrollProgress] = useState(0);
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [copiedSource, setCopiedSource] = useState(false);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCount, setFindCount] = useState(0);
  const [findActiveIdx, setFindActiveIdx] = useState(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const splitHostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const findRangesRef = useRef<Range[]>([]);
  const toastTimerRef = useRef<number | null>(null);
  const lastLocalSaveAtRef = useRef<number>(0);
  const lastAppliedJumpSeqRef = useRef<number>(0);
  const suppressPreviewScrollSyncUntilRef = useRef<number>(0);
  const lastKnownRatioRef = useRef<number>(0);
  const pendingPreviewAnchorRef = useRef<ScrollRestoreAnchor | null>(null);
  const pendingEditorAnchorRef = useRef<ScrollRestoreAnchor | null>(null);

  const openLocalRef = useRef(onOpenLocalPath);
  openLocalRef.current = onOpenLocalPath;

  const runCodeRef = useRef(onRunCode);
  runCodeRef.current = onRunCode;

  const parentDirRef = useRef<string | null>(null);
  parentDirRef.current = doc ? slashToWindowsPath(doc.parentSlashPath) : null;

  const isDirty = Boolean(doc) && (isScratchpad || draftContent !== savedContent);
  const isDirtyRef = useRef<boolean>(isDirty);
  isDirtyRef.current = isDirty;
  const savedContentRef = useRef<string>(savedContent);
  savedContentRef.current = savedContent;
  const diskCheckInFlightRef = useRef<boolean>(false);

  const showToast = useCallback((msg: string) => {
    setSaveToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setSaveToast(null);
    }, 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const captureCurrentScrollAnchor = useCallback((): ScrollRestoreAnchor => {
    const sourceHeadings = extractMarkdownHeadingLines(draftContent);
    const totalLines = Math.max(1, draftContent.replace(/\r\n/g, '\n').split('\n').length);

    const anchorFromEditor = (): ScrollRestoreAnchor | null => {
      const ed = editorRef.current?.getScrollAnchor();
      if (!ed) return null;
      const effectiveLine =
        ed.topLine > 1 ? ed.topLine : ed.cursorLine > 1 ? ed.cursorLine : 1;
      const ratio =
        ed.ratio > 0
          ? ed.ratio
          : ed.totalLines > 1
            ? Math.min(1, Math.max(0, (effectiveLine - 1) / (ed.totalLines - 1)))
            : lastKnownRatioRef.current;

      let headingIndex: number | null = null;
      let sectionFraction = 0;
      for (let i = sourceHeadings.length - 1; i >= 0; i--) {
        if (sourceHeadings[i].line <= effectiveLine) {
          headingIndex = i;
          const startLine = sourceHeadings[i].line;
          const endLine =
            i + 1 < sourceHeadings.length
              ? sourceHeadings[i + 1].line
              : ed.totalLines + 1;
          sectionFraction = Math.min(
            0.98,
            Math.max(0, (effectiveLine - startLine) / Math.max(1, endLine - startLine))
          );
          break;
        }
      }
      return {
        ratio,
        headingIndex,
        sectionFraction,
        sourceLine: effectiveLine,
      };
    };

    const anchorFromPreview = (): ScrollRestoreAnchor | null => {
      const el = containerRef.current;
      if (!el) return null;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const ratio =
        maxScroll > 16
          ? Math.min(1, Math.max(0, el.scrollTop / maxScroll))
          : lastKnownRatioRef.current;

      const elRect = el.getBoundingClientRect();
      const headingNodes = Array.from(
        el.querySelectorAll<HTMLElement>('.dp-heading')
      );
      let headingIndex: number | null = null;
      let sectionFraction = 0;
      let sourceLine: number | null = null;

      if (headingNodes.length > 0 && el.scrollTop > 8) {
        const tops = headingNodes.map(
          (node) => node.getBoundingClientRect().top - elRect.top + el.scrollTop
        );
        for (let i = tops.length - 1; i >= 0; i--) {
          if (tops[i] <= el.scrollTop + 32) {
            headingIndex = i;
            const startTop = tops[i];
            const endTop = i + 1 < tops.length ? tops[i + 1] : el.scrollHeight;
            sectionFraction = Math.min(
              0.98,
              Math.max(0, (el.scrollTop - startTop) / Math.max(1, endTop - startTop))
            );
            if (i < sourceHeadings.length) {
              const startLine = sourceHeadings[i].line;
              const endLine =
                i + 1 < sourceHeadings.length
                  ? sourceHeadings[i + 1].line
                  : totalLines;
              sourceLine = Math.max(
                1,
                Math.round(startLine + sectionFraction * Math.max(0, endLine - startLine))
              );
            }
            break;
          }
        }
      }

      if (sourceLine === null && ratio > 0) {
        sourceLine = Math.max(1, Math.round(1 + ratio * (totalLines - 1)));
      }

      return { ratio, headingIndex, sectionFraction, sourceLine };
    };

    if (viewMode === 'source') {
      return (
        anchorFromEditor() ?? {
          ratio: lastKnownRatioRef.current,
          headingIndex: null,
          sectionFraction: 0,
          sourceLine: null,
        }
      );
    }

    if (viewMode === 'split') {
      const edAnchor = anchorFromEditor();
      const pvAnchor = anchorFromPreview();
      // Prefer editor anchor if user was actively scrolled/editing deep inside source
      if (edAnchor && (edAnchor.ratio > 0 || (edAnchor.sourceLine ?? 1) > 1)) {
        return edAnchor;
      }
      if (pvAnchor) return pvAnchor;
    }

    return (
      anchorFromPreview() ?? {
        ratio: lastKnownRatioRef.current,
        headingIndex: null,
        sectionFraction: 0,
        sourceLine: null,
      }
    );
  }, [draftContent, viewMode]);

  const applyAnchorToPreview = useCallback((anchor: ScrollRestoreAnchor) => {
    const el = containerRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    suppressPreviewScrollSyncUntilRef.current = performance.now() + 340;

    let appliedTop: number | null = null;
    if (anchor.headingIndex !== null) {
      const headingNodes = Array.from(
        el.querySelectorAll<HTMLElement>('.dp-heading')
      );
      if (anchor.headingIndex >= 0 && anchor.headingIndex < headingNodes.length) {
        const elRect = el.getBoundingClientRect();
        const startTop =
          headingNodes[anchor.headingIndex].getBoundingClientRect().top -
          elRect.top +
          el.scrollTop;
        const endTop =
          anchor.headingIndex + 1 < headingNodes.length
            ? headingNodes[anchor.headingIndex + 1].getBoundingClientRect().top -
              elRect.top +
              el.scrollTop
            : el.scrollHeight;
        if (endTop > startTop || startTop > 0) {
          appliedTop = Math.max(
            0,
            Math.round(
              startTop + anchor.sectionFraction * Math.max(0, endTop - startTop)
            )
          );
        }
      }
    }

    if (appliedTop === null) {
      appliedTop =
        maxScroll > 0 ? Math.round(anchor.ratio * maxScroll) : 0;
    }

    el.scrollTop = Math.min(maxScroll > 0 ? maxScroll : appliedTop, appliedTop);
    const effectiveRatio =
      maxScroll > 16 ? Math.min(1, Math.max(0, el.scrollTop / maxScroll)) : anchor.ratio;
    lastKnownRatioRef.current = effectiveRatio;
    setScrollProgress(effectiveRatio * 100);
    setShowBackToTop(el.scrollTop > 380);
  }, []);

  const applyAnchorToEditor = useCallback((anchor: ScrollRestoreAnchor) => {
    const ed = editorRef.current;
    if (!ed) return false;
    if (anchor.sourceLine && anchor.sourceLine > 1) {
      ed.scrollToLineAtTop(anchor.sourceLine);
    } else if (anchor.ratio > 0) {
      ed.setScrollRatio(anchor.ratio);
    }
    return true;
  }, []);

  // Persist user's preferred Markdown mode & preserve exact scroll anchor across switches
  const updateViewMode = useCallback(
    (next: MarkdownViewMode) => {
      if (next === viewMode) return;
      const anchor = captureCurrentScrollAnchor();
      lastKnownRatioRef.current = anchor.ratio;
      pendingPreviewAnchorRef.current = next !== 'source' ? anchor : null;
      pendingEditorAnchorRef.current = next !== 'preview' ? anchor : null;
      // Flush draft immediately so switching Edit -> Preview renders latest edits on frame 0
      setPreviewContent(draftContent);
      setViewMode(next);
      try {
        localStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
      } catch {
        // ignore
      }
    },
    [captureCurrentScrollAnchor, draftContent, viewMode]
  );

  // Restore scroll position cleanly after switching into Preview or Split mode
  useEffect(() => {
    if (viewMode === 'source') return;
    const anchor = pendingPreviewAnchorRef.current;
    if (!anchor) return;

    let cancelled = false;
    let raf2: number | null = null;
    let settleTimer: number | null = null;
    const raf1 = window.requestAnimationFrame(() => {
      if (cancelled) return;
      applyAnchorToPreview(anchor);
      raf2 = window.requestAnimationFrame(() => {
        if (cancelled) return;
        applyAnchorToPreview(anchor);
      });
      settleTimer = window.setTimeout(() => {
        if (!cancelled) {
          applyAnchorToPreview(anchor);
          pendingPreviewAnchorRef.current = null;
        }
      }, 75);
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      if (raf2 !== null) window.cancelAnimationFrame(raf2);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [applyAnchorToPreview, previewContent, viewMode]);

  // Restore scroll position in already-mounted editor when switching Split -> Source
  useEffect(() => {
    if (viewMode === 'preview') return;
    const anchor = pendingEditorAnchorRef.current;
    if (!anchor) return;
    const raf = window.requestAnimationFrame(() => {
      if (applyAnchorToEditor(anchor)) {
        pendingEditorAnchorRef.current = null;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [applyAnchorToEditor, viewMode]);

  const handleEditorReady = useCallback(() => {
    const anchor = pendingEditorAnchorRef.current;
    if (!anchor) return;
    window.requestAnimationFrame(() => {
      if (applyAnchorToEditor(anchor)) {
        pendingEditorAnchorRef.current = null;
      }
    });
  }, [applyAnchorToEditor]);

  const toggleAutoSave = useCallback(() => {
    setAutoSave((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(AUTO_SAVE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // Load native Markdown file from disk (or initialize scratchpad)
  useEffect(() => {
    if (isScratchpad) {
      const content = initialContent ?? '';
      const slashDir = (defaultSaveDir || '').replace(/\\/g, '/');
      setError(null);
      setSaveError(null);
      setExternalChangedOnDisk(false);
      setDoc({
        name: initialName || '未命名文档.md',
        path: filePath,
        slashPath: filePath,
        parentSlashPath: slashDir,
        language: 'markdown',
        content,
        sizeBytes: new Blob([content]).size,
        modifiedMs: Date.now(),
      });
      setSavedContent(content);
      setDraftContent(content);
      setPreviewContent(content);
      if (!content.trim()) {
        setViewMode('split');
      }
      return;
    }

    let cancelled = false;
    setError(null);
    setSaveError(null);
    setExternalChangedOnDisk(false);

    readMarkdownDocument(filePath)
      .then((loaded) => {
        if (cancelled) return;
        setDoc(loaded);
        setSavedContent(loaded.content);
        setDraftContent(loaded.content);
        setPreviewContent(loaded.content);
        // Brand-new empty .md file -> open in Split mode so user can type right away
        if (!loaded.content.trim()) {
          setViewMode('split');
        }
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      });

    return () => {
      cancelled = true;
    };
  }, [defaultSaveDir, filePath, initialContent, initialName, isScratchpad, reloadTick]);

  // Report dirty state up to TabStrip
  useEffect(() => {
    onDirtyChange?.(tabId, isDirty);
  }, [isDirty, onDirtyChange, tabId]);

  // Clear cursor status when switching back to pure reading preview
  useEffect(() => {
    if (isActive && viewMode === 'preview') {
      onCursorStatusChange?.(null);
    }
  }, [isActive, onCursorStatusChange, viewMode]);

  // Debounce live preview rendering while typing in split mode; sync immediately on preview switch
  useEffect(() => {
    if (viewMode === 'preview') {
      setPreviewContent(draftContent);
      return;
    }
    const delay = draftContent.length > 40_000 ? 220 : 100;
    const timer = window.setTimeout(() => {
      setPreviewContent(draftContent);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [draftContent, viewMode]);

  // Save directly to the native .md file on disk (or pick path for scratchpad)
  const handleSave = useCallback(
    async (silentAuto = false) => {
      if (!doc || isSaving) return;
      setSaveError(null);
      setIsSaving(true);
      try {
        let targetPath = filePath;
        if (isScratchpad) {
          if (silentAuto) return;
          const picked = await pickSaveDocument(defaultSaveDir ?? null, doc.name);
          if (!picked) return;
          targetPath = picked;
        }

        const saved = await saveTextDocument(targetPath, draftContent);
        lastLocalSaveAtRef.current = Date.now();
        setSavedContent(draftContent);
        setPreviewContent(draftContent);
        setExternalChangedOnDisk(false);
        setDoc((prev) =>
          prev
            ? {
                ...prev,
                name: saved.name,
                path: saved.path,
                slashPath: saved.slashPath,
                content: draftContent,
                sizeBytes: saved.sizeBytes,
                modifiedMs: saved.modifiedMs,
              }
            : prev
        );
        onDirtyChange?.(tabId, false);
        if (isScratchpad && onSavedAs) {
          onSavedAs(tabId, saved, 'markdown');
        }
        showToast(silentAuto ? '已自动保存' : '已保存到原文件');
      } catch (err) {
        setSaveError(`保存失败：${String(err)}`);
      } finally {
        setIsSaving(false);
      }
    },
    [
      defaultSaveDir,
      doc,
      draftContent,
      filePath,
      isSaving,
      isScratchpad,
      onDirtyChange,
      onSavedAs,
      showToast,
      tabId,
    ]
  );

  // Optional debounced auto-save to native file when enabled
  useEffect(() => {
    if (!autoSave || isScratchpad || !isDirty || isSaving) return;
    const timer = window.setTimeout(() => {
      void handleSave(true);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [autoSave, draftContent, handleSave, isDirty, isSaving, isScratchpad]);

  // Unified, race-free check for external disk modifications (Agent edits, IDE/Typora saves, etc.)
  const checkDiskForExternalUpdate = useCallback(async () => {
    if (isScratchpad || diskCheckInFlightRef.current) return;
    if (Date.now() - lastLocalSaveAtRef.current < 1400) return;

    diskCheckInFlightRef.current = true;
    try {
      const latest = await readMarkdownDocument(filePath);
      if (latest.content === savedContentRef.current) return;

      if (!isDirtyRef.current) {
        setDoc(latest);
        setSavedContent(latest.content);
        setDraftContent(latest.content);
        setPreviewContent(latest.content);
        setExternalChangedOnDisk(false);
        showToast('已同步最新修改');
      } else {
        setExternalChangedOnDisk(true);
      }
    } catch {
      // Ignore transient sharing violation while an external writer is still flushing
    } finally {
      diskCheckInFlightRef.current = false;
    }
  }, [filePath, isScratchpad, showToast]);

  // Real-time OS file-content & directory listeners (kernel ReadDirectoryChangesW)
  useEffect(() => {
    if (isScratchpad || !isTauriRuntime()) return;
    let disposed = false;
    let unlistenModified: (() => void) | undefined;
    let unlistenTree: (() => void) | undefined;
    let checkTimer: number | null = null;

    const scheduleCheck = (delayMs: number) => {
      if (Date.now() - lastLocalSaveAtRef.current < 1400) return;
      if (checkTimer !== null) window.clearTimeout(checkTimer);
      checkTimer = window.setTimeout(() => {
        checkTimer = null;
        void checkDiskForExternalUpdate();
      }, delayMs);
    };

    listen<{ rootPath: string; paths?: string[] }>(
      'workspace-file-modified',
      (ev) => {
        const changedPaths = ev.payload?.paths ?? [];
        const rootPath = ev.payload?.rootPath ?? '';
        const matchedExact = changedPaths.some((p) => pathsEqual(p, filePath));
        const matchedBroadcast =
          changedPaths.length === 0 &&
          Boolean(rootPath) &&
          isPathInsideRoot(filePath, rootPath);
        if (matchedExact || matchedBroadcast) {
          scheduleCheck(120);
        }
      }
    )
      .then((fn) => {
        if (disposed) fn();
        else unlistenModified = fn;
      })
      .catch(() => {});

    listen<{ rootPath: string }>('workspace-fs-changed', (ev) => {
      const changedRoot = ev.payload?.rootPath;
      if (changedRoot && isPathInsideRoot(filePath, changedRoot)) {
        scheduleCheck(240);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenTree = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenModified?.();
      unlistenTree?.();
      if (checkTimer !== null) window.clearTimeout(checkTimer);
    };
  }, [checkDiskForExternalUpdate, filePath, isScratchpad]);

  // Immediate refresh check when Agent mutates files, window regains focus, or user switches back to this tab
  useEffect(() => {
    if (isScratchpad || !doc || externalCheckTick <= 0) return;
    void checkDiskForExternalUpdate();
  }, [checkDiskForExternalUpdate, doc, externalCheckTick, isScratchpad]);

  const prevActiveRef = useRef<boolean>(isActive);
  useEffect(() => {
    const becameActive = isActive && !prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (becameActive && !isScratchpad && doc) {
      void checkDiskForExternalUpdate();
    }
  }, [checkDiskForExternalUpdate, doc, isActive, isScratchpad]);

  const handleReloadFromDisk = useCallback(() => {
    if (isScratchpad) return;
    if (
      isDirty &&
      !window.confirm('当前文档有未保存的修改，从磁盘重新加载将覆盖未保存内容，确定继续吗？')
    ) {
      return;
    }
    setExternalChangedOnDisk(false);
    setReloadTick((t) => t + 1);
    showToast('已从磁盘刷新');
  }, [isDirty, isScratchpad, showToast]);

  const rendered = useMemo(() => {
    if (!doc) return { html: '', headings: [] };
    return renderMarkdownToHtml(previewContent, doc.parentSlashPath, assetBaseUrl);
  }, [doc, previewContent, assetBaseUrl]);

  const wordStats = useMemo(
    () => estimateWordStats(draftContent),
    [draftContent]
  );

  // Keep Outline TOC synced live in all 3 modes (preview, split, source)
  useEffect(() => {
    if (isActive && onHeadingsChange) {
      onHeadingsChange(rendered.headings);
    }
  }, [isActive, rendered.headings, onHeadingsChange]);

  // Keyboard shortcuts when active:
  // Ctrl+S: Save native file | Ctrl+E: Toggle Preview / Split Edit | Ctrl+F: Find | Alt+Z: Word Wrap
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (mod && !e.shiftKey && !e.altKey && key === 's') {
        e.preventDefault();
        void handleSave(false);
        return;
      }

      if (mod && !e.shiftKey && !e.altKey && key === 'e') {
        e.preventDefault();
        updateViewMode(viewMode === 'preview' ? 'split' : 'preview');
        return;
      }

      if (e.altKey && !mod && !e.shiftKey && key === 'z' && viewMode !== 'preview') {
        e.preventDefault();
        setWordWrap((w) => !w);
        return;
      }

      if (mod && !e.shiftKey && !e.altKey && key === 'f' && viewMode === 'preview') {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
        return;
      }

      if (e.key === 'Escape' && findOpen) {
        setFindOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [findOpen, handleSave, isActive, updateViewMode, viewMode]);

  // Zero-DOM-mutation text search in preview pane using CSS Custom Highlight API
  useEffect(() => {
    const cssAny = (
      window as unknown as { CSS?: { highlights?: Map<string, unknown> } }
    ).CSS;
    const HighlightCtor = (
      window as unknown as { Highlight?: new (...r: Range[]) => unknown }
    ).Highlight;

    if (
      !findOpen ||
      !findQuery.trim() ||
      !containerRef.current ||
      viewMode === 'source'
    ) {
      findRangesRef.current = [];
      setFindCount(0);
      setFindActiveIdx(0);
      cssAny?.highlights?.delete('dp-md-find');
      cssAny?.highlights?.delete('dp-md-find-active');
      return;
    }

    const articleEl = containerRef.current.querySelector('.dp-markdown-body');
    if (!articleEl) return;

    const q = findQuery.trim().toLowerCase();
    const walker = document.createTreeWalker(articleEl, NodeFilter.SHOW_TEXT);
    const ranges: Range[] = [];
    let currentNode = walker.nextNode();

    while (currentNode && ranges.length < 500) {
      const text = currentNode.nodeValue || '';
      const lower = text.toLowerCase();
      let startIdx = 0;
      while (startIdx < lower.length) {
        const hit = lower.indexOf(q, startIdx);
        if (hit === -1) break;
        const r = document.createRange();
        r.setStart(currentNode, hit);
        r.setEnd(currentNode, hit + q.length);
        ranges.push(r);
        startIdx = hit + q.length;
      }
      currentNode = walker.nextNode();
    }

    findRangesRef.current = ranges;
    setFindCount(ranges.length);
    setFindActiveIdx(0);

    if (cssAny?.highlights && HighlightCtor) {
      if (ranges.length > 0) {
        cssAny.highlights.set('dp-md-find', new HighlightCtor(...ranges));
        cssAny.highlights.set('dp-md-find-active', new HighlightCtor(ranges[0]));
        ranges[0].startContainer.parentElement?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      } else {
        cssAny.highlights.delete('dp-md-find');
        cssAny.highlights.delete('dp-md-find-active');
      }
    }

    return () => {
      cssAny?.highlights?.delete('dp-md-find');
      cssAny?.highlights?.delete('dp-md-find-active');
    };
  }, [findOpen, findQuery, rendered.html, viewMode]);

  const stepFindMatch = (delta: number) => {
    const ranges = findRangesRef.current;
    if (ranges.length === 0) return;
    const nextIdx = (findActiveIdx + delta + ranges.length) % ranges.length;
    setFindActiveIdx(nextIdx);
    const targetRange = ranges[nextIdx];

    const cssAny = (
      window as unknown as { CSS?: { highlights?: Map<string, unknown> } }
    ).CSS;
    const HighlightCtor = (
      window as unknown as { Highlight?: new (...r: Range[]) => unknown }
    ).Highlight;
    if (cssAny?.highlights && HighlightCtor) {
      cssAny.highlights.set(
        'dp-md-find-active',
        new HighlightCtor(targetRange)
      );
    }
    targetRange.startContainer.parentElement?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  };

  // Scroll to heading in Preview AND jump source editor line when clicked in Outline TOC
  useEffect(() => {
    if (!isActive || !scrollTargetHeadingId) return;

    if (containerRef.current && viewMode !== 'source') {
      const el = containerRef.current.querySelector(
        `#${CSS.escape(scrollTargetHeadingId)}`
      );
      if (el) {
        suppressPreviewScrollSyncUntilRef.current = performance.now() + 300;
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }

    if (viewMode !== 'preview' && editorRef.current) {
      const idx = rendered.headings.findIndex(
        (h) => h.id === scrollTargetHeadingId
      );
      if (idx >= 0) {
        const lineNum = findHeadingLineInMarkdown(
          draftContent,
          rendered.headings[idx].text,
          idx
        );
        if (lineNum) {
          editorRef.current.jumpToLine(lineNum);
        }
      }
    }
  }, [draftContent, isActive, rendered.headings, scrollTargetHeadingId, viewMode]);

  // Apply explicit line jump (e.g. from workspace full-text search or file:///path#L42)
  useEffect(() => {
    if (!isActive || !jumpTarget || !doc) return;
    if (lastAppliedJumpSeqRef.current === jumpTarget.seq) return;
    lastAppliedJumpSeqRef.current = jumpTarget.seq;
    if (viewMode === 'preview') {
      setViewMode('split');
    }
    const timer = window.setTimeout(() => {
      editorRef.current?.jumpToLine(jumpTarget.line);
      editorRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [doc, isActive, jumpTarget, viewMode]);

  // Lazy-load Mermaid on demand & cache rendered SVGs
  useEffect(() => {
    if (viewMode === 'source') return;
    const root = containerRef.current;
    if (!root || !rendered.html) return;

    const wrappers = Array.from(
      root.querySelectorAll<HTMLElement>('.dp-mermaid-wrapper[data-mermaid]')
    );
    if (wrappers.length === 0) return;

    const mermaidTheme = theme === 'dark' ? 'dark' : 'default';
    const uncached: HTMLElement[] = [];
    for (const box of wrappers) {
      const rawCode = decodeURIComponent(box.dataset.mermaid || '');
      const cacheKey = `${mermaidTheme}::${rawCode}`;
      const hit = mermaidSvgCache.get(cacheKey);
      if (hit) {
        box.innerHTML = hit;
      } else if (rawCode.trim()) {
        uncached.push(box);
      }
    }
    if (uncached.length === 0) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const { default: mermaid } = await import('mermaid');
        if (cancelled) return;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'loose',
          theme: mermaidTheme,
          fontFamily: '"Microsoft YaHei", "PingFang SC", sans-serif',
        });

        for (const box of uncached) {
          if (cancelled) break;
          const rawCode = decodeURIComponent(box.dataset.mermaid || '');
          const cacheKey = `${mermaidTheme}::${rawCode}`;
          try {
            mermaidRenderSeq += 1;
            const svgId = `dp-mmd-svg-${mermaidRenderSeq}`;
            const { svg } = await mermaid.render(svgId, rawCode);
            mermaidSvgCache.set(cacheKey, svg);
            if (!cancelled) {
              box.innerHTML = svg;
            }
          } catch (err) {
            if (!cancelled) {
              box.innerHTML = `<pre class="text-xs text-rose-500 whitespace-pre-wrap">${rawCode}</pre>`;
              console.warn('Mermaid render warning:', err);
            }
          }
        }
      } catch (err) {
        console.warn('Failed to load Mermaid module:', err);
      }
    }, 16);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [rendered.html, theme, viewMode]);

  const handlePreviewScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const ratio =
      maxScroll > 40 ? Math.min(1, Math.max(0, el.scrollTop / maxScroll)) : 0;
    lastKnownRatioRef.current = ratio;
    setScrollProgress(ratio * 100);
    setShowBackToTop(el.scrollTop > 380);

    if (
      viewMode === 'split' &&
      syncScroll &&
      performance.now() >= suppressPreviewScrollSyncUntilRef.current
    ) {
      editorRef.current?.setScrollRatio(ratio);
    }
  };

  const handleEditorScrollRatio = useCallback(
    (ratio: number) => {
      lastKnownRatioRef.current = ratio;
      if (viewMode !== 'split' || !syncScroll || !containerRef.current) return;
      const el = containerRef.current;
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= 16) return;
      suppressPreviewScrollSyncUntilRef.current = performance.now() + 180;
      el.scrollTop = Math.round(ratio * maxScroll);
    },
    [syncScroll, viewMode]
  );

  const startSplitDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const host = splitHostRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const next = (ev.clientX - rect.left) / Math.max(1, rect.width);
      const clamped = Math.min(0.75, Math.max(0.25, next));
      setSplitRatio(clamped);
      try {
        localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, clamped.toFixed(3));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleBodyClick = useCallback(
    async (e: React.MouseEvent<HTMLElement>) => {
      const target = e.target as HTMLElement;

      const runBtn = target.closest<HTMLButtonElement>('button[data-run-code]');
      if (runBtn) {
        const lang = runBtn.dataset.runLang || 'python';
        const code = decodeURIComponent(runBtn.dataset.runCode || '');
        runCodeRef.current({
          language: lang,
          code,
          filePath: null,
          workingDir: parentDirRef.current,
          isSavedFile: false,
        });
        return;
      }

      const copyBtn = target.closest<HTMLButtonElement>(
        'button[data-copy-code]'
      );
      if (copyBtn) {
        const code = decodeURIComponent(copyBtn.dataset.copyCode || '');
        await navigator.clipboard.writeText(code);
        const prev = copyBtn.textContent;
        copyBtn.textContent = '已复制 ✓';
        setTimeout(() => {
          copyBtn.textContent = prev || '复制代码';
        }, 1500);
        return;
      }

      const imgEl = target.closest<HTMLImageElement>('img.dp-zoomable-img');
      if (imgEl && imgEl.src) {
        setLightboxZoom(1);
        setLightboxSrc(imgEl.src);
        return;
      }

      const anchorEl = target.closest<HTMLAnchorElement>('a[data-anchor-href]');
      if (anchorEl) {
        e.preventDefault();
        const rawHash = decodeURIComponent(
          (anchorEl.dataset.anchorHref || '').replace(/^#/, '')
        );
        if (containerRef.current && rawHash) {
          const byId = containerRef.current.querySelector(
            `#${CSS.escape(rawHash)}`
          );
          if (byId) {
            byId.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
          }
          const allHeadings = Array.from(
            containerRef.current.querySelectorAll('.dp-heading')
          );
          const found = allHeadings.find((h) =>
            (h.textContent || '')
              .trim()
              .toLowerCase()
              .includes(rawHash.toLowerCase())
          );
          found?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return;
      }

      const convLink = target.closest<HTMLAnchorElement>('a[data-conv-id]');
      if (convLink) {
        e.preventDefault();
        const convId = convLink.dataset.convId || '';
        if (convId) {
          await openInContextVault(convId, parentDirRef.current);
        }
        return;
      }

      const localDocLink = target.closest<HTMLAnchorElement>(
        'a[data-local-doc]'
      );
      if (localDocLink) {
        e.preventDefault();
        const slashTarget = localDocLink.dataset.localDoc || '';
        const rawHash = localDocLink.dataset.localHash || '';
        const lineMatch = rawHash.match(/^#L(\d+)/i);
        const jumpLine = lineMatch ? Number(lineMatch[1]) : undefined;
        if (slashTarget) {
          openLocalRef.current(slashToWindowsPath(slashTarget), jumpLine);
        }
        return;
      }

      const extLink = target.closest<HTMLAnchorElement>('a.dp-link-ext');
      if (extLink && extLink.href) {
        if (isTauriRuntime()) {
          e.preventDefault();
          await shellOpen(extLink.href);
        }
      }
    },
    []
  );

  const maxWidthClass =
    viewMode === 'split'
      ? 'max-w-none'
      : contentWidth === 'narrow'
        ? 'max-w-3xl'
        : contentWidth === 'comfortable'
          ? 'max-w-4xl'
          : 'max-w-none';

  if (error) {
    return (
      <div className="p-8 text-sm text-rose-500">
        无法读取 Markdown 文档：{error}
      </div>
    );
  }

  if (!doc) {
    return (
      <div className="p-8 text-xs" style={{ color: 'var(--dp-text-muted)' }}>
        正在加载文档...
      </div>
    );
  }

  const showEditor = viewMode === 'source' || viewMode === 'split';
  const showPreview = viewMode === 'preview' || viewMode === 'split';

  return (
    <div
      data-markdown-pane="true"
      className="h-full w-full flex flex-col overflow-hidden relative"
      style={{ backgroundColor: 'var(--dp-surface)' }}
    >
      {/* Always-Visible Sticky Top Toolbar (Never Scrolls Away!) */}
      <div
        data-md-sticky-toolbar="true"
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-xs shrink-0 select-none dp-no-print"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
          color: 'var(--dp-text-secondary)',
        }}
      >
        {/* Left: File Name, Word Stats & Live Save Indicator */}
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span
            className="font-semibold truncate max-w-[200px]"
            style={{ color: 'var(--dp-text)' }}
            title={doc.path}
          >
            {doc.name}
          </span>
          <span className="hidden xl:inline shrink-0 opacity-75">
            · {wordStats.words.toLocaleString()} 字 · {formatFileSize(doc.sizeBytes)}
          </span>

          {isDirty && (
            <span
              data-md-dirty-badge="true"
              className="px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold text-[11px] shrink-0"
            >
              ● 未保存
            </span>
          )}
          {saveToast && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold text-[11px] shrink-0">
              <Check className="w-3 h-3" />
              <span>{saveToast}</span>
            </span>
          )}
        </div>

        {/* Center: Prominent 3-Mode Switcher (编辑 / 分屏 / 预览) */}
        <div
          data-md-mode-switcher="true"
          className="inline-flex items-center rounded-lg border p-0.5 gap-0.5 shrink-0"
          style={{
            backgroundColor: 'var(--dp-surface)',
            borderColor: 'var(--dp-border-strong)',
          }}
        >
          <button
            type="button"
            data-md-mode="source"
            onClick={() => updateViewMode('source')}
            title="全屏编辑原生 Markdown 文件 (Ctrl+E 快速切换)"
            className="flex items-center gap-1 px-2.5 py-0.5 rounded-md text-[11.5px] font-semibold transition"
            style={{
              backgroundColor:
                viewMode === 'source' ? 'var(--dp-accent)' : 'transparent',
              color:
                viewMode === 'source' ? '#ffffff' : 'var(--dp-text-secondary)',
            }}
          >
            <Pencil className="w-3 h-3" />
            <span>编辑</span>
          </button>

          <button
            type="button"
            data-md-mode="split"
            onClick={() => updateViewMode('split')}
            title="左侧编辑原生文件，右侧实时同步预览 (Ctrl+E 快速切换)"
            className="flex items-center gap-1 px-2.5 py-0.5 rounded-md text-[11.5px] font-semibold transition"
            style={{
              backgroundColor:
                viewMode === 'split' ? 'var(--dp-accent)' : 'transparent',
              color:
                viewMode === 'split' ? '#ffffff' : 'var(--dp-text-secondary)',
            }}
          >
            <Columns2 className="w-3 h-3" />
            <span>分屏</span>
          </button>

          <button
            type="button"
            data-md-mode="preview"
            onClick={() => updateViewMode('preview')}
            title="纯净渲染预览模式 (Ctrl+E 快速切换)"
            className="flex items-center gap-1 px-2.5 py-0.5 rounded-md text-[11.5px] font-semibold transition"
            style={{
              backgroundColor:
                viewMode === 'preview' ? 'var(--dp-accent)' : 'transparent',
              color:
                viewMode === 'preview' ? '#ffffff' : 'var(--dp-text-secondary)',
            }}
          >
            <Eye className="w-3 h-3" />
            <span>预览</span>
          </button>
        </div>

        {/* Right: Save, Auto-Save Toggle, Find, Copy, Print, Refresh */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-md-save-btn="true"
            disabled={isSaving}
            onClick={() => void handleSave(false)}
            title={
              isScratchpad
                ? '将此 Markdown 文档另存到本地磁盘 (Ctrl+S)'
                : '直接保存修改到原生 Markdown 文件 (Ctrl+S)'
            }
            className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition ${
              isDirty
                ? 'bg-blue-600 text-white hover:bg-blue-700 shadow-sm'
                : 'border hover:opacity-85'
            }`}
            style={
              isDirty
                ? undefined
                : {
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border-strong)',
                    color: 'var(--dp-text)',
                  }
            }
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isScratchpad ? '另存为' : '保存'}</span>
          </button>

          {!isScratchpad && (
            <button
              type="button"
              data-md-autosave-toggle="true"
              onClick={toggleAutoSave}
              title={
                autoSave
                  ? '自动保存已开启：编辑停顿 1 秒后自动写入原生 .md 文件'
                  : '点击开启自动保存（停顿 1 秒后自动写入原生 .md 文件）'
              }
              className="hidden lg:inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition"
              style={{
                backgroundColor: autoSave
                  ? 'rgba(16, 185, 129, 0.12)'
                  : 'var(--dp-surface)',
                borderColor: autoSave
                  ? 'rgba(16, 185, 129, 0.45)'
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

          <button
            type="button"
            onClick={() => {
              if (viewMode === 'source') {
                editorRef.current?.openSearch();
              } else {
                setFindOpen((v) => !v);
                requestAnimationFrame(() => findInputRef.current?.focus());
              }
            }}
            title="页内查找 (Ctrl+F)"
            aria-label="页内查找"
            className="p-1.5 rounded-md border hover:opacity-85 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text-secondary)',
            }}
          >
            <Search className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={async () => {
              await navigator.clipboard.writeText(draftContent);
              setCopiedSource(true);
              window.setTimeout(() => setCopiedSource(false), 1600);
            }}
            title="复制全文 Markdown 源码"
            aria-label="复制 Markdown 源码"
            className="p-1.5 rounded-md border hover:opacity-85 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text-secondary)',
            }}
          >
            {copiedSource ? (
              <Check className="w-3.5 h-3.5 text-emerald-500" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>

          {showPreview && (
            <button
              type="button"
              onClick={() => window.print()}
              title="打印或导出为 PDF"
              aria-label="打印或导出 PDF"
              className="hidden sm:inline-flex p-1.5 rounded-md border hover:opacity-85 transition"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              <Printer className="w-3.5 h-3.5" />
            </button>
          )}

          {!isScratchpad && (
            <button
              type="button"
              onClick={handleReloadFromDisk}
              title="从磁盘重新读取最新内容"
              aria-label="从磁盘刷新"
              className="p-1.5 rounded-md border hover:opacity-85 transition"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Compact Markdown Formatting Bar (visible in 编辑 & 分屏 modes) */}
      {showEditor && (
        <div
          data-md-format-bar="true"
          className="px-3 py-1 border-b flex items-center justify-between gap-2 text-xs shrink-0 overflow-x-auto select-none dp-no-print"
          style={{
            backgroundColor: 'var(--dp-surface)',
            borderColor: 'var(--dp-border)',
            color: 'var(--dp-text-secondary)',
          }}
        >
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => editorRef.current?.undo()}
              title="撤销 (Ctrl+Z)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.redo()}
              title="重做 (Ctrl+Y)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.openSearch()}
              title="在源码中查找与替换 (Ctrl+F)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Search className="w-3.5 h-3.5" />
            </button>

            <span
              className="w-px h-3.5 mx-1.5"
              style={{ backgroundColor: 'var(--dp-border-strong)' }}
            />

            <button
              type="button"
              onClick={() => editorRef.current?.toggleLinePrefix('# ')}
              title="一级标题 (# )"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Heading1 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.toggleLinePrefix('## ')}
              title="二级标题 (## )"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Heading2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.toggleLinePrefix('### ')}
              title="三级标题 (### )"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Heading3 className="w-3.5 h-3.5" />
            </button>

            <span
              className="w-px h-3.5 mx-1.5"
              style={{ backgroundColor: 'var(--dp-border-strong)' }}
            />

            <button
              type="button"
              onClick={() =>
                editorRef.current?.wrapSelection('**', '**', '加粗文字')
              }
              title="加粗 (**text**)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Bold className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                editorRef.current?.wrapSelection('*', '*', '斜体文字')
              }
              title="斜体 (*text*)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Italic className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                editorRef.current?.wrapSelection('~~', '~~', '删除线')
              }
              title="删除线 (~~text~~)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Strikethrough className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.wrapSelection('`', '`', 'code')}
              title="行内代码 (`code`)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Code className="w-3.5 h-3.5" />
            </button>

            <span
              className="w-px h-3.5 mx-1.5"
              style={{ backgroundColor: 'var(--dp-border-strong)' }}
            />

            <button
              type="button"
              onClick={() => editorRef.current?.toggleLinePrefix('> ')}
              title="引用块 (> )"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Quote className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.toggleLinePrefix('- ')}
              title="无序列表 (- )"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.toggleLinePrefix('1. ')}
              title="有序列表 (1. )"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <ListOrdered className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.toggleLinePrefix('- [ ] ')}
              title="任务列表 (- [ ] )"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <ListChecks className="w-3.5 h-3.5" />
            </button>

            <span
              className="w-px h-3.5 mx-1.5"
              style={{ backgroundColor: 'var(--dp-border-strong)' }}
            />

            <button
              type="button"
              onClick={() =>
                editorRef.current?.insertSnippet('\n```python\n\n```\n', 11)
              }
              title="插入代码块"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <FileCode2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                editorRef.current?.insertSnippet(
                  '\n| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n'
                )
              }
              title="插入 Markdown 表格"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Table2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                editorRef.current?.wrapSelection('$$\n', '\n$$', 'E = mc^2')
              }
              title="插入 LaTeX 公式块 ($$...$$)"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Sigma className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                editorRef.current?.wrapSelection('[', '](https://)', '链接文字')
              }
              title="插入链接"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Link2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => editorRef.current?.insertSnippet('\n---\n')}
              title="插入分割线"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setWordWrap((w) => !w)}
              title="切换长行自动换行 (Alt+Z)"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] transition"
              style={{
                backgroundColor: wordWrap
                  ? 'var(--dp-accent-soft)'
                  : 'transparent',
                color: wordWrap
                  ? 'var(--dp-accent)'
                  : 'var(--dp-text-muted)',
              }}
            >
              <WrapText className="w-3 h-3" />
              <span className="hidden md:inline">换行</span>
            </button>

            {viewMode === 'split' && (
              <button
                type="button"
                onClick={() => setSyncScroll((s) => !s)}
                title={
                  syncScroll
                    ? '左右同步滚动已开启（点击关闭）'
                    : '点击开启左右同步滚动'
                }
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] transition"
                style={{
                  backgroundColor: syncScroll
                    ? 'var(--dp-accent-soft)'
                    : 'transparent',
                  color: syncScroll
                    ? 'var(--dp-accent)'
                    : 'var(--dp-text-muted)',
                }}
              >
                {syncScroll ? (
                  <Link2 className="w-3 h-3" />
                ) : (
                  <Link2Off className="w-3 h-3" />
                )}
                <span className="hidden md:inline">同步滚动</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* External Disk Change Conflict Notice (only if modified externally while dirty) */}
      {externalChangedOnDisk && (
        <div className="px-3 py-1.5 border-b bg-amber-500/12 border-amber-500/30 text-amber-800 dark:text-amber-200 text-xs flex items-center justify-between gap-2 shrink-0 dp-no-print">
          <span>
            检测到磁盘上的原 Markdown 文件已被外部程序更新，当前编辑区有未保存改动。
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setExternalChangedOnDisk(false);
                setReloadTick((t) => t + 1);
              }}
              className="px-2 py-0.5 rounded bg-amber-600 text-white font-semibold hover:bg-amber-700"
            >
              加载磁盘版本
            </button>
            <button
              type="button"
              onClick={() => setExternalChangedOnDisk(false)}
              className="px-2 py-0.5 rounded border border-amber-500/40 hover:bg-amber-500/10"
            >
              保留当前编辑
            </button>
          </div>
        </div>
      )}

      {/* Save Error Banner */}
      {saveError && (
        <div className="px-3 py-1.5 border-b bg-rose-500/10 border-rose-500/30 text-rose-600 dark:text-rose-300 text-xs flex items-center justify-between gap-2 shrink-0 dp-no-print">
          <span>{saveError}</span>
          <button
            type="button"
            onClick={() => setSaveError(null)}
            className="underline"
          >
            关闭
          </button>
        </div>
      )}

      {/* Top 2px Reading Progress Indicator (in preview / split modes) */}
      {showPreview && (
        <div className="h-0.5 w-full shrink-0 bg-transparent dp-no-print">
          <div
            className="h-full transition-all duration-100"
            style={{
              width: `${scrollProgress}%`,
              backgroundColor: 'var(--dp-accent)',
            }}
          />
        </div>
      )}

      {/* Main Content Area: Source Editor, Live Split, or Full Preview */}
      <div
        ref={splitHostRef}
        className="flex-1 flex min-h-0 overflow-hidden relative"
      >
        {/* Native Markdown Source Editor Pane */}
        {showEditor && (
          <div
            style={
              viewMode === 'split'
                ? { width: `${(splitRatio * 100).toFixed(2)}%` }
                : undefined
            }
            className={`${
              viewMode === 'split' ? 'shrink-0' : 'flex-1'
            } h-full min-w-0 overflow-hidden flex flex-col`}
          >
            <Suspense
              fallback={
                <div
                  className="p-8 text-xs"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  正在初始化原生 Markdown 编辑器...
                </div>
              }
            >
              <LazyMarkdownSourceEditor
                ref={editorRef}
                value={draftContent}
                onChange={setDraftContent}
                onSaveShortcut={() => void handleSave(false)}
                theme={theme}
                fontSize={fontSize}
                wordWrap={wordWrap}
                onCursorStatusChange={onCursorStatusChange}
                onScrollRatioChange={handleEditorScrollRatio}
                onEditorReady={handleEditorReady}
              />
            </Suspense>
          </div>
        )}

        {/* Draggable Split Divider */}
        {viewMode === 'split' && (
          <div
            onMouseDown={startSplitDrag}
            onDoubleClick={() => {
              setSplitRatio(0.5);
              try {
                localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, '0.500');
              } catch {
                // ignore
              }
            }}
            title="左右拖拽调整编辑/预览比例，双击恢复 50%"
            className="w-1.5 h-full shrink-0 cursor-col-resize hover:bg-blue-500/40 transition border-x dp-no-print"
            style={{
              backgroundColor: 'var(--dp-sidebar)',
              borderColor: 'var(--dp-border-strong)',
            }}
          />
        )}

        {/* Rendered Preview Pane */}
        {showPreview && (
          <div className="flex-1 min-w-0 h-full overflow-hidden relative flex flex-col">
            {/* Floating In-Page Search Bar (Ctrl+F) */}
            {findOpen && (
              <div
                className="absolute top-3 right-6 z-30 flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border shadow-lg text-xs dp-no-print"
                style={{
                  backgroundColor: 'var(--dp-elevated)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <Search
                  className="w-3.5 h-3.5 shrink-0"
                  style={{ color: 'var(--dp-text-muted)' }}
                />
                <input
                  ref={findInputRef}
                  type="text"
                  value={findQuery}
                  onChange={(e) => setFindQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      stepFindMatch(e.shiftKey ? -1 : 1);
                    } else if (e.key === 'Escape') {
                      setFindOpen(false);
                    }
                  }}
                  placeholder="在预览中查找..."
                  className="w-40 bg-transparent outline-none text-xs"
                  style={{ color: 'var(--dp-text)' }}
                />
                <span
                  className="font-mono text-[11px] min-w-[38px] text-center"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  {findQuery.trim()
                    ? findCount > 0
                      ? `${findActiveIdx + 1}/${findCount}`
                      : '0/0'
                    : ''}
                </span>
                <button
                  type="button"
                  onClick={() => stepFindMatch(-1)}
                  disabled={findCount === 0}
                  className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35"
                >
                  <ChevronUp className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => stepFindMatch(1)}
                  disabled={findCount === 0}
                  className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35"
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setFindOpen(false)}
                  className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div
              ref={containerRef}
              onScroll={handlePreviewScroll}
              className="flex-1 overflow-y-auto px-6 sm:px-10 py-6 relative dp-print-scroll"
            >
              <div
                className={`${maxWidthClass} mx-auto`}
                style={{ fontSize: `${fontSize}px` }}
              >
                {draftContent.trim() ? (
                  <MemoizedArticleBody
                    html={rendered.html}
                    onBodyClick={handleBodyClick}
                  />
                ) : (
                  <div
                    className="py-16 text-center text-sm space-y-2"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    <div>当前 Markdown 文档为空</div>
                    {viewMode === 'preview' && (
                      <button
                        type="button"
                        onClick={() => updateViewMode('split')}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 transition"
                      >
                        进入分屏编辑
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Floating Back-to-Top Button */}
            {showBackToTop && (
              <button
                type="button"
                onClick={() =>
                  containerRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
                }
                title="回到文章顶部"
                className="absolute bottom-5 right-6 z-20 p-2 rounded-full border shadow-md transition hover:scale-105 dp-no-print"
                style={{
                  backgroundColor: 'var(--dp-elevated)',
                  borderColor: 'var(--dp-border-strong)',
                  color: 'var(--dp-text-secondary)',
                }}
              >
                <ArrowUp className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Zoomable Image Lightbox */}
      {lightboxSrc && (
        <div
          data-lightbox-modal="true"
          onClick={() => setLightboxSrc(null)}
          onWheel={(e) => {
            e.preventDefault();
            const delta = e.deltaY < 0 ? 0.15 : -0.15;
            setLightboxZoom((z) => Math.min(4.5, Math.max(0.3, z + delta)));
          }}
          className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-6 dp-no-print"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex items-center gap-2 mb-3 px-4 py-1.5 rounded-full bg-slate-900 text-white text-xs border border-slate-700"
          >
            <button
              type="button"
              onClick={() => setLightboxZoom((z) => Math.max(0.5, z - 0.25))}
              className="p-1 hover:text-sky-400"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <span className="font-mono min-w-[48px] text-center">
              {Math.round(lightboxZoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setLightboxZoom((z) => Math.min(3.5, z + 0.25))}
              className="p-1 hover:text-sky-400"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setLightboxSrc(null)}
              className="ml-2 p-1 hover:text-rose-400"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[85vh] overflow-auto bg-white rounded-xl p-3 shadow-2xl"
          >
            <img
              src={lightboxSrc}
              alt="放大预览"
              style={{
                transform: `scale(${lightboxZoom})`,
                transformOrigin: 'top center',
              }}
              className="max-w-full h-auto"
            />
          </div>
        </div>
      )}
    </div>
  );
};
