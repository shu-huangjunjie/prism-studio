import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  getGitFileDiff,
  getWorkspaceGitStatus,
  gitCommitChanges,
  gitStageFile,
  gitSyncRemote,
  gitUnstageFile,
  isTauriRuntime,
} from '@/api/client';
import type { GitDiffPayload, GitFileEntry, GitWorkspaceStatus } from '@/types';
import { getPathBasename } from '@/utils/workspaceUtils';

export interface GitPanelProps {
  rootPaths: string[];
  activeRootPath: string | null;
  onOpenFilePath: (absPath: string) => void;
}

function statusPill(entry: GitFileEntry): { label: string; cls: string } {
  if (entry.untracked) {
    return {
      label: 'U',
      cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
    };
  }
  const code = (entry.staged ? entry.indexStatus : entry.worktreeStatus).trim() || 'M';
  if (code === 'A') {
    return {
      label: 'A',
      cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
    };
  }
  if (code === 'D') {
    return {
      label: 'D',
      cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30',
    };
  }
  return {
    label: code,
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  };
}

export const GitPanel: React.FC<GitPanelProps> = ({
  rootPaths,
  activeRootPath,
  onOpenFilePath,
}) => {
  const [selectedRoot, setSelectedRoot] = useState<string>(
    activeRootPath || rootPaths[0] || ''
  );
  const [status, setStatus] = useState<GitWorkspaceStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [diffModal, setDiffModal] = useState<GitDiffPayload | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  useEffect(() => {
    if (activeRootPath && rootPaths.includes(activeRootPath)) {
      setSelectedRoot(activeRootPath);
    } else if (rootPaths.length > 0 && !rootPaths.includes(selectedRoot)) {
      setSelectedRoot(rootPaths[0]);
    }
  }, [activeRootPath, rootPaths, selectedRoot]);

  const refresh = useCallback(async () => {
    if (!selectedRoot) {
      setStatus(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await getWorkspaceGitStatus(selectedRoot);
      setStatus(res);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [selectedRoot]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2600);
  };

  const handleOpenDiff = async (entry: GitFileEntry) => {
    if (!status?.repoRoot) return;
    setLoadingDiff(true);
    setError(null);
    try {
      const diff = await getGitFileDiff(
        status.repoRoot,
        entry.path,
        entry.staged && !entry.unstaged
      );
      setDiffModal(diff);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoadingDiff(false);
    }
  };

  const handleToggleStage = async (entry: GitFileEntry, stage: boolean) => {
    if (!status?.repoRoot) return;
    setBusyAction(entry.path);
    setError(null);
    try {
      if (stage) {
        await gitStageFile(status.repoRoot, entry.path);
      } else {
        await gitUnstageFile(status.repoRoot, entry.path);
      }
      await refresh();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCommit = async () => {
    if (!status?.repoRoot || !commitMsg.trim()) return;
    setBusyAction('commit');
    setError(null);
    try {
      const hasStaged = status.files.some((f) => f.staged);
      await gitCommitChanges(status.repoRoot, commitMsg.trim(), !hasStaged);
      setCommitMsg('');
      flashNotice('已提交本地更改');
      await refresh();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSync = async (action: 'pull' | 'push') => {
    if (!status?.repoRoot) return;
    setBusyAction(action);
    setError(null);
    try {
      await gitSyncRemote(status.repoRoot, action);
      flashNotice(action === 'push' ? '已推送至远程仓库' : '已从远程拉取最新代码');
      await refresh();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyAction(null);
    }
  };

  if (rootPaths.length === 0) {
    return (
      <div
        className="p-4 text-xs text-center space-y-1.5"
        style={{ color: 'var(--dp-text-muted)' }}
      >
        <GitBranch className="w-6 h-6 mx-auto opacity-50" />
        <div>请先打开项目文件夹以查看 Git 变更与 Diff。</div>
      </div>
    );
  }

  const stagedFiles = status?.files.filter((f) => f.staged) || [];
  const workingFiles = status?.files.filter((f) => f.unstaged || f.untracked) || [];

  return (
    <div
      data-git-panel="true"
      className="flex-1 min-h-0 flex flex-col overflow-hidden text-xs"
    >
      {/* Header & Repo Selector */}
      <div
        className="p-2.5 border-b space-y-2 shrink-0"
        style={{ borderColor: 'var(--dp-border)' }}
      >
        {rootPaths.length > 1 && (
          <select
            value={selectedRoot}
            onChange={(e) => setSelectedRoot(e.target.value)}
            className="w-full px-2 py-1 rounded-lg border text-[11px] outline-none"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text)',
            }}
          >
            {rootPaths.map((p) => (
              <option key={p} value={p}>
                {getPathBasename(p)}
              </option>
            ))}
          </select>
        )}

        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <GitBranch className="w-3.5 h-3.5 text-blue-500 shrink-0" />
            <span className="font-bold truncate">
              {status?.isGitRepo ? status.branch : '非 Git 仓库'}
            </span>
            {status?.isGitRepo && (status.ahead > 0 || status.behind > 0) && (
              <span className="font-mono text-[10px] opacity-75 shrink-0">
                {status.ahead > 0 ? `↑${status.ahead}` : ''}
                {status.behind > 0 ? ` ↓${status.behind}` : ''}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {status?.isGitRepo && isTauriRuntime() && (
              <>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleSync('pull')}
                  title="Git Pull 拉取远程更新"
                  className="p-1 rounded border hover:opacity-85 disabled:opacity-45"
                  style={{
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <ArrowDownToLine className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleSync('push')}
                  title="Git Push 推送至远程"
                  className="p-1 rounded border hover:opacity-85 disabled:opacity-45"
                  style={{
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border)',
                  }}
                >
                  <ArrowUpFromLine className="w-3 h-3" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => void refresh()}
              title="刷新 Git 状态"
              className="p-1 rounded border hover:opacity-85"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Commit Box */}
        {status?.isGitRepo && (
          <div className="space-y-1.5">
            <textarea
              rows={2}
              value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              placeholder="输入提交说明（未手动暂存时将自动暂存全部变更）..."
              className="w-full px-2 py-1.5 rounded-lg border text-[11px] resize-none outline-none"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text)',
              }}
            />
            <button
              type="button"
              disabled={!commitMsg.trim() || status.files.length === 0 || busyAction !== null}
              onClick={() => void handleCommit()}
              className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-45 text-white text-[11.5px] font-semibold transition"
            >
              {busyAction === 'commit' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <GitCommitHorizontal className="w-3.5 h-3.5" />
              )}
              <span>
                提交 ({stagedFiles.length > 0 ? `${stagedFiles.length} 已暂存` : `${status.files.length} 项变更`})
              </span>
            </button>
          </div>
        )}
      </div>

      {notice && (
        <div className="px-2.5 py-1.5 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-b border-emerald-500/20 text-[11px] flex items-center gap-1 shrink-0">
          <Check className="w-3 h-3 shrink-0" />
          <span className="truncate">{notice}</span>
        </div>
      )}
      {error && (
        <div className="px-2.5 py-1.5 bg-rose-500/12 text-rose-600 dark:text-rose-400 border-b border-rose-500/20 text-[11px] break-words shrink-0">
          {error}
        </div>
      )}

      {/* Changes List */}
      <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-3">
        {!status?.isGitRepo ? (
          <div
            className="p-4 text-center text-[11.5px]"
            style={{ color: 'var(--dp-text-muted)' }}
          >
            当前目录尚未初始化 Git 仓库。
          </div>
        ) : status.files.length === 0 ? (
          <div
            className="p-5 text-center text-[11.5px] space-y-1"
            style={{ color: 'var(--dp-text-muted)' }}
          >
            <Check className="w-5 h-5 mx-auto text-emerald-500" />
            <div>工作区很干净，暂无未提交变更。</div>
          </div>
        ) : (
          <>
            {stagedFiles.length > 0 && (
              <div className="space-y-1">
                <div
                  className="px-1 text-[10.5px] font-bold uppercase"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  已暂存 ({stagedFiles.length})
                </div>
                {stagedFiles.map((entry) => {
                  const pill = statusPill(entry);
                  return (
                    <div
                      key={`staged-${entry.path}`}
                      className="group flex items-center justify-between gap-1 px-2 py-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
                      onClick={() => void handleOpenDiff(entry)}
                    >
                      <span
                        className={`px-1 rounded text-[9.5px] font-mono font-bold border shrink-0 ${pill.cls}`}
                      >
                        {pill.label}
                      </span>
                      <span className="flex-1 truncate text-[11.5px]" title={entry.path}>
                        {entry.path}
                      </span>
                      <button
                        type="button"
                        title="取消暂存"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleStage(entry, false);
                        }}
                        className="opacity-70 hover:opacity-100 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10"
                      >
                        <Minus className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {workingFiles.length > 0 && (
              <div className="space-y-1">
                <div
                  className="px-1 text-[10.5px] font-bold uppercase"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  未暂存变更 ({workingFiles.length})
                </div>
                {workingFiles.map((entry) => {
                  const pill = statusPill(entry);
                  return (
                    <div
                      key={`work-${entry.path}`}
                      className="group flex items-center justify-between gap-1 px-2 py-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
                      onClick={() => void handleOpenDiff(entry)}
                    >
                      <span
                        className={`px-1 rounded text-[9.5px] font-mono font-bold border shrink-0 ${pill.cls}`}
                      >
                        {pill.label}
                      </span>
                      <span className="flex-1 truncate text-[11.5px]" title={entry.path}>
                        {entry.path}
                      </span>
                      <button
                        type="button"
                        title="暂存此文件 (git add)"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleStage(entry, true);
                        }}
                        className="opacity-70 hover:opacity-100 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      {/* Unified Diff Preview Modal */}
      {(diffModal || loadingDiff) && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Git Diff 对比"
          className="fixed inset-0 z-[128] flex items-center justify-center bg-black/50 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setDiffModal(null);
          }}
        >
          <div
            className="w-full max-w-4xl max-h-[82vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text)',
            }}
          >
            <div
              className="h-10 px-4 border-b flex items-center justify-between gap-2 shrink-0"
              style={{
                backgroundColor: 'var(--dp-sidebar)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <GitBranch className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                <span className="font-mono text-xs font-bold truncate">
                  {diffModal?.path || '加载差异中...'}
                </span>
                {diffModal?.isUntracked && (
                  <span className="px-1.5 py-0.2 rounded text-[10px] bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 font-semibold">
                    新增文件
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {diffModal && status?.repoRoot && (
                  <button
                    type="button"
                    onClick={() => {
                      const abs = `${status.repoRoot.replace(/[\\/]+$/, '')}\\${diffModal.path.replace(/\//g, '\\')}`;
                      onOpenFilePath(abs);
                      setDiffModal(null);
                    }}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>在工作台打开</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDiffModal(null)}
                  className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed select-text bg-[#0d1117] text-slate-200">
              {loadingDiff ? (
                <div className="p-6 text-center text-slate-400">正在读取 Diff...</div>
              ) : !diffModal?.diff ? (
                <div className="p-6 text-center text-slate-400">暂无文本差异（可能是二进制文件或无内容变更）</div>
              ) : (
                diffModal.diff.split('\n').map((line, i) => {
                  const cls = line.startsWith('+') && !line.startsWith('+++')
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : line.startsWith('-') && !line.startsWith('---')
                      ? 'bg-rose-500/15 text-rose-300'
                      : line.startsWith('@@')
                        ? 'bg-sky-500/15 text-sky-300 font-semibold'
                        : 'text-slate-300';
                  return (
                    <div key={i} className={`px-2 whitespace-pre-wrap break-all ${cls}`}>
                      {line || ' '}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default GitPanel;
