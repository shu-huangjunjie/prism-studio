import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api, errorMessage } from '../api/client';
import { CodexSnapshotInfo } from '../types';
import { formatDateTime } from '../utils/formatters';
import { Button } from './common/Button';
import { Modal } from './common/Modal';
import { useI18n } from '../i18n';

interface CodexSnapshotsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenFolder: (path: string) => void;
  onRestored: () => void;
  onToast: (type: 'success' | 'warning' | 'error' | 'info', message: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const CodexSnapshotsModal: React.FC<CodexSnapshotsModalProps> = ({
  isOpen,
  onClose,
  onOpenFolder,
  onRestored,
  onToast,
}) => {
  const { t, interpolate } = useI18n();
  const [snapshots, setSnapshots] = useState<CodexSnapshotInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<CodexSnapshotInfo | null>(null);
  const [autoRestart, setAutoRestart] = useState(true);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadSnapshots = async () => {
    setLoading(true);
    try {
      const list = await api.listCodexSnapshots();
      setSnapshots(list);
    } catch (err) {
      onToast('error', `加载 Codex 快照列表失败：${errorMessage(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setConfirmRestore(null);
      void loadSnapshots();
    }
  }, [isOpen]);

  const handleCreate = async () => {
    setCreating(true);
    try {
      const snap = await api.createCodexSnapshot();
      onToast(
        snap.healthy ? 'success' : 'warning',
        snap.healthy
          ? `已创建健康快照：${snap.project_count} 个项目 / ${snap.thread_count} 个会话`
          : `已创建快照，但完整性校验存在告警：${(snap.notes ?? []).join('；')}`
      );
      await loadSnapshots();
    } catch (err) {
      onToast('error', `创建 Codex 快照失败：${errorMessage(err)}`);
    } finally {
      setCreating(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!confirmRestore) return;
    setRestoringId(confirmRestore.id);
    try {
      const res = await api.restoreCodexSnapshot(confirmRestore.id, autoRestart);
      setConfirmRestore(null);
      onToast(
        'success',
        `已成功还原 ${res.restored_files.length} 个 Codex 索引文件${
          res.pre_restore_backup_path ? '（原状态已自动留档）' : ''
        }`
      );
      if (res.warnings.length > 0) {
        onToast('warning', res.warnings.slice(0, 3).join('；'));
      }
      await loadSnapshots();
      onRestored();
    } catch (err) {
      onToast('error', `还原 Codex 快照失败：${errorMessage(err)}`);
    } finally {
      setRestoringId(null);
    }
  };

  const handleDelete = async (snap: CodexSnapshotInfo) => {
    setDeletingId(snap.id);
    try {
      await api.deleteCodexSnapshot(snap.id);
      setSnapshots((prev) => prev.filter((item) => item.id !== snap.id));
      if (confirmRestore?.id === snap.id) setConfirmRestore(null);
    } catch (err) {
      onToast('error', `删除快照失败：${errorMessage(err)}`);
    } finally {
      setDeletingId(null);
    }
  };

  const reasonLabel = (reason: string) => {
    if (reason === 'auto') return t.modals.codexSnapshotReasonAuto;
    if (reason === 'pre_restore') return t.modals.codexSnapshotReasonPreRestore;
    return t.modals.codexSnapshotReasonManual;
  };

  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => !restoringId && !creating && onClose()}
      title={t.modals.codexSnapshotsTitle}
      subtitle={t.modals.codexSnapshotsSubtitle}
      widthClass="max-w-3xl"
    >
      <div className="flex flex-col gap-4 text-xs">
        <div className="flex items-center justify-between gap-3 bg-slate-50/90 dark:bg-slate-800/45 p-3 rounded-2xl border border-slate-200/80 dark:border-slate-700/70">
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <ShieldCheck size={15} className="text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
            <span className="leading-relaxed">
              state_5.sqlite · codex.db · .codex-global-state.sqlite · session_index.jsonl
            </span>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />}
              onClick={() => void loadSnapshots()}
              disabled={loading || creating || restoringId !== null}
            >
              {t.skills.refresh}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={
                creating ? (
                  <RefreshCw size={12.5} className="animate-spin" />
                ) : (
                  <Plus size={13} />
                )
              }
              onClick={() => void handleCreate()}
              disabled={creating || restoringId !== null}
            >
              {creating ? t.modals.codexSnapshotCreating : t.modals.codexSnapshotCreate}
            </Button>
          </div>
        </div>

        {confirmRestore && (
          <div className="rounded-2xl border border-amber-300/80 dark:border-amber-500/40 bg-amber-50/85 dark:bg-amber-500/10 p-3.5 space-y-2.5">
            <div className="flex items-start gap-2.5">
              <AlertTriangle size={15} className="text-amber-600 dark:text-amber-400 mt-0.5 flex-shrink-0" />
              <div className="space-y-1 flex-1 min-w-0">
                <div className="font-semibold text-amber-900 dark:text-amber-200">
                  {t.modals.codexSnapshotRestoreConfirmTitle}
                </div>
                <p className="text-[11px] text-amber-800/90 dark:text-amber-200/80 leading-relaxed">
                  {t.modals.codexSnapshotRestoreConfirmDesc}
                </p>
                <div className="text-[10.5px] font-mono text-amber-700/90 dark:text-amber-300/80">
                  {formatDateTime(confirmRestore.created_at)} · {confirmRestore.id}
                </div>
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 pt-1">
              <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoRestart}
                  onChange={(e) => setAutoRestart(e.target.checked)}
                  className="rounded accent-[#0071e3] w-3.5 h-3.5 cursor-pointer"
                />
                {t.modals.codexSnapshotAutoRestart}
              </label>
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmRestore(null)}
                  disabled={restoringId !== null}
                >
                  {t.common.cancel}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon={
                    restoringId ? (
                      <RefreshCw size={12.5} className="animate-spin" />
                    ) : (
                      <RotateCcw size={12.5} />
                    )
                  }
                  onClick={() => void handleConfirmRestore()}
                  disabled={restoringId !== null}
                >
                  {restoringId
                    ? t.modals.codexSnapshotRestoring
                    : t.modals.codexSnapshotConfirmRestore}
                </Button>
              </div>
            </div>
          </div>
        )}

        <div className="max-h-[360px] overflow-y-auto border border-slate-200/80 dark:border-slate-700/70 rounded-2xl bg-black/[0.01] dark:bg-white/[0.02] p-2 space-y-2">
          {loading && snapshots.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-slate-500 gap-2">
              <RefreshCw size={14} className="animate-spin" />
              {t.common.loading}
            </div>
          ) : snapshots.length === 0 ? (
            <div className="text-center py-12 px-6 text-slate-500 dark:text-slate-400 leading-relaxed">
              <History size={22} className="mx-auto mb-2.5 opacity-45" />
              {t.modals.codexSnapshotEmpty}
            </div>
          ) : (
            snapshots.map((snap) => (
              <div
                key={snap.id}
                className="rounded-xl border border-slate-200/75 dark:border-slate-700/65 bg-white/80 dark:bg-slate-900/45 p-3 flex flex-col gap-2"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-slate-900 dark:text-slate-100 font-mono text-[11.5px]">
                        {formatDateTime(snap.created_at)}
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-blue-500/10 text-blue-700 dark:text-sky-300 border border-blue-500/20">
                        {reasonLabel(snap.reason)}
                      </span>
                      {snap.healthy ? (
                        <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                          <CheckCircle2 size={10} />
                          {t.modals.codexSnapshotHealthy}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                          <AlertTriangle size={10} />
                          {t.modals.codexSnapshotUnhealthy}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400">
                      {interpolate(t.modals.codexSnapshotStats, {
                        projects: snap.project_count,
                        threads: snap.thread_count,
                        size: formatBytes(snap.total_bytes),
                      })}
                    </div>
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {snap.files.map((file) => (
                        <span
                          key={file}
                          className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                        >
                          {file}
                        </span>
                      ))}
                    </div>
                    {snap.notes && snap.notes.length > 0 && (
                      <div className="text-[10.5px] text-amber-700 dark:text-amber-300 pt-0.5">
                        {snap.notes.join('；')}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<FolderOpen size={12} />}
                      onClick={() => onOpenFolder(snap.path)}
                      title={t.modals.codexSnapshotOpenDir}
                    />
                    <Button
                      variant="accent"
                      size="sm"
                      icon={<RotateCcw size={12} />}
                      onClick={() => setConfirmRestore(snap)}
                      disabled={restoringId !== null || deletingId === snap.id}
                    >
                      {t.modals.codexSnapshotRestore}
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      icon={<Trash2 size={12} />}
                      onClick={() => void handleDelete(snap)}
                      disabled={restoringId !== null || deletingId === snap.id}
                      title={t.modals.codexSnapshotDelete}
                    />
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-end pt-2 border-t border-slate-200/80 dark:border-slate-700/70">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={restoringId !== null}>
            {t.common.close}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
