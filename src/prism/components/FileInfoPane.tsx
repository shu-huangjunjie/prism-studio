import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileSearch,
  FolderSearch,
  Loader2,
} from 'lucide-react';
import {
  isTauriRuntime,
  openFileInSystem,
  readFileTextPreview,
  revealInExplorer,
} from '@/api/client';
import { FileBadge } from '@/components/FileBadge';
import { useExternalFileWatch } from '@/hooks/useExternalFileWatch';
import type { DocKind, FileTextPreviewPayload } from '@/types';
import { formatFileSize } from '@/utils/pathUtils';

interface FileInfoPaneProps {
  filePath: string;
  name: string;
  kind: Exclude<DocKind, 'folder'>;
  language?: string;
  sizeBytes?: number;
  isActive?: boolean;
  externalCheckTick?: number;
  oversizedCodeWarning?: boolean;
  onForceOpenInCodeEditor?: () => void;
}

function getFileCategoryLabel(ext: string): { title: string; hint: string } {
  const e = ext.toLowerCase();
  if (
    [
      'stl',
      'x_t',
      'x_b',
      'step',
      'stp',
      'igs',
      'iges',
      'obj',
      'ply',
      'fbx',
      'glb',
      'gltf',
      'dwg',
      'dxf',
      'sldprt',
      'sldasm',
      'prt',
      'vtk',
      'vtu',
      'vtp',
      'msh',
      'cas',
      'cgns',
    ].includes(e)
  ) {
    return {
      title: '3D 几何 / CAD / 网格模型文件',
      hint: '可直接调用系统关联的 CAD / 3D 软件（如 SolidWorks、NX、ParaView、3D 查看器）打开，或预览文本头信息。',
    };
  }
  if (
    [
      'npz',
      'npy',
      'pt',
      'pth',
      'ckpt',
      'onnx',
      'safetensors',
      'joblib',
      'pkl',
      'pickle',
      'h5',
      'hdf5',
      'mat',
      'dat',
      'trn',
      'parquet',
      'feather',
      'nc',
    ].includes(e)
  ) {
    return {
      title: '科学计算数据 / 模型权重文件',
      hint: '可在工作台使用 Python 脚本读取分析，或点击下方按钮在资源管理器中定位 / 查看前 256 KB 原始头。',
    };
  }
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(e)) {
    return {
      title: 'Office 文档',
      hint: '点击「用系统默认程序打开」即可在 Word / Excel / PowerPoint / WPS 中直接查看和编辑。',
    };
  }
  if (['zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz', 'tgz', 'whl'].includes(e)) {
    return {
      title: '压缩归档包',
      hint: '可使用系统默认解压工具打开或在资源管理器中定位。',
    };
  }
  if (['exe', 'dll', 'so', 'dylib', 'msi', 'lib', 'pdb'].includes(e)) {
    return {
      title: '可执行程序 / 动态链接库',
      hint: '属于系统二进制文件，建议在资源管理器中定位核对。',
    };
  }
  if (['csv', 'tsv', 'log', 'out', 'json', 'txt'].includes(e)) {
    return {
      title: '大体积文本 / 数据文件',
      hint: '可安全预览前 256 KB 文本内容，或使用系统默认程序打开。',
    };
  }
  return {
    title: '通用本地文件',
    hint: '已纳入工作区索引；可一键用系统默认程序打开、在资源管理器中定位，或预览前 256 KB 内容。',
  };
}

