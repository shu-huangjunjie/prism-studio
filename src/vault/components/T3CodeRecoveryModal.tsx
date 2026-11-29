import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Folder,
  RefreshCw,
  Search,
} from 'lucide-react';
import { T3CodeCandidate, T3CodeRecoveryReport } from '../types';
import { extractProjectName, formatDateTime } from '../utils/formatters';
import { groupByFolder } from '../utils/codexScope';
import { Button } from './common/Button';
import { Modal } from './common/Modal';
import { useI18n } from '../i18n';

interface T3CodeRecoveryModalProps {
  isOpen: boolean;
  onClose: () => void;
  report: T3CodeRecoveryReport | null;
  onConfirmRecovery: (candidates: T3CodeCandidate[]) => Promise<void>;
  isRecovering: boolean;
}

export const T3CodeRecoveryModal: React.FC<T3CodeRecoveryModalProps> = ({
  isOpen,
  onClose,
  report,
  onConfirmRecovery,
  isRecovering,
}) => {
  const { t, interpolate } = useI18n();
  const [filterText, setFilterText] = useState('');
  const [hideExisting, setHideExisting] = useState(false);
  const [hideImported, setHideImported] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());

  React.useEffect(() => {
    if (report) {
      const initial = new Set(
        report.candidates
          .filter((c) => !c.exists_locally || Boolean(c.has_updates))
          .map((c) => c.thread_id)
      );
      setSelectedIds(initial);
    }
  }, [report]);

  const filteredCandidates = useMemo(() => {
    if (!report) return [];
    let list = report.candidates;
    if (hideExisting) {
      list = list.filter((c) => !c.exists_locally || Boolean(c.has_updates));
    }
    if (hideImported) {
      list = list.filter((c) => !c.is_imported);
    }
    const q = filterText.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (c) =>
          c.title.toLowerCase().includes(q) ||
          c.preview.toLowerCase().includes(q) ||
          (c.project_path && c.project_path.toLowerCase().includes(q)) ||
          (c.provider && c.provider.toLowerCase().includes(q)) ||
          (c.model && c.model.toLowerCase().includes(q))
      );
    }
    return list;
  }, [report, hideExisting, hideImported, filterText]);

  const groups = useMemo(() => {
    return groupByFolder(filteredCandidates, (c) => c.project_path, t.common.uncategorized);
  }, [filteredCandidates, t.common.uncategorized]);

  const toggleSelect = (threadId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
  };

  const toggleGroup = (candidates: T3CodeCandidate[]) => {
    const ids = candidates.map((c) => c.thread_id);
    const allChecked = ids.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allChecked) {
        ids.forEach((id) => next.delete(id));
      } else {
        ids.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const toggleCollapse = (key: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAll = () => {
    setSelectedIds(new Set(filteredCandidates.map((c) => c.thread_id)));
  };

  const selectNone = () => {
    setSelectedIds(new Set());
  };

  const handleConfirm = async () => {
    if (!report) return;
    const selectedList = report.candidates.filter((c) => selectedIds.has(c.thread_id));
    await onConfirmRecovery(selectedList);
  };

  if (!isOpen || !report) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.modals.t3codeRecoveryTitle}
      subtitle={interpolate(t.modals.t3codeRecoverySubtitle, {
        count: report.candidates.length,
        dir: report.t3_home,
      })}
      widthClass="max-w-3xl"
    >
      <div className="flex flex-col gap-4 text-xs">
        {/* Filters and Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-black/[0.02] dark:bg-white/[0.03] p-2.5 rounded-2xl border border-black/[0.06] dark:border-white/[0.08]">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-2.5 text-[#86868b]" size={13} />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder={t.modals.filterPlaceholder}
              className="w-full bg-black/[0.04] dark:bg-white/[0.06] text-[#1d1d1f] dark:text-[#ededf0] text-xs pl-8 pr-3 py-1.5 rounded-full border border-black/[0.08] dark:border-white/[0.1] focus:border-[#0d9488] focus:outline-none placeholder-[#86868b]"
            />
          </div>

          <label className="flex items-center gap-1.5 cursor-pointer text-[#6e6e73] dark:text-[#86868b] hover:text-[#1d1d1f] dark:hover:text-[#ededf0] select-none text-[11px] transition-colors">
            <input
              type="checkbox"
              checked={hideExisting}
              onChange={(e) => setHideExisting(e.target.checked)}
              className="rounded bg-black/[0.05] dark:bg-white/[0.08] border-black/20 dark:border-white/20 text-[#0d9488] w-3.5 h-3.5 cursor-pointer accent-[#0d9488]"
            />
            {t.modals.hideExisting}
          </label>

          <label className="flex items-center gap-1.5 cursor-pointer text-[#6e6e73] dark:text-[#86868b] hover:text-[#1d1d1f] dark:hover:text-[#ededf0] select-none text-[11px] transition-colors">
            <input
              type="checkbox"
              checked={hideImported}
              onChange={(e) => setHideImported(e.target.checked)}
              className="rounded bg-black/[0.05] dark:bg-white/[0.08] border-black/20 dark:border-white/20 text-[#0d9488] w-3.5 h-3.5 cursor-pointer accent-[#0d9488]"
            />
            {t.modals.t3codeHideImported}
          </label>

          <div className="flex items-center gap-1.5">
            <Button variant="ghost" size="sm" onClick={selectAll}>
              {t.modals.selectAll}
            </Button>
            <Button variant="ghost" size="sm" onClick={selectNone}>
              {t.modals.clearAll}
            </Button>
          </div>
        </div>

        {/* Tree List */}
        <div className="max-h-[380px] overflow-y-auto border border-black/[0.08] dark:border-white/[0.08] rounded-2xl bg-black/[0.01] dark:bg-white/[0.02] p-2 space-y-2">
          {groups.length === 0 ? (
            <div className="text-center py-12 text-[#86868b]">{t.modals.noCandidates}</div>
          ) : (
            groups.map((group) => {
              const isCollapsed = collapsedProjects.has(group.key);
              const items = group.items;
              const allChecked =
                items.length > 0 && items.every((c) => selectedIds.has(c.thread_id));
              const projectName = group.path
                ? extractProjectName(group.path)
                : group.name || t.common.uncategorized;

              return (
                <div
                  key={group.key}
                  className="border border-black/[0.06] dark:border-white/[0.06] rounded-xl overflow-hidden bg-white dark:bg-[#192338]"
                >
                  <div className="flex items-center justify-between px-3 py-2 bg-black/[0.025] dark:bg-white/[0.03] border-b border-black/[0.05] dark:border-white/[0.05]">
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={allChecked}
                        onChange={() => toggleGroup(items)}
                        className="rounded bg-black/[0.05] dark:bg-white/[0.08] border-black/20 dark:border-white/20 text-[#0d9488] w-3.5 h-3.5 cursor-pointer accent-[#0d9488]"
                      />
                      <button
                        type="button"
                        onClick={() => toggleCollapse(group.key)}
                        className="flex items-center gap-1.5 text-left font-medium text-[#1d1d1f] dark:text-[#ededf0] hover:text-[#0d9488] transition-colors truncate"
                      >
                        {isCollapsed ? (
                          <ChevronRight size={13} className="text-[#86868b]" />
                        ) : (
                          <ChevronDown size={13} className="text-[#6e6e73] dark:text-[#a1a1a6]" />
                        )}
                        <Folder size={13} className="text-[#0d9488]" />
                        <span title={group.path || projectName}>{projectName}</span>
                      </button>
                    </div>

                    <span className="text-[10px] text-[#6e6e73] dark:text-[#86868b] bg-black/[0.04] dark:bg-white/[0.06] px-2 py-0.5 rounded-full font-medium">
                      {items.length} {t.common.conversations}
                    </span>
                  </div>

                  {!isCollapsed && (
                    <div className="divide-y divide-black/[0.04] dark:divide-white/[0.04]">
                      {items.map((cand) => {
                        const isChecked = selectedIds.has(cand.thread_id);
                        return (
                          <div
                            key={cand.thread_id}
                            onClick={() => toggleSelect(cand.thread_id)}
                            className="flex items-center justify-between px-3.5 py-2 hover:bg-black/[0.03] dark:hover:bg-white/[0.04] cursor-pointer transition-colors"
                          >
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => {}}
                                className="rounded bg-black/[0.05] dark:bg-white/[0.08] border-black/20 dark:border-white/20 text-[#0d9488] w-3.5 h-3.5 flex-shrink-0 cursor-pointer accent-[#0d9488]"
                              />
                              <span
                                className="font-medium text-[#1d1d1f] dark:text-[#ededf0] truncate tracking-tight"
                                title={cand.title}
                              >
                                {cand.title}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 ml-2 flex-shrink-0">
                              {cand.provider && (
                                <span className="text-[10px] text-teal-700 dark:text-teal-300 bg-teal-500/10 px-1.5 py-0.5 rounded-full border border-teal-500/20 font-medium">
                                  {cand.provider}
                                </span>
                              )}
                              {cand.model && (
                                <span
                                  className="text-[10px] text-slate-600 dark:text-slate-300 bg-slate-500/10 px-1.5 py-0.5 rounded-full border border-slate-500/20 max-w-[140px] truncate"
                                  title={cand.model}
                                >
                                  {cand.model}
                                </span>
                              )}
                              {cand.is_imported && (
                                <span className="text-[10px] text-purple-700 dark:text-purple-300 bg-purple-500/10 px-1.5 py-0.5 rounded-full border border-purple-500/20 font-medium">
                                  {t.modals.t3codeImportedBadge}
                                </span>
                              )}
                              {cand.exists_locally ? (
                                cand.has_updates ? (
                                  <span className="flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded-full border border-amber-500/25 font-medium">
                                    <RefreshCw size={10} />
                                    {t.modals.badgeHasUpdates}
                                  </span>
                                ) : (
                                  <span className="flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20 font-medium">
                                    <CheckCircle2 size={10} />
                                    {t.modals.badgeUpToDate}
                                  </span>
                                )
                              ) : (
                                <span className="text-[10px] text-teal-700 dark:text-teal-300 bg-teal-500/10 px-2 py-0.5 rounded-full border border-teal-500/25 font-medium">
                                  {t.modals.badgeNotImported}
                                </span>
                              )}

                              <span className="text-[10px] text-[#86868b] font-mono">
                                {formatDateTime(cand.last_modified_time)}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer info & Buttons */}
        <div className="flex items-center justify-between pt-3 border-t border-black/[0.08] dark:border-white/[0.08]">
          <div className="text-[11px] text-[#6e6e73] dark:text-[#86868b]">
            {interpolate(t.modals.selectedSummary, { count: selectedIds.size })}
          </div>

          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onClose} disabled={isRecovering}>
              {t.common.cancel}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={isRecovering ? <RefreshCw size={13} className="animate-spin" /> : undefined}
              disabled={isRecovering || selectedIds.size === 0}
              onClick={handleConfirm}
            >
              {isRecovering
                ? t.modals.recovering
                : interpolate(t.modals.executeRecovery, { count: selectedIds.size })}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
