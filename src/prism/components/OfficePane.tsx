import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderSearch,
  Layers,
  Loader2,
  Presentation,
  RefreshCw,
  Search,
  Sparkles,
  StickyNote,
  Table2,
  X,
} from 'lucide-react';
import {
  isTauriRuntime,
  openFileInSystem,
  prepareOfficePdfPreview,
  readOfficeStructuredPreview,
  revealInExplorer,
} from '@/api/client';
import { FileBadge } from '@/components/FileBadge';
import { useExternalFileWatch } from '@/hooks/useExternalFileWatch';
import type {
  OfficePdfPreviewPayload,
  OfficeStructuredPreview,
} from '@/types';
import { buildAssetStreamUrl, formatFileSize } from '@/utils/pathUtils';

const LazyPdfPane = React.lazy(() =>
  import('@/components/PdfPane').then((m) => ({ default: m.PdfPane }))
);

export type OfficeCategory = 'presentation' | 'document' | 'spreadsheet';
export type OfficeViewMode = 'pdf' | 'structured';

const PRESENTATION_EXTS = new Set([
  'ppt',
  'pptx',
  'pptm',
  'pps',
  'ppsx',
  'ppsm',
  'pot',
  'potx',
  'potm',
  'odp',
  'dps',
]);

const SPREADSHEET_EXTS = new Set([
  'xls',
  'xlsx',
  'xlsm',
  'xlsb',
  'xlt',
  'xltx',
  'ods',
  'et',
]);

const STRUCTURED_SUPPORTED_EXTS = new Set([
  'pptx',
  'pptm',
  'ppsx',
  'ppsm',
  'potx',
  'potm',
  'odp',
  'docx',
  'docm',
  'dotx',
  'odt',
  'rtf',
  'xlsx',
  'xlsm',
  'xltx',
  'ods',
]);

export function getFileExtension(nameOrPath: string): string {
  const base = nameOrPath.replace(/\//g, '\\').split('\\').pop() || nameOrPath;
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : '';
}

export function getOfficeCategory(ext: string): OfficeCategory {
  const e = ext.toLowerCase();
  if (PRESENTATION_EXTS.has(e)) return 'presentation';
  if (SPREADSHEET_EXTS.has(e)) return 'spreadsheet';
  return 'document';
}

export function supportsStructuredOffice(ext: string): boolean {
  return STRUCTURED_SUPPORTED_EXTS.has(ext.toLowerCase());
}

export function colIndexToExcelLetter(index: number): string {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters || 'A';
}

function toSlashPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/');
}

export interface OfficePaneProps {
  filePath: string;
  name: string;
  language?: string;
  sizeBytes?: number;
  assetBaseUrl: string;
  isActive?: boolean;
  externalCheckTick?: number;
  onOpenGeneratedMarkdown?: (params: {
    suggestedName: string;
    markdown: string;
    defaultSaveDir: string;
  }) => void;
}