export const FileInfoPane: React.FC<FileInfoPaneProps> = ({
  filePath,
  name,
  kind,
  language,
  sizeBytes,
  isActive = true,
  externalCheckTick = 0,
  oversizedCodeWarning = false,
  onForceOpenInCodeEditor,
}) => {
  const [preview, setPreview] = useState<FileTextPreviewPayload | null>(null);
  const [liveSizeBytes, setLiveSizeBytes] = useState<number | undefined>(sizeBytes);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedPreview, setCopiedPreview] = useState(false);

  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx > 0 ? name.slice(dotIdx + 1).toLowerCase() : '';
  const category = getFileCategoryLabel(ext || language || '');

  const loadPreview = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setLoadingPreview(true);
    setPreviewError(null);
    try {
      const data = await readFileTextPreview(filePath, 256 * 1024);
      setPreview(data);
    } catch (err) {
      setPreviewError(String(err));
    } finally {
      setLoadingPreview(false);
    }
  }, [filePath]);

  // Automatically load safe text/header preview for files <= 2 MB (e.g. .x_t, .stl, .dat, .trn)
  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    setActionError(null);
    setLiveSizeBytes(sizeBytes);
    if (
      isTauriRuntime() &&
      !oversizedCodeWarning &&
      (sizeBytes === undefined || sizeBytes <= 2 * 1024 * 1024)
    ) {
      void loadPreview();
    }
  }, [filePath, sizeBytes, oversizedCodeWarning, loadPreview]);

  useExternalFileWatch({
    filePath,
    enabled: true,
    isActive,
    externalCheckTick,
    allowEmpty: true,
    onExternalChange: ({ sizeBytes: nextSize }) => {
      setLiveSizeBytes(nextSize);
      if (isTauriRuntime() && (!oversizedCodeWarning || preview !== null)) {
        void loadPreview();
      }
    },
  });

  const handleOpenExternal = async () => {
    setActionError(null);
    try {
      await openFileInSystem(filePath);
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleCopyPath = () => {
    void navigator.clipboard.writeText(filePath);
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1600);
  };

  const handleCopyPreview = () => {
    if (!preview?.content) return;
    void navigator.clipboard.writeText(preview.content);
    setCopiedPreview(true);
    window.setTimeout(() => setCopiedPreview(false), 1600);
  };

  const displaySize = preview?.sizeBytes ?? liveSizeBytes;

  return (
    <div className="h-full w-full flex flex-col overflow-hidden">
      {/* Top Action Bar */}
      <div
        className="h-9 px-3 flex items-center justify-between text-xs border-b shrink-0 gap-2 select-none"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
          color: 'var(--dp-text-secondary)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <FileBadge kind={kind} language={language} name={name} />
          <span className="truncate font-medium" title={filePath}>
            {filePath}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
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
            <span className="hidden sm:inline">
              {copiedPath ? '已复制' : '复制路径'}
            </span>
          </button>

          {isTauriRuntime() && (
            <>
              <button
                type="button"
                onClick={() => void revealInExplorer(filePath)}
                title="在资源管理器中定位此文件"
                className="flex items-center gap-1 px-2 py-0.5 rounded border hover:opacity-85 transition"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <FolderSearch className="w-3 h-3" />
                <span className="hidden md:inline">资源管理器</span>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                title="使用 Windows 系统默认关联程序打开"
                className="flex items-center gap-1 px-2.5 py-0.5 rounded bg-blue-600 hover:bg-blue-700 text-white font-semibold transition"
              >
                <ExternalLink className="w-3 h-3" />
                <span>系统默认程序打开</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 min-h-0 overflow-y-auto p-5">
        <div className="max-w-4xl mx-auto space-y-4">
          {/* File Summary Card */}
          <div
            className="rounded-2xl border p-5 space-y-4"
            style={{
              backgroundColor: 'var(--dp-sidebar)',
              borderColor: 'var(--dp-border)',
            }}
          >
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1.5 min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <FileBadge kind={kind} language={language} name={name} />
                  <h2 className="text-base font-bold break-all">{name}</h2>
                </div>
                <div
                  className="text-xs font-medium"
                  style={{ color: 'var(--dp-accent)' }}
                >
                  {category.title}
                </div>
                <p
                  className="text-xs leading-relaxed"
                  style={{ color: 'var(--dp-text-secondary)' }}
                >
                  {oversizedCodeWarning
                    ? '该文本文件体积超过 8 MB，为避免代码编辑器卡顿，已自动切换为轻量预览模式。你可以安全查看前 256 KB 文本、用系统程序打开，或手动强制进入编辑器。'
                    : category.hint}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {isTauriRuntime() && (
                  <button
                    type="button"
                    onClick={() => void handleOpenExternal()}
                    className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-sm transition"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>用系统默认程序打开</span>
                  </button>
                )}
                {isTauriRuntime() && (
                  <button
                    type="button"
                    onClick={() => void revealInExplorer(filePath)}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:opacity-85 transition"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border-strong)',
                    }}
                  >
                    <FolderSearch className="w-3.5 h-3.5" />
                    <span>资源管理器定位</span>
                  </button>
                )}
                {oversizedCodeWarning && onForceOpenInCodeEditor && (
                  <button
                    type="button"
                    onClick={onForceOpenInCodeEditor}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:opacity-85 transition"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border-strong)',
                    }}
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    <span>仍在代码编辑器中打开</span>
                  </button>
                )}
              </div>
            </div>

            {/* Metadata Grid */}
            <div
              className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t text-xs"
              style={{ borderColor: 'var(--dp-border)' }}
            >
              <div
                className="rounded-lg px-3 py-2 border"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border)',
                }}
              >
                <div
                  className="text-[10.5px] mb-0.5"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  文件后缀 / 类型
                </div>
                <div className="font-mono font-semibold">
                  {ext ? `.${ext}` : '(无后缀)'}
                </div>
              </div>
              <div
                className="rounded-lg px-3 py-2 border"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border)',
                }}
              >
                <div
                  className="text-[10.5px] mb-0.5"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  文件大小
                </div>
                <div className="font-mono font-semibold">
                  {typeof displaySize === 'number'
                    ? `${formatFileSize(displaySize)} (${displaySize.toLocaleString()} B)`
                    : '未知'}
                </div>
              </div>
              <div
                className="rounded-lg px-3 py-2 border"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border)',
                }}
              >
                <div
                  className="text-[10.5px] mb-0.5"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  内容编码检测
                </div>
                <div className="font-medium">
                  {loadingPreview
                    ? '检测中...'
                    : preview
                      ? preview.isBinary
                        ? '二进制文件（已读取文件头）'
                        : '纯文本可读（ASCII / UTF-8）'
                      : '点击下方按钮按需检测'}
                </div>
              </div>
            </div>

            {actionError && (
              <div className="rounded-lg px-3 py-2 text-xs bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/25">
                {actionError}
              </div>
            )}
          </div>

          {/* Preview Section */}
          <div
            className="rounded-2xl border overflow-hidden"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border)',
            }}
          >
            <div
              className="px-4 py-2.5 border-b flex items-center justify-between gap-2 text-xs"
              style={{
                backgroundColor: 'var(--dp-sidebar)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <div className="flex items-center gap-2 font-semibold">
                <FileSearch className="w-3.5 h-3.5 text-blue-500" />
                <span>
                  {preview
                    ? preview.isBinary
                      ? '二进制文件头十六进制预览（前 512 字节）'
                      : preview.truncated
                        ? `文本内容预览（前 ${formatFileSize(preview.previewBytes)} / 共 ${formatFileSize(preview.sizeBytes)}）`
                        : `完整文本内容预览（${formatFileSize(preview.previewBytes)}）`
                    : '文本 / 文件头快速预览（最多读取 256 KB）'}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {preview?.content && (
                  <button
                    type="button"
                    onClick={handleCopyPreview}
                    className="flex items-center gap-1 px-2 py-1 rounded border text-[11px] hover:opacity-85 transition"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border-strong)',
                    }}
                  >
                    {copiedPreview ? (
                      <Check className="w-3 h-3 text-emerald-500" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{copiedPreview ? '已复制' : '复制内容'}</span>
                  </button>
                )}
                {isTauriRuntime() && (
                  <button
                    type="button"
                    onClick={() => void loadPreview()}
                    disabled={loadingPreview}
                    className="flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] font-medium hover:opacity-85 transition disabled:opacity-50"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border-strong)',
                    }}
                  >
                    {loadingPreview ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Eye className="w-3 h-3" />
                    )}
                    <span>{preview ? '刷新预览' : '加载预览'}</span>
                  </button>
                )}
              </div>
            </div>

            {loadingPreview ? (
              <div
                className="p-8 text-center text-xs flex items-center justify-center gap-2"
                style={{ color: 'var(--dp-text-muted)' }}
              >
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>正在安全读取文件预览...</span>
              </div>
            ) : previewError ? (
              <div className="p-5 text-xs text-rose-600 dark:text-rose-400">
                预览失败：{previewError}
              </div>
            ) : preview ? (
              <pre
                className="p-4 text-xs font-mono leading-relaxed overflow-auto max-h-[52vh] whitespace-pre-wrap break-all select-text"
                style={{ color: 'var(--dp-text)' }}
              >
                {preview.content || '(空文件)'}
              </pre>
            ) : (
              <div
                className="p-6 text-center text-xs space-y-2"
                style={{ color: 'var(--dp-text-muted)' }}
              >
                <p>
                  为保护内存性能，大体积文件默认不自动载入内容。点击右上角「加载预览」可瞬间读取前 256 KB 文本或文件头。
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
