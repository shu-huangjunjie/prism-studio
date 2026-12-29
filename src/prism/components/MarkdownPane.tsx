import React, {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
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
  Clipboard,
  Code,
  Columns2,
  Copy,
  Eye,
  FileCode2,
  FileDown,
  FolderOpen,
  Globe,
  Heading1,
  Heading2,
  Heading3,
  ImagePlus,
  Italic,
  Link2,
  Link2Off,
  List,
  ListChecks,
  ListOrdered,
  Loader2,
  Minus,
  MoveHorizontal,
  Pencil,
  Plus,
  Printer,
  Quote,
  Redo2,
  RefreshCw,
  RotateCcw,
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
  exportMarkdownToPdf,
  importClipboardMarkdownImages,
  importMarkdownImage,
  inspectPath,
  isTauriRuntime,
  openInContextVault,
  pickImageFiles,
  pickSaveDocument,
  pickSavePdfFile,
  readMarkdownDocument,
  revealInExplorer,
  saveTextDocument,
} from '@/api/client';
import type { CodeJumpTarget } from '@/components/CodeEditorPane';
import type { MarkdownEditorHandle } from '@/components/MarkdownSourceEditor';
import type { EditorCursorStatus } from '@/components/StatusBar';
import type {
  ContentWidth,
  ExportMarkdownPdfResult,
  HeadingItem,
  MarkdownDocument,
  MarkdownImageCopyMode,
  MarkdownPdfExportOptions,
  MarkdownPdfMargins,
  MarkdownPdfOrientation,
  MarkdownPdfPageSize,
  MarkdownPdfTheme,
  RuntimeProfile,
  SaveResult,
  ThemeMode,
} from '@/types';
import {
  encodeMarkdownImageHref,
  extensionFromImageMime,
  extractImageFilesFromDataTransfer,
  formatMarkdownImageInsertion,
  isImageFilePath,
  type MarkdownImageSnippetItem,
  parseSidebarDraggedFile,
  PRISM_SIDEBAR_FILE_MIME,
  readBlobAsBase64,
} from '@/utils/markdownImageUtils';
import {
  buildMarkdownPdfHtml,
  loadMarkdownPdfOptions,
  saveMarkdownPdfOptions,
  suggestPdfFileName,
  suggestSiblingPdfPath,
} from '@/utils/markdownPdfExport';
import { renderMarkdownToHtml } from '@/utils/markdownRenderer';
import {
  appendAssetVersion,
  buildAssetStreamUrl,
  formatFileSize,
  slashToWindowsPath,
} from '@/utils/pathUtils';
import { isStaticRasterImagePath } from '@/utils/sharpImageRenderer';
import {
  isPathInsideRoot,
  normalizePathKey,
  pathsEqual,
} from '@/utils/workspaceUtils';

const LazyMarkdownSourceEditor = React.lazy(
  () => import('@/components/MarkdownSourceEditor')
);

export type MarkdownViewMode = 'preview' | 'split' | 'source';

export const MIN_MARKDOWN_ZOOM = 0.5;
export const MAX_MARKDOWN_ZOOM = 2.5;
export const MIN_MARKDOWN_WIDTH_PX = 600;
export const MAX_MARKDOWN_WIDTH_PX = 2000;
export const MARKDOWN_WIDE_PRESET_PX = 1280;
export const DEFAULT_MARKDOWN_MARGIN_PX = 28;
export const MIN_MARKDOWN_MARGIN_PX = 12;
export const MAX_MARKDOWN_MARGIN_PX = 200;

export const MARKDOWN_WIDTH_PRESETS_PX: Record<ContentWidth, number | null> = {
  narrow: 760,
  comfortable: 960,
  wide: null,
};

export function clampMarkdownZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(
    MAX_MARKDOWN_ZOOM,
    Math.max(MIN_MARKDOWN_ZOOM, Math.round(value * 100) / 100)
  );
}

const VIEW_MODE_STORAGE_KEY = 'prism_md_view_mode_v1';
const SPLIT_RATIO_STORAGE_KEY = 'prism_md_split_ratio_v1';
const AUTO_SAVE_STORAGE_KEY = 'prism_md_auto_save_v1';
const IMAGE_COPY_MODE_STORAGE_KEY = 'prism_md_image_copy_mode_v1';

