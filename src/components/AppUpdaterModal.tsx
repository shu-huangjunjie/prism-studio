import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  DownloadCloud,
  ExternalLink,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { open as openShellUrl } from '@tauri-apps/plugin-shell';
import { isTauriRuntime } from '@prism/api/client';
import {
  GITHUB_RELEASES_URL,
  type AvailableAppUpdate,
  type UpdateDownloadProgress,
} from '@app/utils/appUpdater';

export type UpdaterUiStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'error'
  | 'unsupported';

interface AppUpdaterModalProps {
  open: boolean;
  status: UpdaterUiStatus;
  currentVersion: string;
  isPortable?: boolean;
  arch?: string;
  availableUpdate: AvailableAppUpdate | null;
  progress: UpdateDownloadProgress | null;
  errorMessage: string | null;
  onClose: () => void;
  onCheckNow: () => void;
  onInstallNow: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const AppUpdaterModal: React.FC<AppUpdaterModalProps> = ({
  open,
  status,
  currentVersion,
  isPortable = false,
  arch = 'x64',
  availableUpdate,
  progress,
  errorMessage,
  onClose,
  onCheckNow,
  onInstallNow,
}) => {
  if (!open) return null;

  const isBusy =
    status === 'checking' || status === 'downloading' || status === 'installing';

  const handleOpenReleases = () => {
    if (isTauriRuntime()) {
      void openShellUrl(GITHUB_RELEASES_URL).catch(() => {
        window.open(GITHUB_RELEASES_URL, '_blank', 'noopener,noreferrer');
      });
    } else {
      window.open(GITHUB_RELEASES_URL, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="应用更新"
      onMouseDown={() => {
        if (!isBusy) onClose();
      }}
      className="fixed inset-0 z-[130] bg-black/45 backdrop-blur-[1.5px] flex items-center justify-center p-4"
    >
      <div
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border shadow-2xl overflow-hidden"
        style={{
          backgroundColor: 'var(--dp-elevated)',
          borderColor: 'var(--dp-border-strong)',
          color: 'var(--dp-text)',
        }}
      >
        {/* Header */}
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between gap-2"
          style={{ borderColor: 'var(--dp-border)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-blue-500/12 text-blue-600 dark:text-sky-400 flex items-center justify-center shrink-0">
              <DownloadCloud className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold leading-tight truncate">
                棱镜工坊 PrismStudio · 自动更新
              </h2>
              <p
                className="text-[11px] font-mono"
                style={{ color: 'var(--dp-text-muted)' }}
              >
                当前版本 v{currentVersion} · {isPortable ? '便携版' : '安装版'} (
                {arch.toUpperCase()})
              </p>
            </div>
          </div>

          {!isBusy && (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭更新窗口"
              className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition"
            >
              <X className="w-4 h-4 opacity-70" />
            </button>
          )}
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 text-xs">
          {status === 'checking' && (
            <div className="flex items-center gap-3 py-3">
              <Loader2 className="w-5 h-5 animate-spin text-blue-500 shrink-0" />
              <div>
                <p className="font-semibold">正在检查 GitHub Releases 最新版本…</p>
                <p
                  className="text-[11px] mt-0.5"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  自动匹配本机架构（Windows x64 / ARM64）并校验更新签名
                </p>
              </div>
            </div>
          )}

          {status === 'up-to-date' && (
            <div className="flex items-start gap-3 py-2">
              <CheckCircle2 className="w-5 h-5 text-emerald-500 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-sm">当前已是最新版本</p>
                <p
                  className="text-[11.5px] mt-1 leading-relaxed"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  本地版本 v{currentVersion} 已与 GitHub Releases 保持同步。后续你推送新的{' '}
                  <code>v*</code> 标签并编译完成后，打开应用即可自动检测更新。
                </p>
              </div>
            </div>
          )}

          {(status === 'available' ||
            status === 'downloading' ||
            status === 'installing') &&
            availableUpdate && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-blue-500/10 border border-blue-500/25">
                  <div className="flex items-center gap-2 min-w-0">
                    <Sparkles className="w-4 h-4 text-blue-600 dark:text-sky-400 shrink-0" />
                    <span className="font-bold text-blue-700 dark:text-sky-300 truncate">
                      发现新版本 v{availableUpdate.version}
                    </span>
                  </div>
                  <span className="text-[11px] font-mono opacity-80 shrink-0">
                    v{availableUpdate.currentVersion} → v{availableUpdate.version}
                  </span>
                </div>

                {availableUpdate.body && (
                  <div
                    className="rounded-xl border p-3 max-h-40 overflow-y-auto whitespace-pre-wrap text-[11.5px] leading-relaxed"
                    style={{
                      backgroundColor: 'var(--dp-surface)',
                      borderColor: 'var(--dp-border)',
                      color: 'var(--dp-text-secondary)',
                    }}
                  >
                    {availableUpdate.body}
                  </div>
                )}

                {status === 'downloading' && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-medium">
                      <span className="flex items-center gap-1.5">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500" />
                        正在下载更新包…
                      </span>
                      <span className="font-mono">
                        {progress?.totalBytes
                          ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)} (${progress.percent ?? 0}%)`
                          : progress
                            ? formatBytes(progress.downloadedBytes)
                            : '准备中…'}
                      </span>
                    </div>
                    <div className="h-2 w-full rounded-full overflow-hidden bg-slate-200 dark:bg-slate-800">
                      <div
                        className="h-full bg-gradient-to-r from-blue-500 to-indigo-500 transition-all duration-150"
                        style={{
                          width: `${progress?.percent ?? 15}%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                {status === 'installing' && (
                  <div className="flex items-center gap-2 text-blue-600 dark:text-sky-400 font-medium py-1">
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    <span>签名校验通过，正在静默安装并自动重启…</span>
                  </div>
                )}

                <p
                  className="text-[11px] leading-relaxed"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  {isPortable
                    ? '便携版将自动下载对应架构压缩包并校验 SHA-256，原地替换 PrismStudio.exe 并重启，同级 data/ 数据目录完全保留。'
                    : '安装版将自动校验 Ed25519 签名并静默升级重启，本地会话库、账号、工作区与技能/MCP 设置完全保留。'}
                </p>
              </div>
            )}

          {status === 'error' && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <p className="font-semibold text-rose-600 dark:text-rose-300">
                  检查或安装更新失败
                </p>
                <p className="text-[11.5px] leading-relaxed break-words opacity-90">
                  {errorMessage}
                </p>
              </div>
            </div>
          )}

          {status === 'unsupported' && (
            <div
              className="rounded-xl border p-3 text-[11.5px] leading-relaxed"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              当前为浏览器预览环境。安装 Windows 桌面版（x64 / ARM64 安装包）后，即可在应用内直接检测并一键安装 GitHub Releases 新版本。
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-2"
          style={{
            borderColor: 'var(--dp-border)',
            backgroundColor: 'var(--dp-surface)',
          }}
        >
          <button
            type="button"
            onClick={handleOpenReleases}
            className="inline-flex items-center gap-1 text-[11.5px] font-medium hover:underline opacity-80 hover:opacity-100"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>GitHub Releases</span>
          </button>

          <div className="flex items-center gap-2">
            {status === 'available' ? (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-black/5 dark:hover:bg-white/10 transition"
                  style={{ borderColor: 'var(--dp-border-strong)' }}
                >
                  稍后提醒
                </button>
                <button
                  type="button"
                  onClick={onInstallNow}
                  className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-sm transition inline-flex items-center gap-1.5"
                >
                  <DownloadCloud className="w-3.5 h-3.5" />
                  <span>立即下载并重启更新</span>
                </button>
              </>
            ) : (
              <>
                {!isBusy && status !== 'unsupported' && (
                  <button
                    type="button"
                    onClick={onCheckNow}
                    className="px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-black/5 dark:hover:bg-white/10 transition inline-flex items-center gap-1.5"
                    style={{ borderColor: 'var(--dp-border-strong)' }}
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>重新检查</span>
                  </button>
                )}
                {!isBusy && (
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition"
                  >
                    知道了
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