export const OfficePane: React.FC<OfficePaneProps> = ({
  filePath,
  name,
  language,
  sizeBytes,
  assetBaseUrl,
  isActive = true,
  externalCheckTick = 0,
  onOpenGeneratedMarkdown,
}) => {
  const ext = useMemo(() => getFileExtension(name || filePath) || (language || '').toLowerCase(), [filePath, language, name]);
  const category = useMemo(() => getOfficeCategory(ext), [ext]);
  const hasStructured = useMemo(() => supportsStructuredOffice(ext), [ext]);

  // Spreadsheets with OpenXML/ODF default to instant interactive grid; PPT & Word default to pixel-perfect PDF.
  const defaultMode: OfficeViewMode =
    category === 'spreadsheet' && hasStructured ? 'structured' : 'pdf';

  const [viewMode, setViewMode] = useState<OfficeViewMode>(defaultMode);
  const [pdfData, setPdfData] = useState<OfficePdfPreviewPayload | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  const [structuredData, setStructuredData] = useState<OfficeStructuredPreview | null>(null);
  const [structuredLoading, setStructuredLoading] = useState(false);
  const [structuredError, setStructuredError] = useState<string | null>(null);
  const [autoFallbackNotice, setAutoFallbackNotice] = useState<string | null>(null);

  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [filterQuery, setFilterQuery] = useState('');
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedCellNotice, setCopiedCellNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const pdfRequestedRef = useRef(false);
  const structuredRequestedRef = useRef(false);

  const loadPdfPreview = useCallback(
    async (forceRefresh = false) => {
      if (!isTauriRuntime()) {
        setPdfError('当前非桌面端环境，无法调用本地办公软件渲染高清视图。');
        return;
      }
      const seq = ++requestSeqRef.current;
      pdfRequestedRef.current = true;
      setPdfLoading(true);
      setPdfError(null);
      setAutoFallbackNotice(null);
      setElapsedSec(0);
      try {
        const res = await prepareOfficePdfPreview(filePath, forceRefresh);
        if (requestSeqRef.current !== seq) return;
        setPdfData(res);
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        const msg = String(err);
        setPdfError(msg);
        // Automatically degrade to built-in offline structured preview if available and user hasn't forced refresh
        if (!forceRefresh && hasStructured) {
          setAutoFallbackNotice(
            '本地高清版式引擎不可用，已自动切换至内置离线结构预览（无需安装 Office）。'
          );
          setViewMode('structured');
        }
      } finally {
        if (requestSeqRef.current === seq) {
          setPdfLoading(false);
        }
      }
    },
    [filePath, hasStructured]
  );

  const loadStructuredPreview = useCallback(async () => {
    if (!hasStructured) return;
    structuredRequestedRef.current = true;
    setStructuredLoading(true);
    setStructuredError(null);
    try {
      const res = await readOfficeStructuredPreview(filePath);
      setStructuredData(res);
      setActiveSheetIdx(0);
    } catch (err) {
      setStructuredError(String(err));
    } finally {
      setStructuredLoading(false);
    }
  }, [filePath, hasStructured]);

  // Reset state whenever the opened Office file changes
  useEffect(() => {
    requestSeqRef.current += 1;
    pdfRequestedRef.current = false;
    structuredRequestedRef.current = false;
    setPdfData(null);
    setPdfError(null);
    setPdfLoading(false);
    setStructuredData(null);
    setStructuredError(null);
    setStructuredLoading(false);
    setAutoFallbackNotice(null);
    setActionError(null);
    setActiveSheetIdx(0);
    setFilterQuery('');
    const nextDefault: OfficeViewMode =
      category === 'spreadsheet' && hasStructured ? 'structured' : 'pdf';
    setViewMode(nextDefault);
  }, [filePath, category, hasStructured]);

  // Trigger active mode loading lazily
  useEffect(() => {
    if (viewMode === 'pdf' && !pdfRequestedRef.current && !pdfData && !pdfLoading) {
      void loadPdfPreview(false);
    }
    if (
      viewMode === 'structured' &&
      hasStructured &&
      !structuredRequestedRef.current &&
      !structuredData &&
      !structuredLoading
    ) {
      void loadStructuredPreview();
    }
  }, [
    viewMode,
    hasStructured,
    pdfData,
    pdfLoading,
    structuredData,
    structuredLoading,
    loadPdfPreview,
    loadStructuredPreview,
  ]);

  // Live elapsed timer during first-time heavy Office PDF export
  useEffect(() => {
    if (!pdfLoading) return;
    const timer = window.setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pdfLoading]);

  const handleRefresh = useCallback(() => {
    setActionError(null);
    if (viewMode === 'pdf') {
      setPdfData(null);
      void loadPdfPreview(true);
    } else {
      setStructuredData(null);
      void loadStructuredPreview();
    }
  }, [viewMode, loadPdfPreview, loadStructuredPreview]);

  useExternalFileWatch({
    filePath,
    enabled: true,
    isActive,
    externalCheckTick,
    debounceMs: 320,
    allowEmpty: false,
    onExternalChange: () => {
      handleRefresh();
    },
  });

  const handleOpenExternal = useCallback(async () => {
    setActionError(null);
    try {
      await openFileInSystem(filePath);
    } catch (err) {
      setActionError(String(err));
    }
  }, [filePath]);

  const handleCopyPath = useCallback(() => {
    void navigator.clipboard?.writeText(filePath);
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1600);
  }, [filePath]);

  const handleCopyCell = useCallback((val: string) => {
    if (!val) return;
    void navigator.clipboard?.writeText(val);
    setCopiedCellNotice(val.length > 24 ? `${val.slice(0, 24)}…` : val);
    window.setTimeout(() => setCopiedCellNotice(null), 1500);
  }, []);

  const primaryLabel =
    category === 'presentation'
      ? '高清幻灯片'
      : category === 'spreadsheet'
        ? '高清版式'
        : '高清原版';

  const structuredLabel =
    category === 'presentation'
      ? '大纲与备注'
      : category === 'spreadsheet'
        ? '交互表格'
        : '结构速览';

  const activeSheet = structuredData?.sheets?.[activeSheetIdx] || null;
  const filteredSheetRows = useMemo(() => {
    if (!activeSheet) return [];
    const q = filterQuery.trim().toLowerCase();
    const indexed = activeSheet.rows.map((cells, rowIdx) => ({ rowIdx, cells }));
    if (!q) return indexed;
    return indexed.filter((item) =>
      item.cells.some((c) => c.toLowerCase().includes(q))
    );
  }, [activeSheet, filterQuery]);

  const filteredSlides = useMemo(() => {
    if (!structuredData?.slides) return [];
    const q = filterQuery.trim().toLowerCase();
    if (!q) return structuredData.slides;
    return structuredData.slides.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.paragraphs.some((p) => p.toLowerCase().includes(q)) ||
        s.notes.toLowerCase().includes(q)
    );
  }, [structuredData, filterQuery]);

  const filteredBlocks = useMemo(() => {
    if (!structuredData?.blocks) return [];
    const q = filterQuery.trim().toLowerCase();
    if (!q) return structuredData.blocks;
    return structuredData.blocks.filter(
      (b) =>
        (b.text && b.text.toLowerCase().includes(q)) ||
        (b.rows && b.rows.some((r) => r.some((c) => c.toLowerCase().includes(q))))
    );
  }, [structuredData, filterQuery]);

  return (
    <div
      data-office-pane="true"
      data-office-category={category}
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--dp-surface)' }}
    >
      {/* Unified Office Header Bar */}
      <div
        className="min-h-9 px-3 py-1 flex flex-wrap items-center justify-between text-xs border-b shrink-0 gap-2 select-none"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
          color: 'var(--dp-text-secondary)',
        }}
      >
        {/* Left: File badge, name, size, engine status */}
        <div className="flex items-center gap-2 min-w-0 max-w-[44%]">
          <FileBadge kind="office" language={ext} name={name} />
          <span
            className="truncate font-semibold"
            style={{ color: 'var(--dp-text)' }}
            title={filePath}
          >
            {name}
          </span>
          {typeof sizeBytes === 'number' && sizeBytes > 0 && (
            <span
              className="hidden lg:inline shrink-0 px-1.5 py-0.5 rounded text-[10.5px] font-mono border"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
                color: 'var(--dp-text-muted)',
              }}
            >
              {formatFileSize(sizeBytes)}
            </span>
          )}
          {viewMode === 'pdf' && pdfData && (
            <span
              className="hidden xl:inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded text-[10.5px] font-medium bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25"
              title={
                pdfData.fromCache
                  ? `命中本地缓存，由 ${pdfData.engine} 生成`
                  : `由 ${pdfData.engine} 渲染完成（耗时 ${(pdfData.conversionMs / 1000).toFixed(1)}s）`
              }
            >
              <Sparkles className="w-2.5 h-2.5" />
              <span>
                {pdfData.engine}
                {pdfData.fromCache ? ' · 缓存秒开' : ''}
              </span>
            </span>
          )}
        </div>

        {/* Center: View Mode Switcher */}
        {hasStructured && (
          <div
            className="flex items-center p-0.5 rounded-lg border shrink-0"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            {category === 'spreadsheet' ? (
              <>
                <button
                  type="button"
                  onClick={() => setViewMode('structured')}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold transition ${
                    viewMode === 'structured'
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'hover:bg-black/5 dark:hover:bg-white/10'
                  }`}
                >
                  <Table2 className="w-3 h-3" />
                  <span>{structuredLabel}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('pdf')}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold transition ${
                    viewMode === 'pdf'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'hover:bg-black/5 dark:hover:bg-white/10'
                  }`}
                >
                  <FileSpreadsheet className="w-3 h-3" />
                  <span>{primaryLabel}</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setViewMode('pdf')}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold transition ${
                    viewMode === 'pdf'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'hover:bg-black/5 dark:hover:bg-white/10'
                  }`}
                >
                  {category === 'presentation' ? (
                    <Presentation className="w-3 h-3" />
                  ) : (
                    <FileText className="w-3 h-3" />
                  )}
                  <span>{primaryLabel}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('structured')}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold transition ${
                    viewMode === 'structured'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'hover:bg-black/5 dark:hover:bg-white/10'
                  }`}
                >
                  <Layers className="w-3 h-3" />
                  <span>{structuredLabel}</span>
                </button>
              </>
            )}
          </div>
        )}

        {/* Right: Refresh, Copy, Reveal, Open External */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={pdfLoading || structuredLoading}
            title="强制重新渲染最新内容（外部编辑保存后可点此同步）"
            className="flex items-center gap-1 px-2 py-0.5 rounded border hover:opacity-85 transition disabled:opacity-45"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            <RefreshCw
              className={`w-3 h-3 ${pdfLoading || structuredLoading ? 'animate-spin' : ''}`}
            />
            <span className="hidden md:inline">刷新</span>
          </button>

          <button
            type="button"
            onClick={handleCopyPath}
            title="复制完整路径"
            className="flex items-center gap-1 px-2 py-0.5 rounded border hover:opacity-85 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            {copiedPath ? (
              <Check className="w-3 h-3 text-emerald-500" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            <span className="hidden lg:inline">{copiedPath ? '已复制' : '路径'}</span>
          </button>

          {isTauriRuntime() && (
            <>
              <button
                type="button"
                onClick={() => void revealInExplorer(filePath)}
                title="在资源管理器中定位此文档"
                className="flex items-center gap-1 px-2 py-0.5 rounded border hover:opacity-85 transition"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <FolderSearch className="w-3 h-3" />
                <span className="hidden xl:inline">定位</span>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                title="使用 PowerPoint / Word / Excel / WPS 打开编辑"
                className="flex items-center gap-1 px-2.5 py-0.5 rounded bg-blue-600 hover:bg-blue-700 text-white font-semibold transition"
              >
                <ExternalLink className="w-3 h-3" />
                <span>默认程序打开</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Inline Action Error or Fallback Banner */}
      {actionError && (
        <div className="px-3 py-1.5 text-xs bg-rose-500/10 text-rose-600 dark:text-rose-400 border-b border-rose-500/20 flex items-center justify-between shrink-0">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {autoFallbackNotice && viewMode === 'structured' && (
        <div className="px-3 py-1.5 text-[11.5px] bg-amber-500/10 text-amber-800 dark:text-amber-300 border-b border-amber-500/20 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{autoFallbackNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setViewMode('pdf')}
            className="shrink-0 underline font-semibold hover:opacity-80"
          >
            查看详情 / 重试
          </button>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-h-0 overflow-hidden relative">
        {viewMode === 'pdf' ? (
          pdfData ? (
            <Suspense
              fallback={
                <div
                  className="h-full w-full flex items-center justify-center gap-2 text-xs"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
                  <span>正在加载高清文档渲染器...</span>
                </div>
              }
            >
              <LazyPdfPane
                key={pdfData.pdfPath}
                filePath={pdfData.pdfPath}
                slashPath={pdfData.pdfSlashPath}
                sourceFilePath={filePath}
                sizeBytes={pdfData.pdfSizeBytes}
                assetBaseUrl={assetBaseUrl}
                isActive={isActive}
                defaultSidebarOpen={category !== 'presentation'}
                onOpenGeneratedMarkdown={onOpenGeneratedMarkdown}
              />
            </Suspense>
          ) : pdfLoading ? (
            <div className="h-full w-full flex items-center justify-center p-6">
              <div
                className="max-w-md w-full rounded-2xl border p-6 text-center space-y-4 shadow-sm"
                style={{
                  backgroundColor: 'var(--dp-sidebar)',
                  borderColor: 'var(--dp-border)',
                }}
              >
                <div className="w-12 h-12 rounded-2xl bg-blue-500/12 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
                  <Loader2 className="w-6 h-6 animate-spin" />
                </div>
                <div className="space-y-1.5">
                  <div className="text-sm font-bold" style={{ color: 'var(--dp-text)' }}>
                    正在渲染{primaryLabel}…
                    {elapsedSec > 0 ? ` (${elapsedSec}s)` : ''}
                  </div>
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--dp-text-secondary)' }}>
                    正在后台静默调用本地 Office / WPS / LibreOffice 引擎导出原汁原味的高清版式。
                    {typeof sizeBytes === 'number' && sizeBytes > 20 * 1024 * 1024
                      ? ` 当前文档较大（${formatFileSize(sizeBytes)}），首次渲染约需 5～20 秒，完成后将自动缓存，下次点击秒开。`
                      : ' 完成后将自动写入本地缓存，下次点击秒开。'}
                  </p>
                </div>
                <div className="flex items-center justify-center gap-2 pt-1">
                  {hasStructured && (
                    <button
                      type="button"
                      onClick={() => setViewMode('structured')}
                      className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border text-xs font-semibold hover:opacity-85 transition"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text)',
                      }}
                    >
                      <Layers className="w-3.5 h-3.5 text-blue-500" />
                      <span>先看{structuredLabel}（秒开）</span>
                    </button>
                  )}
                  {isTauriRuntime() && (
                    <button
                      type="button"
                      onClick={() => void handleOpenExternal()}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>系统程序打开</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="h-full w-full flex items-center justify-center p-6">
              <div
                className="max-w-lg w-full rounded-2xl border p-6 space-y-4"
                style={{
                  backgroundColor: 'var(--dp-sidebar)',
                  borderColor: 'var(--dp-border)',
                }}
              >
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-500/12 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                    <AlertTriangle className="w-5 h-5" />
                  </div>
                  <div className="space-y-1 min-w-0">
                    <div className="text-sm font-bold" style={{ color: 'var(--dp-text)' }}>
                      高清版式预览暂不可用
                    </div>
                    <p
                      className="text-xs leading-relaxed break-words"
                      style={{ color: 'var(--dp-text-secondary)' }}
                    >
                      {pdfError || '未能调用本地 Office / WPS / LibreOffice 引擎导出高清预览。'}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void loadPdfPreview(true)}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>重试高清渲染</span>
                  </button>
                  {hasStructured && (
                    <button
                      type="button"
                      onClick={() => setViewMode('structured')}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold hover:opacity-85 transition"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text)',
                      }}
                    >
                      <Layers className="w-3.5 h-3.5" />
                      <span>切换至{structuredLabel}</span>
                    </button>
                  )}
                  {isTauriRuntime() && (
                    <button
                      type="button"
                      onClick={() => void handleOpenExternal()}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:opacity-85 transition"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                      }}
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>默认程序打开</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )
        ) : structuredLoading ? (
          <div
            className="h-full w-full flex items-center justify-center gap-2 text-xs"
            style={{ color: 'var(--dp-text-muted)' }}
          >
            <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
            <span>正在解析文档结构...</span>
          </div>
        ) : structuredError ? (
          <div className="p-6 max-w-xl mx-auto">
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-600 dark:text-rose-400 space-y-2">
              <div className="font-semibold">结构速览解析失败</div>
              <div className="break-words">{structuredError}</div>
            </div>
          </div>
        ) : structuredData && category === 'spreadsheet' ? (
          /* ── Interactive Multi-Sheet Spreadsheet Viewer ── */
          <div className="h-full w-full flex flex-col overflow-hidden">
            {/* Sheet toolbar + search */}
            <div
              className="px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs shrink-0"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <div className="flex items-center gap-1 overflow-x-auto max-w-full">
                {structuredData.sheets.map((sheet, idx) => (
                  <button
                    key={`${sheet.name}-${idx}`}
                    type="button"
                    onClick={() => setActiveSheetIdx(idx)}
                    className={`px-2.5 py-1 rounded-lg text-[11.5px] font-medium whitespace-nowrap border transition ${
                      idx === activeSheetIdx
                        ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                        : 'hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                    style={
                      idx === activeSheetIdx
                        ? undefined
                        : {
                            backgroundColor: 'var(--dp-sidebar)',
                            borderColor: 'var(--dp-border)',
                            color: 'var(--dp-text-secondary)',
                          }
                    }
                  >
                    {sheet.name}
                    <span className="ml-1 opacity-70 text-[10px]">
                      ({sheet.totalRows}×{sheet.totalCols})
                    </span>
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {copiedCellNotice && (
                  <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
                    已复制：{copiedCellNotice}
                  </span>
                )}
                <div
                  className="flex items-center gap-1.5 px-2 py-1 rounded-lg border"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    borderColor: 'var(--dp-border-strong)',
                  }}
                >
                  <Search className="w-3 h-3 opacity-60" />
                  <input
                    type="text"
                    value={filterQuery}
                    onChange={(e) => setFilterQuery(e.target.value)}
                    placeholder="筛选单元格..."
                    className="w-36 bg-transparent outline-none text-[11.5px]"
                    style={{ color: 'var(--dp-text)' }}
                  />
                  {filterQuery && (
                    <button type="button" onClick={() => setFilterQuery('')}>
                      <X className="w-3 h-3 opacity-60" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {activeSheet ? (
              <div className="flex-1 min-h-0 overflow-auto">
                {activeSheet.truncated && (
                  <div
                    className="px-3 py-1.5 text-[11px] border-b flex items-center justify-between gap-2"
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border)',
                      color: 'var(--dp-text-secondary)',
                    }}
                  >
                    <span>
                      当前工作表共 {activeSheet.totalRows.toLocaleString()} 行 ×{' '}
                      {activeSheet.totalCols} 列，交互视图展示前 {activeSheet.rows.length} 行 ×{' '}
                      {activeSheet.rows[0]?.length || 0} 列以保持流畅。
                    </span>
                    <button
                      type="button"
                      onClick={() => setViewMode('pdf')}
                      className="text-blue-600 dark:text-blue-400 font-semibold hover:underline shrink-0"
                    >
                      切换高清版式
                    </button>
                  </div>
                )}

                {filteredSheetRows.length === 0 ? (
                  <div
                    className="p-10 text-center text-xs"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    {filterQuery ? `未找到包含「${filterQuery}」的单元格` : '该工作表为空'}
                  </div>
                ) : (
                  <table className="border-collapse text-xs w-max min-w-full">
                    <thead className="sticky top-0 z-10">
                      <tr
                        style={{
                          backgroundColor: 'var(--dp-sidebar)',
                          color: 'var(--dp-text-muted)',
                        }}
                      >
                        <th
                          className="sticky left-0 z-20 px-2.5 py-1.5 text-center font-mono text-[10.5px] border-b border-r select-none w-11"
                          style={{
                            backgroundColor: 'var(--dp-sidebar)',
                            borderColor: 'var(--dp-border)',
                          }}
                        >
                          #
                        </th>
                        {Array.from(
                          { length: activeSheet.rows[0]?.length || 0 },
                          (_, colIdx) => (
                            <th
                              key={colIdx}
                              className="px-2.5 py-1.5 text-center font-mono text-[10.5px] font-semibold border-b border-r select-none min-w-[96px]"
                              style={{ borderColor: 'var(--dp-border)' }}
                            >
                              {colIndexToExcelLetter(colIdx)}
                            </th>
                          )
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredSheetRows.map(({ rowIdx, cells }) => (
                        <tr
                          key={rowIdx}
                          className={
                            rowIdx === 0
                              ? 'font-semibold'
                              : 'hover:bg-blue-500/5 transition-colors'
                          }
                          style={
                            rowIdx === 0
                              ? { backgroundColor: 'rgba(59, 130, 246, 0.06)' }
                              : undefined
                          }
                        >
                          <td
                            className="sticky left-0 px-2.5 py-1.5 text-center font-mono text-[10.5px] border-b border-r select-none"
                            style={{
                              backgroundColor: 'var(--dp-sidebar)',
                              borderColor: 'var(--dp-border)',
                              color: 'var(--dp-text-muted)',
                            }}
                          >
                            {rowIdx + 1}
                          </td>
                          {cells.map((val, cIdx) => (
                            <td
                              key={cIdx}
                              onClick={() => handleCopyCell(val)}
                              title={val ? `${val}\n（点击复制）` : undefined}
                              className="px-2.5 py-1.5 border-b border-r max-w-[340px] truncate cursor-pointer select-text"
                              style={{
                                borderColor: 'var(--dp-border)',
                                color: 'var(--dp-text)',
                              }}
                            >
                              {val}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            ) : (
              <div
                className="p-10 text-center text-xs"
                style={{ color: 'var(--dp-text-muted)' }}
              >
                该工作簿未包含可显示的工作表。
              </div>
            )}
          </div>
        ) : structuredData && category === 'presentation' ? (
          /* ── PPT Slide Cards + Speaker Notes + Extracted Images ── */
          <div className="h-full w-full flex flex-col overflow-hidden">
            <div
              className="px-4 py-2 border-b flex items-center justify-between gap-2 text-xs shrink-0"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <span style={{ color: 'var(--dp-text-secondary)' }}>
                共 <strong>{structuredData.slides.length}</strong> 页幻灯片大纲
                {structuredData.truncated ? '（已截断展示前 200 页）' : ''}
              </span>
              <div
                className="flex items-center gap-1.5 px-2 py-1 rounded-lg border"
                style={{
                  backgroundColor: 'var(--dp-sidebar)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <Search className="w-3 h-3 opacity-60" />
                <input
                  type="text"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="搜索幻灯片文字或备注..."
                  className="w-48 bg-transparent outline-none text-[11.5px]"
                  style={{ color: 'var(--dp-text)' }}
                />
                {filterQuery && (
                  <button type="button" onClick={() => setFilterQuery('')}>
                    <X className="w-3 h-3 opacity-60" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5">
              <div className="max-w-4xl mx-auto space-y-4">
                {filteredSlides.length === 0 ? (
                  <div
                    className="p-10 text-center text-xs"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    未匹配到幻灯片内容
                  </div>
                ) : (
                  filteredSlides.map((slide) => (
                    <section
                      key={slide.index}
                      className="rounded-2xl border p-5 space-y-3 shadow-xs"
                      style={{
                        backgroundColor: 'var(--dp-sidebar)',
                        borderColor: 'var(--dp-border)',
                      }}
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="px-2 py-0.5 rounded-md text-[11px] font-mono font-bold bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/30">
                          #{String(slide.index).padStart(2, '0')}
                        </span>
                        <h3
                          className="text-sm font-bold leading-snug select-text"
                          style={{ color: 'var(--dp-text)' }}
                        >
                          {slide.title}
                        </h3>
                      </div>

                      {slide.paragraphs.length > 0 && (
                        <ul
                          className="space-y-1.5 pl-4 list-disc text-xs leading-relaxed select-text"
                          style={{ color: 'var(--dp-text-secondary)' }}
                        >
                          {slide.paragraphs.map((line, i) => (
                            <li key={i}>{line}</li>
                          ))}
                        </ul>
                      )}

                      {slide.tables.map((tbl, tIdx) => (
                        <div key={tIdx} className="overflow-x-auto pt-1">
                          <table
                            className="w-full border-collapse text-xs rounded-lg overflow-hidden border"
                            style={{ borderColor: 'var(--dp-border)' }}
                          >
                            <tbody>
                              {tbl.map((row, rIdx) => (
                                <tr
                                  key={rIdx}
                                  style={
                                    rIdx === 0
                                      ? { backgroundColor: 'rgba(59, 130, 246, 0.07)' }
                                      : undefined
                                  }
                                >
                                  {row.map((cell, cIdx) => (
                                    <td
                                      key={cIdx}
                                      className={`px-2.5 py-1.5 border select-text whitespace-pre-wrap ${
                                        rIdx === 0 ? 'font-semibold' : ''
                                      }`}
                                      style={{
                                        borderColor: 'var(--dp-border)',
                                        color: 'var(--dp-text)',
                                      }}
                                    >
                                      {cell}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ))}

                      {slide.images.length > 0 && assetBaseUrl && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                          {slide.images.map((imgPath, iIdx) => (
                            <div
                              key={iIdx}
                              className="rounded-xl border overflow-hidden p-2 flex items-center justify-center"
                              style={{
                                backgroundColor: 'var(--dp-surface)',
                                borderColor: 'var(--dp-border)',
                              }}
                            >
                              <img
                                src={buildAssetStreamUrl(assetBaseUrl, toSlashPath(imgPath))}
                                alt={`Slide ${slide.index} 图 ${iIdx + 1}`}
                                loading="lazy"
                                className="max-h-64 w-auto object-contain rounded"
                              />
                            </div>
                          ))}
                        </div>
                      )}

                      {slide.notes && (
                        <div
                          className="rounded-xl border px-3.5 py-2.5 text-xs space-y-1 select-text"
                          style={{
                            backgroundColor: 'var(--dp-surface)',
                            borderColor: 'var(--dp-border)',
                            color: 'var(--dp-text-secondary)',
                          }}
                        >
                          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                            <StickyNote className="w-3.5 h-3.5" />
                            <span>演讲者备注</span>
                          </div>
                          <p className="whitespace-pre-wrap leading-relaxed">{slide.notes}</p>
                        </div>
                      )}
                    </section>
                  ))
                )}
              </div>
            </div>
          </div>
        ) : structuredData ? (
          /* ── Word / ODT / RTF Clean Structured Document Reader ── */
          <div className="h-full w-full flex flex-col overflow-hidden">
            <div
              className="px-4 py-2 border-b flex items-center justify-between gap-2 text-xs shrink-0"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <span style={{ color: 'var(--dp-text-secondary)' }}>
                结构速览 · 共 <strong>{structuredData.blocks.length}</strong> 个文档区块
                {structuredData.truncated ? '（超长文档已截断，建议查看高清原版）' : ''}
              </span>
              <div
                className="flex items-center gap-1.5 px-2 py-1 rounded-lg border"
                style={{
                  backgroundColor: 'var(--dp-sidebar)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <Search className="w-3 h-3 opacity-60" />
                <input
                  type="text"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="筛选文档内容..."
                  className="w-44 bg-transparent outline-none text-[11.5px]"
                  style={{ color: 'var(--dp-text)' }}
                />
                {filterQuery && (
                  <button type="button" onClick={() => setFilterQuery('')}>
                    <X className="w-3 h-3 opacity-60" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto px-6 py-6">
              <article
                className="max-w-3xl mx-auto space-y-3.5 select-text"
                style={{ color: 'var(--dp-text)' }}
              >
                {structuredData.warnings.map((w, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300"
                  >
                    {w}
                  </div>
                ))}

                {filteredBlocks.length === 0 ? (
                  <div
                    className="p-10 text-center text-xs"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    未提取到可显示的文本内容，建议切换至「高清原版」视图。
                  </div>
                ) : (
                  filteredBlocks.map((block, idx) => {
                    if (block.kind === 'heading') {
                      const lvl = Math.min(6, Math.max(1, block.level || 1));
                      const sizeClass =
                        lvl === 1
                          ? 'text-xl font-bold pt-4 pb-1 border-b'
                          : lvl === 2
                            ? 'text-lg font-bold pt-3'
                            : lvl === 3
                              ? 'text-base font-semibold pt-2'
                              : 'text-sm font-semibold pt-1.5';
                      return (
                        <div
                          key={idx}
                          className={sizeClass}
                          style={{ borderColor: 'var(--dp-border)' }}
                        >
                          {block.text}
                        </div>
                      );
                    }
                    if (block.kind === 'table' && block.rows) {
                      return (
                        <div key={idx} className="overflow-x-auto my-2">
                          <table
                            className="w-full border-collapse text-xs border"
                            style={{ borderColor: 'var(--dp-border)' }}
                          >
                            <tbody>
                              {block.rows.map((row, rIdx) => (
                                <tr
                                  key={rIdx}
                                  style={
                                    rIdx === 0
                                      ? { backgroundColor: 'rgba(59, 130, 246, 0.07)' }
                                      : undefined
                                  }
                                >
                                  {row.map((cell, cIdx) => (
                                    <td
                                      key={cIdx}
                                      className={`px-2.5 py-1.5 border whitespace-pre-wrap ${
                                        rIdx === 0 ? 'font-semibold' : ''
                                      }`}
                                      style={{ borderColor: 'var(--dp-border)' }}
                                    >
                                      {cell}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      );
                    }
                    if (block.kind === 'image' && block.imagePath && assetBaseUrl) {
                      return (
                        <div
                          key={idx}
                          className="my-3 rounded-xl border p-2 flex justify-center"
                          style={{
                            backgroundColor: 'var(--dp-sidebar)',
                            borderColor: 'var(--dp-border)',
                          }}
                        >
                          <img
                            src={buildAssetStreamUrl(
                              assetBaseUrl,
                              toSlashPath(block.imagePath)
                            )}
                            alt={`文档插图 ${idx + 1}`}
                            loading="lazy"
                            className="max-h-[420px] w-auto object-contain rounded"
                          />
                        </div>
                      );
                    }
                    return (
                      <p
                        key={idx}
                        className="text-sm leading-7 whitespace-pre-wrap"
                        style={{ color: 'var(--dp-text)' }}
                      >
                        {block.text}
                      </p>
                    );
                  })
                )}
              </article>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};

export default OfficePane;