function loadSavedImageCopyMode(): MarkdownImageCopyMode {
  try {
    const raw = localStorage.getItem(IMAGE_COPY_MODE_STORAGE_KEY);
    if (raw === 'smart' || raw === 'always_copy' || raw === 'relative_only') {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'smart';
}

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
  previewZoom?: number;
  onChangePreviewZoom?: (nextZoom: number) => void;
  onResetPreviewZoom?: () => void;
  onChangeContentWidth?: (nextWidth: ContentWidth) => void;
  markdownWidthPx?: number | null;
  onChangeMarkdownWidthPx?: (nextWidthPx: number | null) => void;
  markdownMarginPx?: number;
  onChangeMarkdownMarginPx?: (nextMarginPx: number) => void;
  onViewModeChange?: (mode: MarkdownViewMode) => void;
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
      className="dp-markdown-body"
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
  previewZoom,
  onChangePreviewZoom,
  onResetPreviewZoom,
  onChangeContentWidth,
  markdownWidthPx,
  onChangeMarkdownWidthPx,
  markdownMarginPx,
  onChangeMarkdownMarginPx,
  onViewModeChange,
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
  const [imageRevs, setImageRevs] = useState<Record<string, number>>({});
  const [imageGlobalRev, setImageGlobalRev] = useState<number>(0);
  const localImagePathsRef = useRef<string[]>([]);
  const knownImageMetaRef = useRef<
    Map<string, { modifiedMs: number; sizeBytes: number }>
  >(new Map());
  const imageCheckInFlightRef = useRef<boolean>(false);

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
  const [lightboxZoom, setLightboxZoom] = useState<number | 'fit'>('fit');
  const [lightboxDims, setLightboxDims] = useState<{ w: number; h: number } | null>(
    null
  );

  // Reading UX enhancements: progress bar, back-to-top, copy toast, in-page search
  const [scrollProgress, setScrollProgress] = useState(0);
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [copiedSource, setCopiedSource] = useState(false);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCount, setFindCount] = useState(0);
  const [findActiveIdx, setFindActiveIdx] = useState(0);

  // Word-style whole-page preview zoom & adjustable page width / side margins
  const [localPreviewZoom, setLocalPreviewZoom] = useState<number>(() =>
    clampMarkdownZoom(previewZoom ?? 1)
  );
  const [localContentWidth, setLocalContentWidth] =
    useState<ContentWidth>(contentWidth);
  const [localWidthPx, setLocalWidthPx] = useState<number | null>(
    markdownWidthPx ?? null
  );
  const [localMarginPx, setLocalMarginPx] = useState<number>(
    markdownMarginPx ?? DEFAULT_MARKDOWN_MARGIN_PX
  );
  const [layoutPopoverOpen, setLayoutPopoverOpen] = useState(false);

  // Word-like direct image insertion state (picker / Ctrl+V paste / drag-drop / URL)
  const [imagePopoverOpen, setImagePopoverOpen] = useState(false);
  const [isInsertingImage, setIsInsertingImage] = useState(false);
  const [imageCopyMode, setImageCopyMode] = useState<MarkdownImageCopyMode>(
    loadSavedImageCopyMode
  );
  const [imageUrlDraft, setImageUrlDraft] = useState('');
  const [imageAltDraft, setImageAltDraft] = useState('');
  const [editorDragActive, setEditorDragActive] = useState(false);

  // Direct Markdown -> PDF export popover & status state
  const [pdfPopoverOpen, setPdfPopoverOpen] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [pdfOptions, setPdfOptions] = useState<MarkdownPdfExportOptions>(
    loadMarkdownPdfOptions
  );
  const [exportedPdfBanner, setExportedPdfBanner] =
    useState<ExportMarkdownPdfResult | null>(null);

  useEffect(() => {
    setLocalContentWidth(contentWidth);
  }, [contentWidth]);

  useEffect(() => {
    if (previewZoom !== undefined) {
      setLocalPreviewZoom(clampMarkdownZoom(previewZoom));
    }
  }, [previewZoom]);

  useEffect(() => {
    if (markdownWidthPx !== undefined) {
      setLocalWidthPx(markdownWidthPx);
    }
  }, [markdownWidthPx]);

  useEffect(() => {
    if (markdownMarginPx !== undefined) {
      setLocalMarginPx(markdownMarginPx);
    }
  }, [markdownMarginPx]);

  const effectivePreviewZoom = clampMarkdownZoom(
    onChangePreviewZoom && previewZoom !== undefined
      ? previewZoom
      : localPreviewZoom
  );
  const effectiveContentWidth = onChangeContentWidth
    ? contentWidth
    : localContentWidth;
  const effectiveCustomWidthPx = onChangeMarkdownWidthPx
    ? (markdownWidthPx ?? null)
    : localWidthPx;
  const effectiveMarginPx = Math.min(
    MAX_MARKDOWN_MARGIN_PX,
    Math.max(
      MIN_MARKDOWN_MARGIN_PX,
      Math.round(
        onChangeMarkdownMarginPx && markdownMarginPx !== undefined
          ? markdownMarginPx
          : localMarginPx
      )
    )
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const zoomSurfaceRef = useRef<HTMLDivElement>(null);
  const layoutPopoverRef = useRef<HTMLDivElement>(null);
  const pdfPopoverRef = useRef<HTMLDivElement>(null);
  const imagePopoverRef = useRef<HTMLDivElement>(null);
  const imageTriggerRef = useRef<HTMLButtonElement>(null);
  const hiddenImageInputRef = useRef<HTMLInputElement>(null);
  const draftContentRef = useRef<string>(draftContent);
  draftContentRef.current = draftContent;
  const previewZoomRef = useRef<number>(effectivePreviewZoom);
  const prevAppliedZoomRef = useRef<number>(effectivePreviewZoom);
  const previewWheelAccumRef = useRef<number>(0);
  const pendingZoomAnchorRef = useRef<{
    fraction: number;
    anchorY: number;
  } | null>(null);
  previewZoomRef.current = effectivePreviewZoom;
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
      setExportedPdfBanner(null);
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
    setExportedPdfBanner(null);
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

  const bumpEmbeddedImageRevs = useCallback(
    (
      updates: Array<{
        path: string;
        rev: number;
      }>,
      notify = true
    ) => {
      if (updates.length === 0) return;
      const revByKey = new Map<string, number>();
      setImageRevs((prev) => {
        const next = { ...prev };
        for (const item of updates) {
          const key = normalizePathKey(item.path);
          if (!key) continue;
          const prevRev = next[key] ?? 0;
          const chosen = Math.max(prevRev + 1, item.rev);
          next[key] = chosen;
          revByKey.set(key, chosen);
        }
        return next;
      });
      if (assetBaseUrl) {
        setLightboxSrc((prevSrc) => {
          if (!prevSrc) return prevSrc;
          const baseOnly = prevSrc.split('?')[0].split('#')[0];
          for (const item of updates) {
            const key = normalizePathKey(item.path);
            const expectedBase = buildAssetStreamUrl(
              assetBaseUrl,
              item.path.replace(/\\/g, '/')
            );
            if (
              baseOnly.toLowerCase() === expectedBase.toLowerCase()
            ) {
              return appendAssetVersion(
                prevSrc,
                revByKey.get(key) ?? item.rev
              );
            }
          }
          return prevSrc;
        });
      }
      if (notify) {
        showToast('图片已同步最新修改');
      }
    },
    [assetBaseUrl, showToast]
  );

  // Check disk mtime/size of local images referenced by this Markdown doc and refresh only changed ones
  const checkEmbeddedImagesOnDisk = useCallback(
    async (opts?: { targetPaths?: string[]; forceOnMatch?: boolean; seedOnly?: boolean }) => {
      if (!isTauriRuntime() || imageCheckInFlightRef.current) return;
      const docImages = localImagePathsRef.current;
      if (docImages.length === 0) return;

      let candidates = docImages;
      if (opts?.targetPaths && opts.targetPaths.length > 0) {
        const targetKeys = new Set(
          opts.targetPaths.map((p) => normalizePathKey(p)).filter(Boolean)
        );
        candidates = docImages.filter((p) => targetKeys.has(normalizePathKey(p)));
        if (candidates.length === 0) return;
      }

      imageCheckInFlightRef.current = true;
      try {
        const toInspect = candidates.slice(0, 30);
        const results = await Promise.all(
          toInspect.map(async (slashPath) => {
            try {
              const desc = await inspectPath(slashToWindowsPath(slashPath));
              return { slashPath, desc };
            } catch {
              return { slashPath, desc: null };
            }
          })
        );

        const changed: Array<{ path: string; rev: number }> = [];
        const zeroByteRetryPaths: string[] = [];
        for (const { slashPath, desc } of results) {
          if (!desc) continue;
          const key = normalizePathKey(slashPath);
          const prev = knownImageMetaRef.current.get(key);
          knownImageMetaRef.current.set(key, {
            modifiedMs: desc.modifiedMs,
            sizeBytes: desc.sizeBytes,
          });
          if (opts?.seedOnly) continue;
          if (desc.sizeBytes === 0) {
            if (opts?.forceOnMatch) {
              zeroByteRetryPaths.push(slashPath);
            }
            continue;
          }
          const metaChanged =
            prev !== undefined &&
            (prev.modifiedMs !== desc.modifiedMs ||
              prev.sizeBytes !== desc.sizeBytes);
          if (metaChanged || opts?.forceOnMatch) {
            changed.push({
              path: slashPath,
              rev: desc.modifiedMs || Date.now(),
            });
          }
        }
        if (changed.length > 0) {
          bumpEmbeddedImageRevs(changed, true);
        }
        if (zeroByteRetryPaths.length > 0) {
          window.setTimeout(() => {
            void checkEmbeddedImagesOnDisk({
              targetPaths: zeroByteRetryPaths,
              forceOnMatch: true,
            });
          }, 280);
        }
      } finally {
        imageCheckInFlightRef.current = false;
      }
    },
    [bumpEmbeddedImageRevs]
  );

  // Real-time OS file-content & directory listeners (kernel ReadDirectoryChangesW)
  useEffect(() => {
    if (isScratchpad || !isTauriRuntime()) return;
    let disposed = false;
    let unlistenModified: (() => void) | undefined;
    let unlistenTree: (() => void) | undefined;
    let checkTimer: number | null = null;
    let imageTimer: number | null = null;
    const pendingImagePaths = new Set<string>();
    let pendingForceImages = false;

    const scheduleCheck = (delayMs: number) => {
      if (Date.now() - lastLocalSaveAtRef.current < 1400) return;
      if (checkTimer !== null) window.clearTimeout(checkTimer);
      checkTimer = window.setTimeout(() => {
        checkTimer = null;
        void checkDiskForExternalUpdate();
      }, delayMs);
    };

    const scheduleImageCheck = (
      delayMs: number,
      paths: string[],
      forceOnMatch: boolean
    ) => {
      for (const p of paths) pendingImagePaths.add(p);
      if (forceOnMatch) pendingForceImages = true;
      if (imageTimer !== null) window.clearTimeout(imageTimer);
      imageTimer = window.setTimeout(() => {
        imageTimer = null;
        const batch = Array.from(pendingImagePaths);
        const force = pendingForceImages;
        pendingImagePaths.clear();
        pendingForceImages = false;
        void checkEmbeddedImagesOnDisk({
          targetPaths: batch.length > 0 ? batch : undefined,
          forceOnMatch: force,
        });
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

        // Also live-reload any embedded local image modified externally (e.g. regenerated PNG/SVG)
        const docImages = localImagePathsRef.current;
        if (docImages.length > 0) {
          if (changedPaths.length > 0) {
            const docImageKeys = new Set(
              docImages.map((p) => normalizePathKey(p))
            );
            const matchedImgs = changedPaths.filter(
              (p) =>
                isImageFilePath(p) && docImageKeys.has(normalizePathKey(p))
            );
            if (matchedImgs.length > 0) {
              scheduleImageCheck(180, matchedImgs, true);
            }
          } else if (
            rootPath &&
            (isPathInsideRoot(filePath, rootPath) ||
              docImages.some((imgPath) =>
                isPathInsideRoot(slashToWindowsPath(imgPath), rootPath)
              ))
          ) {
            scheduleImageCheck(220, [], false);
          }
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
      if (
        changedRoot &&
        localImagePathsRef.current.length > 0 &&
        (isPathInsideRoot(filePath, changedRoot) ||
          localImagePathsRef.current.some((imgPath) =>
            isPathInsideRoot(slashToWindowsPath(imgPath), changedRoot)
          ))
      ) {
        scheduleImageCheck(260, [], false);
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
      if (imageTimer !== null) window.clearTimeout(imageTimer);
    };
  }, [
    checkDiskForExternalUpdate,
    checkEmbeddedImagesOnDisk,
    filePath,
    isScratchpad,
  ]);

  // Immediate refresh check when Agent mutates files, window regains focus, or user switches back to this tab
  useEffect(() => {
    if (isScratchpad || !doc || externalCheckTick <= 0) return;
    void checkDiskForExternalUpdate();
    void checkEmbeddedImagesOnDisk();
  }, [
    checkDiskForExternalUpdate,
    checkEmbeddedImagesOnDisk,
    doc,
    externalCheckTick,
    isScratchpad,
  ]);

  const prevActiveRef = useRef<boolean>(isActive);
  useEffect(() => {
    const becameActive = isActive && !prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (becameActive && !isScratchpad && doc) {
      void checkDiskForExternalUpdate();
      void checkEmbeddedImagesOnDisk();
    }
  }, [
    checkDiskForExternalUpdate,
    checkEmbeddedImagesOnDisk,
    doc,
    isActive,
    isScratchpad,
  ]);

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
    setImageGlobalRev((v) => Math.max(v + 1, Date.now()));
    showToast('已从磁盘刷新');
  }, [isDirty, isScratchpad, showToast]);

  const rendered = useMemo(() => {
    if (!doc) {
      return { html: '', headings: [], localImagePaths: [] as string[] };
    }
    return renderMarkdownToHtml(
      previewContent,
      doc.parentSlashPath,
      assetBaseUrl,
      {
        defaultVersion: imageGlobalRev,
        byPath: imageRevs,
      }
    );
  }, [doc, previewContent, assetBaseUrl, imageGlobalRev, imageRevs]);

  localImagePathsRef.current = rendered.localImagePaths;

  const localImagesSignature = useMemo(
    () => rendered.localImagePaths.join('\n'),
    [rendered.localImagePaths]
  );

  // Seed initial mtime/size baseline for embedded local images so future focus/watcher diffs are flicker-free
  useEffect(() => {
    if (!localImagesSignature) return;
    void checkEmbeddedImagesOnDisk({ seedOnly: true });
  }, [checkEmbeddedImagesOnDisk, localImagesSignature]);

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
        setLightboxZoom('fit');
        setLightboxDims(
          imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0
            ? { w: imgEl.naturalWidth, h: imgEl.naturalHeight }
            : null
        );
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

  const applyPreviewZoom = useCallback(
    (nextRaw: number, anchorClientY?: number) => {
      const nextZoom = clampMarkdownZoom(nextRaw);
      if (Math.abs(nextZoom - previewZoomRef.current) < 0.001) return;

      const host = containerRef.current;
      const surface = zoomSurfaceRef.current;
      if (host && surface) {
        const hostRect = host.getBoundingClientRect();
        const surfaceRect = surface.getBoundingClientRect();
        const anchorY =
          anchorClientY !== undefined
            ? Math.min(host.clientHeight, Math.max(0, anchorClientY - hostRect.top))
            : host.clientHeight * 0.25;
        if (surfaceRect.height > 0) {
          const surfaceTopInScroll = surfaceRect.top - hostRect.top + host.scrollTop;
          const docY = host.scrollTop + anchorY - surfaceTopInScroll;
          pendingZoomAnchorRef.current = {
            fraction: Math.min(1, Math.max(0, docY / surfaceRect.height)),
            anchorY,
          };
        }
      }

      if (onChangePreviewZoom) {
        onChangePreviewZoom(nextZoom);
      } else {
        setLocalPreviewZoom(nextZoom);
      }
    },
    [onChangePreviewZoom]
  );

  const stepPreviewZoom = useCallback(
    (delta: number, anchorClientY?: number) => {
      applyPreviewZoom(previewZoomRef.current + delta, anchorClientY);
    },
    [applyPreviewZoom]
  );

  const resetPreviewZoom = useCallback(() => {
    if (onResetPreviewZoom) {
      onResetPreviewZoom();
    } else {
      applyPreviewZoom(1);
    }
  }, [applyPreviewZoom, onResetPreviewZoom]);

  const setContentWidthSafe = useCallback(
    (next: ContentWidth) => {
      if (onChangeContentWidth) onChangeContentWidth(next);
      else setLocalContentWidth(next);
    },
    [onChangeContentWidth]
  );

  const setCustomWidthPxSafe = useCallback(
    (next: number | null) => {
      const clamped =
        next === null
          ? null
          : Math.min(
              MAX_MARKDOWN_WIDTH_PX,
              Math.max(MIN_MARKDOWN_WIDTH_PX, Math.round(next / 10) * 10)
            );
      if (onChangeMarkdownWidthPx) onChangeMarkdownWidthPx(clamped);
      else setLocalWidthPx(clamped);
    },
    [onChangeMarkdownWidthPx]
  );

  const setMarginPxSafe = useCallback(
    (next: number) => {
      const clamped = Math.min(
        MAX_MARKDOWN_MARGIN_PX,
        Math.max(MIN_MARKDOWN_MARGIN_PX, Math.round(next))
      );
      if (onChangeMarkdownMarginPx) onChangeMarkdownMarginPx(clamped);
      else setLocalMarginPx(clamped);
    },
    [onChangeMarkdownMarginPx]
  );

  const selectLayoutPreset = useCallback(
    (preset: 'narrow' | 'comfortable' | 'wide1280' | 'full') => {
      if (preset === 'wide1280') {
        setContentWidthSafe('comfortable');
        setCustomWidthPxSafe(MARKDOWN_WIDE_PRESET_PX);
      } else if (preset === 'full') {
        setCustomWidthPxSafe(null);
        setContentWidthSafe('wide');
      } else {
        setCustomWidthPxSafe(null);
        setContentWidthSafe(preset);
      }
    },
    [setContentWidthSafe, setCustomWidthPxSafe]
  );

  // Sync active Markdown view mode back to PrismWorkbench so TopBar/StatusBar zoom matches Preview
  useEffect(() => {
    if (isActive) {
      onViewModeChange?.(viewMode);
    }
  }, [isActive, onViewModeChange, viewMode]);

  // Close page width / margin popover on outside click or Escape
  useEffect(() => {
    if (!layoutPopoverOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        layoutPopoverRef.current &&
        !layoutPopoverRef.current.contains(e.target as Node)
      ) {
        setLayoutPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLayoutPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [layoutPopoverOpen]);

  // Close layout popover when leaving preview mode
  useEffect(() => {
    if (viewMode !== 'preview' && layoutPopoverOpen) {
      setLayoutPopoverOpen(false);
    }
  }, [layoutPopoverOpen, viewMode]);

  // Close export-PDF popover on outside click or Escape
  useEffect(() => {
    if (!pdfPopoverOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        pdfPopoverRef.current &&
        !pdfPopoverRef.current.contains(e.target as Node)
      ) {
        setPdfPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPdfPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [pdfPopoverOpen]);

  // Close insert-image popover on outside click, Escape, or leaving editor modes
  useEffect(() => {
    if (!imagePopoverOpen) return;
    if (viewMode === 'preview') {
      setImagePopoverOpen(false);
      return;
    }
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        imagePopoverRef.current?.contains(target) ||
        imageTriggerRef.current?.contains(target)
      ) {
        return;
      }
      setImagePopoverOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setImagePopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [imagePopoverOpen, viewMode]);

  const showQuickToast = useCallback((message: string, durationMs = 2400) => {
    setSaveToast(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setSaveToast(null);
    }, durationMs);
  }, []);

  const updateImageCopyMode = useCallback((nextMode: MarkdownImageCopyMode) => {
    setImageCopyMode(nextMode);
    try {
      localStorage.setItem(IMAGE_COPY_MODE_STORAGE_KEY, nextMode);
    } catch {
      // ignore
    }
  }, []);

  const updatePdfOptions = useCallback(
    (patch: Partial<MarkdownPdfExportOptions>) => {
      setPdfOptions((prev) => {
        const next = { ...prev, ...patch };
        saveMarkdownPdfOptions(next);
        return next;
      });
    },
    []
  );

  const handleExportPdf = useCallback(
    async (mode: 'pick' | 'same-dir') => {
      if (isExportingPdf) return;
      const docName = doc?.name || initialName || 'document.md';
      const defaultPdfName = suggestPdfFileName(docName);
      const initialDir = doc?.parentSlashPath
        ? slashToWindowsPath(doc.parentSlashPath)
        : defaultSaveDir ?? null;

      let outputPdfPath: string | null = null;
      if (mode === 'same-dir' && !isScratchpad && doc?.path) {
        outputPdfPath = suggestSiblingPdfPath(doc.path);
      } else if (isTauriRuntime()) {
        try {
          outputPdfPath = await pickSavePdfFile(initialDir, defaultPdfName);
        } catch (err) {
          setSaveError(`选择 PDF 保存路径失败：${String(err)}`);
          return;
        }
      } else {
        outputPdfPath =
          (!isScratchpad && doc?.path
            ? suggestSiblingPdfPath(doc.path)
            : null) || defaultPdfName;
      }

      if (!outputPdfPath) return;

      setPdfPopoverOpen(false);
      setIsExportingPdf(true);
      setSaveError(null);
      setExportedPdfBanner(null);

      try {
        const htmlDocument = await buildMarkdownPdfHtml({
          markdown: draftContentRef.current,
          docTitle: docName,
          parentSlashPath: doc?.parentSlashPath || '',
          assetBaseUrl,
          options: pdfOptions,
          cachedMermaidSvgs: mermaidSvgCache,
        });

        const result = await exportMarkdownToPdf({
          htmlDocument,
          outputPdfPath,
          markdownPath: !isScratchpad && doc?.path ? doc.path : null,
        });

        setExportedPdfBanner(result);
        showQuickToast(`已导出 PDF → ${result.fileName}`, 3200);
        if (pdfOptions.openAfterExport) {
          onOpenLocalPath(result.pdfPath);
        }
      } catch (err) {
        setSaveError(`导出 PDF 失败：${String(err)}`);
      } finally {
        setIsExportingPdf(false);
      }
    },
    [
      assetBaseUrl,
      defaultSaveDir,
      doc?.name,
      doc?.parentSlashPath,
      doc?.path,
      initialName,
      isExportingPdf,
      isScratchpad,
      onOpenLocalPath,
      pdfOptions,
      showQuickToast,
    ]
  );

  const resolveImageTargetMarkdownPath = useCallback((): string | null => {
    if (!isScratchpad && doc?.path) {
      return doc.path;
    }
    if (defaultSaveDir) {
      return defaultSaveDir;
    }
    if (!isTauriRuntime()) {
      return doc?.path || filePath || 'demo/welcome.md';
    }
    return null;
  }, [defaultSaveDir, doc?.path, filePath, isScratchpad]);

  const insertImageItemsIntoEditor = useCallback(
    (items: MarkdownImageSnippetItem[], toastMessage: string) => {
      if (items.length === 0) return;
      if (editorRef.current?.insertImages) {
        editorRef.current.insertImages(items);
      } else {
        const cur = draftContentRef.current;
        const formatted = formatMarkdownImageInsertion(
          cur,
          cur.length,
          cur.length,
          items
        );
        const next = `${cur}${formatted.text}`;
        setDraftContent(next);
        setPreviewContent(next);
      }
      setSaveError(null);
      showQuickToast(toastMessage);
    },
    [showQuickToast]
  );

  const handleInsertLocalImagePaths = useCallback(
    async (paths: string[]) => {
      const validPaths = paths.filter((p) => p && isImageFilePath(p));
      if (validPaths.length === 0) return;

      const targetMdPath = resolveImageTargetMarkdownPath();
      if (!targetMdPath) {
        setSaveError('临时草稿尚未指定保存目录，请先点击「另存为」后再插入本地图片。');
        return;
      }

      setIsInsertingImage(true);
      setSaveError(null);
      try {
        const snippets: MarkdownImageSnippetItem[] = [];
        let copiedCount = 0;
        let lastRel = '';
        for (const srcPath of validPaths) {
          const imported = await importMarkdownImage({
            markdownPath: targetMdPath,
            sourcePath: srcPath,
            copyMode: imageCopyMode,
          });
          snippets.push({
            alt: imported.altText || '图片说明',
            href: imported.markdownHref,
          });
          if (imported.copied) copiedCount += 1;
          lastRel = imported.relativePath;
        }
        const toastMsg =
          snippets.length === 1
            ? copiedCount > 0
              ? `已保存并插入 → ${lastRel}`
              : `已插入图片 → ${lastRel}`
            : `已插入 ${snippets.length} 张图片`;
        insertImageItemsIntoEditor(snippets, toastMsg);
      } catch (err) {
        setSaveError(`插入图片失败：${String(err)}`);
      } finally {
        setIsInsertingImage(false);
      }
    },
    [imageCopyMode, insertImageItemsIntoEditor, resolveImageTargetMarkdownPath]
  );

  const handleInsertImageBlobs = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const targetMdPath = resolveImageTargetMarkdownPath();
      if (!targetMdPath) {
        setSaveError('临时草稿尚未指定保存目录，请先点击「另存为」后再粘贴图片。');
        return;
      }

      setIsInsertingImage(true);
      setSaveError(null);
      try {
        const snippets: MarkdownImageSnippetItem[] = [];
        let lastRel = '';
        for (const file of files) {
          const base64Data = await readBlobAsBase64(file);
          const ext = extensionFromImageMime(file.type || '');
          const suggestedName =
            file.name && file.name.includes('.') ? file.name : `image.${ext}`;
          const imported = await importMarkdownImage({
            markdownPath: targetMdPath,
            base64Data,
            suggestedName,
            copyMode: imageCopyMode,
          });
          snippets.push({
            alt: imported.altText || '图片说明',
            href: imported.markdownHref,
          });
          lastRel = imported.relativePath;
        }
        const toastMsg =
          snippets.length === 1
            ? `已保存并插入 → ${lastRel}`
            : `已保存并插入 ${snippets.length} 张图片`;
        insertImageItemsIntoEditor(snippets, toastMsg);
      } catch (err) {
        setSaveError(`保存粘贴图片失败：${String(err)}`);
      } finally {
        setIsInsertingImage(false);
      }
    },
    [imageCopyMode, insertImageItemsIntoEditor, resolveImageTargetMarkdownPath]
  );

  const handlePasteClipboardImage = useCallback(
    async (silentWhenEmpty = false) => {
      const targetMdPath = resolveImageTargetMarkdownPath();
      if (!targetMdPath) {
        setSaveError('临时草稿尚未指定保存目录，请先点击「另存为」后再粘贴图片。');
        return;
      }

      setImagePopoverOpen(false);
      setIsInsertingImage(true);
      setSaveError(null);
      try {
        if (isTauriRuntime()) {
          const importedList = await importClipboardMarkdownImages(
            targetMdPath,
            imageCopyMode
          );
          if (importedList.length > 0) {
            const snippets = importedList.map((item) => ({
              alt: item.altText || '图片说明',
              href: item.markdownHref,
            }));
            const msg =
              snippets.length === 1
                ? `已粘贴图片 → ${importedList[0].relativePath}`
                : `已粘贴 ${snippets.length} 张图片`;
            insertImageItemsIntoEditor(snippets, msg);
            return;
          }
        } else if (
          typeof navigator !== 'undefined' &&
          navigator.clipboard &&
          'read' in navigator.clipboard &&
          typeof navigator.clipboard.read === 'function'
        ) {
          const clipItems = await navigator.clipboard.read();
          const blobs: File[] = [];
          for (const clipItem of clipItems) {
            const imgType = clipItem.types.find((t) => t.startsWith('image/'));
            if (imgType) {
              const blob = await clipItem.getType(imgType);
              const ext = extensionFromImageMime(imgType);
              blobs.push(new File([blob], `image.${ext}`, { type: imgType }));
            }
          }
          if (blobs.length > 0) {
            await handleInsertImageBlobs(blobs);
            return;
          }
        }

        if (!silentWhenEmpty) {
          showQuickToast('剪贴板暂无图片，可先截图再按 Ctrl+V');
        }
      } catch (err) {
        if (!silentWhenEmpty) {
          setSaveError(`读取剪贴板图片失败：${String(err)}`);
        }
      } finally {
        setIsInsertingImage(false);
      }
    },
    [
      handleInsertImageBlobs,
      imageCopyMode,
      insertImageItemsIntoEditor,
      resolveImageTargetMarkdownPath,
      showQuickToast,
    ]
  );

  const handlePickLocalImages = useCallback(async () => {
    setImagePopoverOpen(false);
    if (isTauriRuntime()) {
      const initialDir = doc?.parentSlashPath
        ? slashToWindowsPath(doc.parentSlashPath)
        : defaultSaveDir ?? null;
      try {
        const pickedPaths = await pickImageFiles(initialDir);
        if (pickedPaths.length > 0) {
          await handleInsertLocalImagePaths(pickedPaths);
        }
      } catch (err) {
        setSaveError(`选择图片失败：${String(err)}`);
      }
    } else {
      hiddenImageInputRef.current?.click();
    }
  }, [defaultSaveDir, doc?.parentSlashPath, handleInsertLocalImagePaths]);

  const handleInsertImageUrl = useCallback(() => {
    const rawUrl = imageUrlDraft.trim();
    if (!rawUrl) return;
    const href = encodeMarkdownImageHref(rawUrl);
    const alt = imageAltDraft.trim() || '图片说明';
    insertImageItemsIntoEditor([{ alt, href }], '已插入图片链接');
    setImageUrlDraft('');
    setImageAltDraft('');
    setImagePopoverOpen(false);
  }, [imageAltDraft, imageUrlDraft, insertImageItemsIntoEditor]);

  // Listen for native Tauri Explorer image drops forwarded from PrismWorkbench when editing this document
  useEffect(() => {
    if (!isActive || viewMode === 'preview') return;
    const onExternalImageDrop = (e: Event) => {
      const detail = (e as CustomEvent<{ tabId?: string; paths?: string[] }>).detail;
      if (!detail?.paths || detail.paths.length === 0) return;
      if (detail.tabId && detail.tabId !== tabId) return;
      void handleInsertLocalImagePaths(detail.paths);
    };
    window.addEventListener('prism://insert-markdown-images', onExternalImageDrop);
    return () => {
      window.removeEventListener('prism://insert-markdown-images', onExternalImageDrop);
    };
  }, [handleInsertLocalImagePaths, isActive, tabId, viewMode]);

  // Keep the reading anchor locked when zooming via Ctrl+wheel, toolbar buttons, or shortcuts
  useLayoutEffect(() => {
    const prevZoom = prevAppliedZoomRef.current;
    prevAppliedZoomRef.current = effectivePreviewZoom;
    const host = containerRef.current;
    const surface = zoomSurfaceRef.current;
    const pending = pendingZoomAnchorRef.current;
    pendingZoomAnchorRef.current = null;
    if (!host || !surface) return;

    if (pending) {
      const hostRect = host.getBoundingClientRect();
      const surfaceRect = surface.getBoundingClientRect();
      if (surfaceRect.height > 0) {
        const surfaceTopInScroll = surfaceRect.top - hostRect.top + host.scrollTop;
        const nextTop =
          surfaceTopInScroll + pending.fraction * surfaceRect.height - pending.anchorY;
        host.scrollTop = Math.max(0, nextTop);
      }
    } else if (Math.abs(effectivePreviewZoom - prevZoom) >= 0.001 && host.scrollTop > 0) {
      const anchorY = host.clientHeight * 0.25;
      host.scrollTop = Math.max(
        0,
        (host.scrollTop + anchorY) * (effectivePreviewZoom / prevZoom) - anchorY
      );
    }
  }, [effectivePreviewZoom]);

  // Native non-passive wheel listener for smooth Word-style whole-page preview zoom (Ctrl + Wheel)
  const hasLoadedDoc = Boolean(doc);
  useEffect(() => {
    const host = containerRef.current;
    if (!hasLoadedDoc || viewMode === 'source' || !host) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) {
        previewWheelAccumRef.current = 0;
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY === 0) return;

      if (Math.abs(e.deltaY) >= 40) {
        previewWheelAccumRef.current = 0;
        stepPreviewZoom(e.deltaY < 0 ? 0.1 : -0.1, e.clientY);
      } else {
        previewWheelAccumRef.current += e.deltaY;
        if (Math.abs(previewWheelAccumRef.current) >= 24) {
          const dir = previewWheelAccumRef.current < 0 ? 1 : -1;
          previewWheelAccumRef.current = 0;
          stepPreviewZoom(dir * 0.05, e.clientY);
        }
      }
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      host.removeEventListener('wheel', onWheel);
    };
  }, [hasLoadedDoc, viewMode, stepPreviewZoom]);

  const effectiveBaseWidthPx =
    viewMode === 'split'
      ? null
      : effectiveCustomWidthPx !== null
        ? effectiveCustomWidthPx
        : MARKDOWN_WIDTH_PRESETS_PX[effectiveContentWidth];

  const scaledOuterMaxWidthCss =
    effectiveBaseWidthPx === null
      ? 'none'
      : `${Math.round(effectiveBaseWidthPx * effectivePreviewZoom)}px`;

  const horizontalPaddingPx =
    viewMode === 'split' ? Math.min(effectiveMarginPx, 24) : effectiveMarginPx;

  const activeLayoutPreset: 'narrow' | 'comfortable' | 'wide1280' | 'full' | 'custom' =
    effectiveCustomWidthPx !== null
      ? effectiveCustomWidthPx === MARKDOWN_WIDE_PRESET_PX
        ? 'wide1280'
        : 'custom'
      : effectiveContentWidth === 'narrow'
        ? 'narrow'
        : effectiveContentWidth === 'wide'
          ? 'full'
          : 'comfortable';

  const layoutButtonLabel =
    activeLayoutPreset === 'narrow'
      ? '窄版'
      : activeLayoutPreset === 'comfortable'
        ? '适中'
        : activeLayoutPreset === 'wide1280'
          ? '宽版'
          : activeLayoutPreset === 'full'
            ? '铺满'
            : `${effectiveCustomWidthPx}px`;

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
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-xs shrink-0 select-none relative z-20 dp-no-print"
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

        {/* Right: Preview Layout/Zoom, Save, Auto-Save Toggle, Find, Copy, Print, Refresh */}
        <div className="flex items-center gap-1 shrink-0">
          {viewMode === 'preview' && (
            <div ref={layoutPopoverRef} className="relative">
              <button
                type="button"
                data-md-layout-btn="true"
                onClick={() => setLayoutPopoverOpen((v) => !v)}
                title="调整 Markdown 页面版宽与左右边距"
                aria-label="调整页面版宽与左右边距"
                className="flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-85 transition"
                style={{
                  backgroundColor: layoutPopoverOpen
                    ? 'var(--dp-accent-soft)'
                    : 'var(--dp-surface)',
                  borderColor: layoutPopoverOpen
                    ? 'var(--dp-accent)'
                    : 'var(--dp-border-strong)',
                  color: layoutPopoverOpen
                    ? 'var(--dp-accent)'
                    : 'var(--dp-text-secondary)',
                }}
              >
                <MoveHorizontal className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">{layoutButtonLabel}</span>
              </button>

              {layoutPopoverOpen && (
                <div
                  data-md-layout-popover="true"
                  className="absolute right-0 top-full mt-1.5 w-72 rounded-xl border shadow-xl p-3 space-y-3 z-40"
                  style={{
                    backgroundColor: 'var(--dp-elevated)',
                    borderColor: 'var(--dp-border-strong)',
                    color: 'var(--dp-text)',
                  }}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold">页面版宽与左右边距</span>
                    <button
                      type="button"
                      onClick={() => {
                        setCustomWidthPxSafe(null);
                        setContentWidthSafe('comfortable');
                        setMarginPxSafe(DEFAULT_MARKDOWN_MARGIN_PX);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] hover:underline"
                      style={{ color: 'var(--dp-accent)' }}
                    >
                      <RotateCcw className="w-3 h-3" />
                      恢复默认
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-1">
                    {(
                      [
                        ['narrow', '窄版'],
                        ['comfortable', '适中'],
                        ['wide1280', '宽版'],
                        ['full', '铺满'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        data-md-width-preset={id}
                        onClick={() => selectLayoutPreset(id)}
                        className={`py-1 rounded-md border text-[11px] font-medium transition ${
                          activeLayoutPreset === id
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'hover:opacity-85'
                        }`}
                        style={
                          activeLayoutPreset === id
                            ? undefined
                            : {
                                backgroundColor: 'var(--dp-surface)',
                                borderColor: 'var(--dp-border-strong)',
                                color: 'var(--dp-text-secondary)',
                              }
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span style={{ color: 'var(--dp-text-secondary)' }}>
                        版心最大宽度
                      </span>
                      <span className="font-mono font-semibold">
                        {effectiveBaseWidthPx === null
                          ? '全宽铺满'
                          : `${effectiveBaseWidthPx}px`}
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="版心最大宽度"
                      min={MIN_MARKDOWN_WIDTH_PX}
                      max={MAX_MARKDOWN_WIDTH_PX}
                      step={20}
                      value={effectiveBaseWidthPx ?? MAX_MARKDOWN_WIDTH_PX}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setCustomWidthPxSafe(val);
                      }}
                      className="w-full accent-blue-600"
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span style={{ color: 'var(--dp-text-secondary)' }}>
                        左右安全边距
                      </span>
                      <span className="font-mono font-semibold">
                        {effectiveMarginPx}px
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="左右安全边距"
                      min={MIN_MARKDOWN_MARGIN_PX}
                      max={MAX_MARKDOWN_MARGIN_PX}
                      step={4}
                      value={effectiveMarginPx}
                      onChange={(e) => setMarginPxSafe(Number(e.target.value))}
                      className="w-full accent-blue-600"
                    />
                  </div>

                  <p
                    className="text-[10.5px] leading-relaxed pt-1 border-t"
                    style={{
                      color: 'var(--dp-text-muted)',
                      borderColor: 'var(--dp-border)',
                    }}
                  >
                    提示：按住 Ctrl + 滚轮可像 Word 一样整体缩放正文、公式与图片；单击图片可独立大图检视。
                  </p>
                </div>
              )}
            </div>
          )}

          {showPreview && (
            <div
              data-md-zoom-controls="true"
              className="hidden md:flex items-center rounded-md border px-0.5 py-0.5"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
              }}
              title="按住 Ctrl + 滚轮整体缩放预览（像 Word 一样），点击百分比重置为 100%"
            >
              <button
                type="button"
                aria-label="缩小预览"
                onClick={() => stepPreviewZoom(-0.1)}
                title="缩小预览 (Ctrl + 滚轮向下)"
                className="p-0.5 rounded hover:opacity-75 transition"
              >
                <Minus className="w-3 h-3" />
              </button>
              <button
                type="button"
                data-md-zoom-reset="true"
                onClick={resetPreviewZoom}
                title="点击重置预览缩放为 100%"
                className="px-1 font-mono text-[11px] tabular-nums min-w-[40px] text-center hover:opacity-80"
              >
                {Math.round(effectivePreviewZoom * 100)}%
              </button>
              <button
                type="button"
                aria-label="放大预览"
                onClick={() => stepPreviewZoom(0.1)}
                title="放大预览 (Ctrl + 滚轮向上)"
                className="p-0.5 rounded hover:opacity-75 transition"
              >
                <Plus className="w-3 h-3" />
              </button>
            </div>
          )}

          {viewMode === 'preview' && (
            <button
              type="button"
              data-md-quick-insert-image="true"
              disabled={isInsertingImage}
              onClick={() => {
                updateViewMode('split');
                void handlePickLocalImages();
              }}
              title="插入图片（自动切换到分屏编辑并选择图片）"
              aria-label="插入图片"
              className="flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-85 transition"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              <ImagePlus className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">插图</span>
            </button>
          )}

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
              className="hidden xl:inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition"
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

          <div ref={pdfPopoverRef} className="relative">
            <button
              type="button"
              data-md-export-pdf-btn="true"
              disabled={isExportingPdf}
              onClick={() => setPdfPopoverOpen((v) => !v)}
              title="将当前 Markdown 文档直接导出为 PDF 文件"
              aria-label="导出为 PDF"
              className="flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-85 disabled:opacity-60 transition"
              style={{
                backgroundColor: pdfPopoverOpen
                  ? 'var(--dp-accent-soft)'
                  : 'var(--dp-surface)',
                borderColor: pdfPopoverOpen
                  ? 'var(--dp-accent)'
                  : 'var(--dp-border-strong)',
                color: pdfPopoverOpen
                  ? 'var(--dp-accent)'
                  : 'var(--dp-text-secondary)',
              }}
            >
              {isExportingPdf ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FileDown className="w-3.5 h-3.5" />
              )}
              <span className="hidden lg:inline">
                {isExportingPdf ? '导出中...' : '导出 PDF'}
              </span>
            </button>

            {pdfPopoverOpen && (
              <div
                data-md-export-pdf-popover="true"
                className="absolute right-0 top-full mt-1.5 w-80 max-w-[92vw] rounded-xl border shadow-xl p-3 space-y-2.5 z-40 text-xs"
                style={{
                  backgroundColor: 'var(--dp-elevated)',
                  borderColor: 'var(--dp-border-strong)',
                  color: 'var(--dp-text)',
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold flex items-center gap-1.5">
                    <FileDown
                      className="w-3.5 h-3.5"
                      style={{ color: 'var(--dp-accent)' }}
                    />
                    将 Markdown 导出为 PDF
                  </span>
                  <button
                    type="button"
                    onClick={() => setPdfPopoverOpen(false)}
                    className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
                    aria-label="关闭导出 PDF 菜单"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Page Size & Orientation */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <div
                      className="text-[11px] font-medium"
                      style={{ color: 'var(--dp-text-secondary)' }}
                    >
                      页面尺寸
                    </div>
                    <div className="grid grid-cols-3 gap-1">
                      {(['A4', 'Letter', 'A3'] as MarkdownPdfPageSize[]).map(
                        (size) => (
                          <button
                            key={size}
                            type="button"
                            data-md-pdf-size={size}
                            onClick={() => updatePdfOptions({ pageSize: size })}
                            className={`px-1.5 py-1 rounded-md border text-[10.5px] font-semibold transition ${
                              pdfOptions.pageSize === size
                                ? 'bg-blue-600 text-white border-blue-600'
                                : 'hover:opacity-85'
                            }`}
                            style={
                              pdfOptions.pageSize === size
                                ? undefined
                                : {
                                    backgroundColor: 'var(--dp-surface)',
                                    borderColor: 'var(--dp-border-strong)',
                                    color: 'var(--dp-text-secondary)',
                                  }
                            }
                          >
                            {size}
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div
                      className="text-[11px] font-medium"
                      style={{ color: 'var(--dp-text-secondary)' }}
                    >
                      纸张方向
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {(
                        [
                          { id: 'portrait', label: '纵向' },
                          { id: 'landscape', label: '横向' },
                        ] as Array<{ id: MarkdownPdfOrientation; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          data-md-pdf-orientation={opt.id}
                          onClick={() =>
                            updatePdfOptions({ orientation: opt.id })
                          }
                          className={`px-1.5 py-1 rounded-md border text-[10.5px] font-semibold transition ${
                            pdfOptions.orientation === opt.id
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'hover:opacity-85'
                          }`}
                          style={
                            pdfOptions.orientation === opt.id
                              ? undefined
                              : {
                                  backgroundColor: 'var(--dp-surface)',
                                  borderColor: 'var(--dp-border-strong)',
                                  color: 'var(--dp-text-secondary)',
                                }
                          }
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Margins */}
                <div className="space-y-1">
                  <div
                    className="text-[11px] font-medium"
                    style={{ color: 'var(--dp-text-secondary)' }}
                  >
                    页边距
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { id: 'narrow', label: '窄 (10mm)' },
                        { id: 'standard', label: '标准 (18mm)' },
                        { id: 'wide', label: '宽 (25mm)' },
                      ] as Array<{ id: MarkdownPdfMargins; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        data-md-pdf-margin={opt.id}
                        onClick={() => updatePdfOptions({ margins: opt.id })}
                        className={`px-1.5 py-1 rounded-md border text-[10.5px] font-medium transition ${
                          pdfOptions.margins === opt.id
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'hover:opacity-85'
                        }`}
                        style={
                          pdfOptions.margins === opt.id
                            ? undefined
                            : {
                                backgroundColor: 'var(--dp-surface)',
                                borderColor: 'var(--dp-border-strong)',
                                color: 'var(--dp-text-secondary)',
                              }
                        }
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Theme & Font Scale */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <div
                      className="text-[11px] font-medium"
                      style={{ color: 'var(--dp-text-secondary)' }}
                    >
                      导出主题
                    </div>
                    <div className="grid grid-cols-3 gap-1">
                      {(
                        [
                          { id: 'light', label: '洁白' },
                          { id: 'sepia', label: '米黄' },
                          { id: 'dark', label: '深色' },
                        ] as Array<{ id: MarkdownPdfTheme; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          data-md-pdf-theme={opt.id}
                          onClick={() => updatePdfOptions({ theme: opt.id })}
                          className={`px-1 py-1 rounded-md border text-[10.5px] font-medium transition ${
                            pdfOptions.theme === opt.id
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'hover:opacity-85'
                          }`}
                          style={
                            pdfOptions.theme === opt.id
                              ? undefined
                              : {
                                  backgroundColor: 'var(--dp-surface)',
                                  borderColor: 'var(--dp-border-strong)',
                                  color: 'var(--dp-text-secondary)',
                                }
                          }
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div
                      className="text-[11px] font-medium"
                      style={{ color: 'var(--dp-text-secondary)' }}
                    >
                      正文字号
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {[90, 100, 110, 125].map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          data-md-pdf-scale={pct}
                          onClick={() => updatePdfOptions({ scalePercent: pct })}
                          className={`px-0.5 py-1 rounded-md border text-[10px] font-medium transition ${
                            pdfOptions.scalePercent === pct
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'hover:opacity-85'
                          }`}
                          style={
                            pdfOptions.scalePercent === pct
                              ? undefined
                              : {
                                  backgroundColor: 'var(--dp-surface)',
                                  borderColor: 'var(--dp-border-strong)',
                                  color: 'var(--dp-text-secondary)',
                                }
                          }
                        >
                          {pct}%
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Header / Footer / Auto-open toggles */}
                <div
                  className="pt-2 border-t space-y-1.5 text-[11px]"
                  style={{ borderColor: 'var(--dp-border)' }}
                >
                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={pdfOptions.showPageNumbers}
                      onChange={(e) =>
                        updatePdfOptions({ showPageNumbers: e.target.checked })
                      }
                      className="accent-blue-600"
                    />
                    <span>页脚显示页码（第 1 页 / 共 N 页）</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={pdfOptions.showHeaderTitle}
                      onChange={(e) =>
                        updatePdfOptions({ showHeaderTitle: e.target.checked })
                      }
                      className="accent-blue-600"
                    />
                    <span>页眉显示文档标题</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={pdfOptions.openAfterExport}
                      onChange={(e) =>
                        updatePdfOptions({ openAfterExport: e.target.checked })
                      }
                      className="accent-blue-600"
                    />
                    <span>导出后自动在工作台预览 PDF</span>
                  </label>
                </div>

                {/* Action buttons */}
                <div
                  className="pt-2 border-t space-y-1.5"
                  style={{ borderColor: 'var(--dp-border)' }}
                >
                  <button
                    type="button"
                    data-md-export-pdf-pick="true"
                    disabled={isExportingPdf}
                    onClick={() => void handleExportPdf('pick')}
                    className="w-full py-1.5 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold text-[11.5px] flex items-center justify-center gap-1.5 transition"
                  >
                    <FileDown className="w-3.5 h-3.5" />
                    <span>选择保存路径并导出 PDF</span>
                  </button>

                  {!isScratchpad && doc?.path && (
                    <button
                      type="button"
                      data-md-export-pdf-quick="true"
                      disabled={isExportingPdf}
                      onClick={() => void handleExportPdf('same-dir')}
                      title={`直接导出到同目录：${suggestPdfFileName(
                        doc.name
                      )}`}
                      className="w-full py-1.5 px-3 rounded-lg border font-medium text-[11px] flex items-center justify-center gap-1.5 hover:border-blue-500 transition"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text)',
                      }}
                    >
                      <FolderOpen
                        className="w-3.5 h-3.5"
                        style={{ color: 'var(--dp-accent)' }}
                      />
                      <span className="truncate">
                        一键导出到同目录（{suggestPdfFileName(doc.name)}）
                      </span>
                    </button>
                  )}

                  <div className="flex items-center justify-between pt-0.5 text-[10.5px]">
                    <span style={{ color: 'var(--dp-text-muted)' }}>
                      完整保留公式、图表、代码与图片
                    </span>
                    <button
                      type="button"
                      data-md-system-print="true"
                      onClick={() => {
                        setPdfPopoverOpen(false);
                        if (viewMode === 'source') {
                          updateViewMode('preview');
                          window.setTimeout(() => window.print(), 180);
                        } else {
                          window.print();
                        }
                      }}
                      className="inline-flex items-center gap-1 hover:underline shrink-0"
                      style={{ color: 'var(--dp-accent)' }}
                    >
                      <Printer className="w-3 h-3" />
                      <span>系统打印…</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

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
        <div className="relative shrink-0 z-20 dp-no-print">
          <div
            data-md-format-bar="true"
            className="px-3 py-1 border-b flex items-center justify-between gap-2 text-xs overflow-x-auto select-none"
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
                ref={imageTriggerRef}
                type="button"
                data-md-insert-image-btn="true"
                disabled={isInsertingImage}
                onClick={() => setImagePopoverOpen((v) => !v)}
                title="插入图片（支持本机多选、Ctrl+V 粘贴截图、拖入图片或网络链接）"
                aria-label="插入图片"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold transition mr-1 hover:opacity-90"
                style={{
                  backgroundColor: imagePopoverOpen
                    ? 'var(--dp-accent)'
                    : 'var(--dp-accent-soft)',
                  borderColor: 'var(--dp-accent)',
                  color: imagePopoverOpen ? '#ffffff' : 'var(--dp-accent)',
                }}
              >
                {isInsertingImage ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ImagePlus className="w-3.5 h-3.5" />
                )}
                <span>插入图片</span>
              </button>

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

          {/* Unclipped Word-style Insert Image Popover */}
          {imagePopoverOpen && (
            <div
              ref={imagePopoverRef}
              data-md-image-popover="true"
              className="absolute left-3 top-full mt-1.5 w-80 max-w-[calc(100%-24px)] rounded-xl border shadow-xl p-3 space-y-2.5 z-40 text-xs"
              style={{
                backgroundColor: 'var(--dp-elevated)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text)',
              }}
            >
              <div className="flex items-center justify-between">
                <span className="font-bold flex items-center gap-1.5">
                  <ImagePlus className="w-3.5 h-3.5" style={{ color: 'var(--dp-accent)' }} />
                  插入图片到文档
                </span>
                <button
                  type="button"
                  onClick={() => setImagePopoverOpen(false)}
                  className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
                  aria-label="关闭插入图片菜单"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  data-md-pick-local-images="true"
                  onClick={() => void handlePickLocalImages()}
                  className="flex flex-col items-start gap-1 p-2.5 rounded-lg border text-left transition hover:border-blue-500"
                  style={{
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border-strong)',
                  }}
                >
                  <FolderOpen className="w-4 h-4" style={{ color: 'var(--dp-accent)' }} />
                  <span className="font-semibold text-[11.5px]">从本机选择图片</span>
                  <span className="text-[10.5px]" style={{ color: 'var(--dp-text-muted)' }}>
                    支持一次多选插入
                  </span>
                </button>

                <button
                  type="button"
                  data-md-paste-clipboard-image="true"
                  onClick={() => void handlePasteClipboardImage(false)}
                  className="flex flex-col items-start gap-1 p-2.5 rounded-lg border text-left transition hover:border-blue-500"
                  style={{
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border-strong)',
                  }}
                >
                  <Clipboard className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span className="font-semibold text-[11.5px]">粘贴剪贴板图片</span>
                  <span className="text-[10.5px]" style={{ color: 'var(--dp-text-muted)' }}>
                    截图后也可直接 Ctrl+V
                  </span>
                </button>
              </div>

              {/* Inline Image URL input */}
              <div
                className="pt-2 border-t space-y-1.5"
                style={{ borderColor: 'var(--dp-border)' }}
              >
                <div
                  className="text-[11px] font-medium flex items-center gap-1"
                  style={{ color: 'var(--dp-text-secondary)' }}
                >
                  <Globe className="w-3 h-3" />
                  <span>插入网络图片或路径链接</span>
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    aria-label="图片链接地址"
                    value={imageUrlDraft}
                    onChange={(e) => setImageUrlDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleInsertImageUrl();
                      }
                    }}
                    placeholder="https://... 或 ./images/fig.png"
                    className="flex-1 min-w-0 px-2 py-1 rounded-md border text-[11.5px] outline-none focus:border-blue-500"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border-strong)',
                      color: 'var(--dp-text)',
                    }}
                  />
                  <button
                    type="button"
                    data-md-insert-url-submit="true"
                    disabled={!imageUrlDraft.trim()}
                    onClick={handleInsertImageUrl}
                    className="px-2.5 py-1 rounded-md bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white font-semibold text-[11px] shrink-0 transition"
                  >
                    插入
                  </button>
                </div>
                <input
                  type="text"
                  aria-label="图片说明文字"
                  value={imageAltDraft}
                  onChange={(e) => setImageAltDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && imageUrlDraft.trim()) {
                      e.preventDefault();
                      handleInsertImageUrl();
                    }
                  }}
                  placeholder="图注说明（可选，例如：图 1 模型架构）"
                  className="w-full px-2 py-1 rounded-md border text-[11px] outline-none focus:border-blue-500"
                  style={{
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border-strong)',
                    color: 'var(--dp-text)',
                  }}
                />
              </div>

              {/* Local Image Storage Policy */}
              <div
                className="pt-2 border-t space-y-1.5"
                style={{ borderColor: 'var(--dp-border)' }}
              >
                <div
                  className="text-[11px] font-medium"
                  style={{ color: 'var(--dp-text-secondary)' }}
                >
                  本地图片存放方式
                </div>
                <div className="grid grid-cols-2 gap-1">
                  <button
                    type="button"
                    data-md-image-mode="smart"
                    onClick={() => updateImageCopyMode('smart')}
                    className={`px-2 py-1 rounded-md border text-[10.5px] font-medium transition ${
                      imageCopyMode !== 'relative_only'
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'hover:opacity-85'
                    }`}
                    style={
                      imageCopyMode !== 'relative_only'
                        ? undefined
                        : {
                            backgroundColor: 'var(--dp-surface)',
                            borderColor: 'var(--dp-border-strong)',
                            color: 'var(--dp-text-secondary)',
                          }
                    }
                  >
                    自动归集 images/
                  </button>
                  <button
                    type="button"
                    data-md-image-mode="relative_only"
                    onClick={() => updateImageCopyMode('relative_only')}
                    className={`px-2 py-1 rounded-md border text-[10.5px] font-medium transition ${
                      imageCopyMode === 'relative_only'
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'hover:opacity-85'
                    }`}
                    style={
                      imageCopyMode === 'relative_only'
                        ? undefined
                        : {
                            backgroundColor: 'var(--dp-surface)',
                            borderColor: 'var(--dp-border-strong)',
                            color: 'var(--dp-text-secondary)',
                          }
                    }
                  >
                    直接引用相对路径
                  </button>
                </div>
                <p
                  className="text-[10.5px] leading-relaxed"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  编辑时可直接按 <b>Ctrl+V</b> 粘贴截图，或从资源管理器 / 左侧目录树拖拽图片进来；文档内已有子目录图片自动复用相对路径不重复拷贝。
                </p>
              </div>
            </div>
          )}

          {/* Browser-mode fallback hidden file input */}
          <input
            ref={hiddenImageInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              const selected = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (selected.length > 0) {
                void handleInsertImageBlobs(selected);
              }
            }}
          />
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

      {/* Exported PDF Success Quick-Action Banner */}
      {exportedPdfBanner && (
        <div
          data-md-exported-pdf-banner="true"
          className="px-3 py-1.5 border-b bg-emerald-500/12 border-emerald-500/30 text-emerald-800 dark:text-emerald-200 text-xs flex items-center justify-between gap-2 shrink-0 dp-no-print"
        >
          <span className="flex items-center gap-1.5 min-w-0 truncate">
            <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="truncate">
              已成功导出 PDF：
              <strong className="font-semibold">
                {exportedPdfBanner.fileName}
              </strong>
              <span className="opacity-80 ml-1">
                （{formatFileSize(exportedPdfBanner.sizeBytes)} ·{' '}
                {exportedPdfBanner.engineName}）
              </span>
            </span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-md-exported-pdf-open="true"
              onClick={() => onOpenLocalPath(exportedPdfBanner.pdfPath)}
              className="px-2 py-0.5 rounded bg-emerald-600 text-white font-semibold hover:bg-emerald-700 transition"
            >
              在工作台查看 PDF
            </button>
            <button
              type="button"
              data-md-exported-pdf-reveal="true"
              onClick={() => void revealInExplorer(exportedPdfBanner.pdfPath)}
              className="px-2 py-0.5 rounded border border-emerald-600/40 hover:bg-emerald-500/10 transition"
            >
              打开文件夹
            </button>
            <button
              type="button"
              onClick={() => setExportedPdfBanner(null)}
              className="p-0.5 rounded hover:bg-emerald-500/15"
              aria-label="关闭导出成功提示"
            >
              <X className="w-3.5 h-3.5" />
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
            data-md-editor-dropzone="true"
            onDragOver={(e) => {
              const types = Array.from(e.dataTransfer?.types ?? []);
              if (
                types.includes(PRISM_SIDEBAR_FILE_MIME) ||
                types.includes('Files')
              ) {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                setEditorDragActive(true);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setEditorDragActive(false);
              }
            }}
            onDrop={(e) => {
              setEditorDragActive(false);
              if (e.defaultPrevented) return;
              const sidebarItem = parseSidebarDraggedFile(e.dataTransfer);
              if (
                sidebarItem &&
                (sidebarItem.kind === 'image' || isImageFilePath(sidebarItem.path))
              ) {
                e.preventDefault();
                void handleInsertLocalImagePaths([sidebarItem.path]);
                return;
              }
              const files = extractImageFilesFromDataTransfer(e.dataTransfer);
              if (files.length > 0) {
                e.preventDefault();
                void handleInsertImageBlobs(files);
              }
            }}
            style={
              viewMode === 'split'
                ? { width: `${(splitRatio * 100).toFixed(2)}%` }
                : undefined
            }
            className={`${
              viewMode === 'split' ? 'shrink-0' : 'flex-1'
            } h-full min-w-0 overflow-hidden flex flex-col relative`}
          >
            {editorDragActive && (
              <div className="absolute inset-2 z-30 rounded-xl border-2 border-dashed border-blue-500 bg-blue-500/10 backdrop-blur-[1px] pointer-events-none flex items-center justify-center">
                <div className="px-4 py-2 rounded-lg bg-slate-900/90 text-white text-xs font-semibold shadow-lg flex items-center gap-2">
                  <ImagePlus className="w-4 h-4 text-sky-400" />
                  <span>松开即可将图片插入当前 Markdown 光标处</span>
                </div>
              </div>
            )}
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
                onPasteImageFiles={(files) => void handleInsertImageBlobs(files)}
                onPasteEmptyClipboardFallback={() =>
                  void handlePasteClipboardImage(true)
                }
                onDropImageFiles={(files) => {
                  setEditorDragActive(false);
                  void handleInsertImageBlobs(files);
                }}
                onDropSidebarImagePath={(imgPath) => {
                  setEditorDragActive(false);
                  void handleInsertLocalImagePaths([imgPath]);
                }}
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
              data-md-preview-zoom-host="true"
              onScroll={handlePreviewScroll}
              className="flex-1 overflow-auto py-6 relative dp-print-scroll"
              style={{
                paddingLeft: `${horizontalPaddingPx}px`,
                paddingRight: `${horizontalPaddingPx}px`,
              }}
            >
              <div
                data-md-zoom-outer="true"
                className="dp-md-zoom-outer dp-scroll-beyond-end mx-auto w-full"
                style={{ maxWidth: scaledOuterMaxWidthCss }}
              >
                <div
                  ref={zoomSurfaceRef}
                  data-md-zoom-surface="true"
                  data-md-zoom={String(effectivePreviewZoom)}
                  className="dp-md-zoom-surface w-full"
                  style={
                    {
                      fontSize: `${fontSize}px`,
                      zoom: effectivePreviewZoom,
                      '--dp-md-zoom': String(effectivePreviewZoom),
                    } as React.CSSProperties
                  }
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

      {/* Zoomable Image Lightbox (uses true HiDPI pixel dimensions instead of blurry CSS transform: scale) */}
      {lightboxSrc && (() => {
        const dpr =
          typeof window !== 'undefined' && window.devicePixelRatio > 0
            ? window.devicePixelRatio
            : 1;
        const maxFitW =
          typeof window !== 'undefined' ? Math.max(320, window.innerWidth - 72) : 1200;
        const maxFitH =
          typeof window !== 'undefined' ? Math.max(240, window.innerHeight - 130) : 760;
        const fitScale = lightboxDims
          ? Math.min(1, maxFitW / lightboxDims.w, maxFitH / lightboxDims.h) * dpr
          : 1;
        const stepLightbox = (factor: number) => {
          setLightboxZoom((z) => {
            const cur = z === 'fit' ? Math.max(0.15, fitScale) : z;
            return Math.min(5, Math.max(0.15, Number((cur * factor).toFixed(3))));
          });
        };
        const scaledCssW =
          lightboxZoom !== 'fit' && lightboxDims
            ? Math.max(24, Number(((lightboxDims.w * lightboxZoom) / dpr).toFixed(2)))
            : undefined;
        const scaledCssH =
          lightboxZoom !== 'fit' && lightboxDims
            ? Math.max(24, Number(((lightboxDims.h * lightboxZoom) / dpr).toFixed(2)))
            : undefined;
        const isStaticRaster = isStaticRasterImagePath(lightboxSrc);

        return (
          <div
            data-lightbox-modal="true"
            onClick={() => setLightboxSrc(null)}
            onWheel={(e) => {
              e.preventDefault();
              stepLightbox(e.deltaY < 0 ? 1.15 : 1 / 1.15);
            }}
            className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-4 dp-no-print"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex items-center gap-2 mb-3 px-4 py-1.5 rounded-full bg-slate-900 text-white text-xs border border-slate-700"
            >
              <button
                type="button"
                onClick={() => stepLightbox(1 / 1.2)}
                title="缩小图片"
                className="p-1 hover:text-sky-400"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() =>
                  setLightboxZoom((z) => (z === 'fit' ? 1 : 'fit'))
                }
                title="点击切换「适应窗口」与「1:1 原像素」"
                className="font-mono min-w-[52px] text-center hover:text-sky-400"
              >
                {lightboxZoom === 'fit'
                  ? '适应'
                  : `${Math.round(lightboxZoom * 100)}%`}
              </button>
              <button
                type="button"
                onClick={() => stepLightbox(1.2)}
                title="放大图片"
                className="p-1 hover:text-sky-400"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setLightboxZoom(1)}
                title="1:1 原生像素显示"
                className={`px-1.5 py-0.5 rounded font-mono text-[11px] border ${
                  lightboxZoom === 1
                    ? 'border-sky-400 text-sky-300 bg-sky-500/20'
                    : 'border-slate-700 hover:text-sky-400'
                }`}
              >
                1:1
              </button>
              <button
                type="button"
                onClick={() => setLightboxSrc(null)}
                title="关闭预览 (Esc)"
                className="ml-1 p-1 hover:text-rose-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div
              onClick={(e) => e.stopPropagation()}
              className="max-w-full max-h-[88vh] overflow-auto bg-white rounded-xl p-2 shadow-2xl flex"
            >
              <img
                src={lightboxSrc}
                alt="放大预览"
                onDoubleClick={() =>
                  setLightboxZoom((z) => (z === 'fit' ? 1 : 'fit'))
                }
                onLoad={(e) => {
                  const im = e.currentTarget;
                  if (im.naturalWidth > 0 && im.naturalHeight > 0) {
                    setLightboxDims({ w: im.naturalWidth, h: im.naturalHeight });
                  }
                }}
                style={
                  lightboxZoom === 'fit'
                    ? {
                        maxWidth: `${maxFitW}px`,
                        maxHeight: `${maxFitH}px`,
                        objectFit: 'contain',
                      }
                    : scaledCssW && scaledCssH
                      ? {
                          width: `${scaledCssW}px`,
                          height: `${scaledCssH}px`,
                          minWidth: `${scaledCssW}px`,
                          minHeight: `${scaledCssH}px`,
                          maxWidth: 'none',
                          maxHeight: 'none',
                          imageRendering:
                            isStaticRaster && lightboxZoom >= 2.5
                              ? 'pixelated'
                              : undefined,
                        }
                      : undefined
                }
                className="m-auto shrink-0 select-none"
              />
            </div>
          </div>
        );
      })()}
    </div>
  );
};
