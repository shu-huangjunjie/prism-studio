import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  CloudUpload,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { api, errorMessage } from '../api/client';
import type {
  ArchiveBrowseResult,
  ArchiveWorkspaceConversation,
  GitArchivePushResult,
  GitArchiveSyncResult,
  GitRepoStatus,
  MachineArchiveConfig,
  MachineArchiveImportResult,
  MachineArchiveResult,
} from '../types';
import {
  type AgentSetupMode,
  buildNewMachineAgentPrompt,
  inferArchiveFolderName,
  isLikelyPublicPrismStudioRepo,
  parseArchiveConfigSnippet,
} from '../utils/archiveAgentPrompt';
import { Button } from './common/Button';
import { Modal } from './common/Modal';

interface MachineArchiveModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSyncAndArchiveCompleted: () => Promise<void>;
  onToast: (type: 'success' | 'warning' | 'error' | 'info', message: string) => void;
}

const ARCHIVE_DIR_STORAGE_KEY = 'cv_github_archive_dir';
const ARCHIVE_REMOTE_STORAGE_KEY = 'cv_github_archive_remote';
const ARCHIVE_GROUP_MACHINE_KEY = 'cv_github_archive_group_machine';
const ARCHIVE_MACHINE_NAME_KEY = 'cv_github_archive_machine_name';
const ARCHIVE_BRANCH_STORAGE_KEY = 'cv_github_archive_branch';

const HARNESS_BADGE: Record<string, { label: string; cls: string }> = {
  codex: {
    label: 'Codex',
    cls: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-500/15 dark:text-sky-300 dark:border-blue-500/30',
  },
  antigravity: {
    label: 'Antigravity',
    cls: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-500/15 dark:text-violet-300 dark:border-violet-500/30',
  },
  claude: {
    label: 'Claude',
    cls: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
  },
  t3code: {
    label: 'T3 Code',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
  },
};

function formatFileSize(bytes: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toWebRepoUrl(remote: string): string | null {
  const trimmed = remote.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return trimmed.replace(/\.git$/i, '');
  }
  const sshMatch = trimmed.match(/^git@([^:]+):(.+?)(?:\.git)?$/i);
  if (sshMatch) {
    return `https://${sshMatch[1]}/${sshMatch[2]}`;
  }
  return null;
}

export const MachineArchiveModal: React.FC<MachineArchiveModalProps> = ({
  isOpen,
  onClose,
  onSyncAndArchiveCompleted,
  onToast,
}) => {
  const [tab, setTab] = useState<'export' | 'browse' | 'restore' | 'agent-setup'>('export');
  const [targetDir, setTargetDir] = useState<string>(
    () => localStorage.getItem(ARCHIVE_DIR_STORAGE_KEY) || ''
  );
  const [remoteUrl, setRemoteUrl] = useState<string>(
    () => localStorage.getItem(ARCHIVE_REMOTE_STORAGE_KEY) || ''
  );
  const [branch, setBranch] = useState<string>(
    () => localStorage.getItem(ARCHIVE_BRANCH_STORAGE_KEY) || 'main'
  );
  const [machineName, setMachineName] = useState<string>(
    () => localStorage.getItem(ARCHIVE_MACHINE_NAME_KEY) || ''
  );
  const [groupByMachineDir, setGroupByMachineDir] = useState<boolean>(() => {
    const saved = localStorage.getItem(ARCHIVE_GROUP_MACHINE_KEY);
    return saved === null ? true : saved === '1';
  });
  const [format, setFormat] = useState<'both' | 'markdown' | 'json'>('both');
  const [syncBeforeExport, setSyncBeforeExport] = useState<boolean>(true);
  const [includeArchived, setIncludeArchived] = useState<boolean>(true);

  // Disk-backed archive-config.json metadata & Agent setup prompt state
  const [configPath, setConfigPath] = useState<string>('');
  const [configExistsOnDisk, setConfigExistsOnDisk] = useState<boolean>(false);
  const [knownMachines, setKnownMachines] = useState<string[]>([]);
  const [detectedMachineName, setDetectedMachineName] = useState<string>('');
  const [agentTargetMachine, setAgentTargetMachine] = useState<string>('');
  const [agentSuggestedDir, setAgentSuggestedDir] = useState<string>('');
  const [agentSetupMode, setAgentSetupMode] = useState<AgentSetupMode>('configure_and_push');
  const [copiedAgentPrompt, setCopiedAgentPrompt] = useState<boolean>(false);
  const [showImportSnippet, setShowImportSnippet] = useState<boolean>(false);
  const [importSnippetText, setImportSnippetText] = useState<string>('');
  const [isReloadingConfig, setIsReloadingConfig] = useState<boolean>(false);
  const lastDiskConfigSigRef = useRef<string>('');

  const [gitStatus, setGitStatus] = useState<GitRepoStatus | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [isPushing, setIsPushing] = useState(false);
  const [confirmCleanReset, setConfirmCleanReset] = useState(false);
  const [exportResult, setExportResult] = useState<MachineArchiveResult | null>(null);
  const [pushResult, setPushResult] = useState<GitArchivePushResult | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);

  // Workspace Markdown browser state
  const [browseDir, setBrowseDir] = useState<string>(
    () => localStorage.getItem(ARCHIVE_DIR_STORAGE_KEY) || ''
  );
  const [browseData, setBrowseData] = useState<ArchiveBrowseResult | null>(null);
  const [isLoadingBrowse, setIsLoadingBrowse] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [selectedMachine, setSelectedMachine] = useState<string>('all');
  const [selectedHarness, setSelectedHarness] = useState<string>('all');
  const [workspaceSearch, setWorkspaceSearch] = useState<string>('');
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Set<string>>(() => new Set());
  const [copiedConvId, setCopiedConvId] = useState<string | null>(null);

  // Clone / Pull & Restore state
  const [restoreDir, setRestoreDir] = useState<string>(
    () => localStorage.getItem(ARCHIVE_DIR_STORAGE_KEY) || ''
  );
  const [isCloning, setIsCloning] = useState(false);
  const [syncRepoResult, setSyncRepoResult] = useState<GitArchiveSyncResult | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreResult, setRestoreResult] = useState<MachineArchiveImportResult | null>(null);

  const formRef = useRef({
    targetDir,
    remoteUrl,
    branch,
    machineName,
    groupByMachineDir,
    format,
    syncBeforeExport,
    includeArchived,
  });
  formRef.current = {
    targetDir,
    remoteUrl,
    branch,
    machineName,
    groupByMachineDir,
    format,
    syncBeforeExport,
    includeArchived,
  };
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const configMutationSeqRef = useRef(0);

  const persistArchiveConfig = useCallback(
    async (overrides?: Partial<MachineArchiveConfig>) => {
      configMutationSeqRef.current += 1;
      const cur = formRef.current;
      const next: MachineArchiveConfig = {
        targetDir: (overrides?.targetDir ?? cur.targetDir).trim(),
        remoteUrl: (overrides?.remoteUrl ?? cur.remoteUrl).trim(),
        branch: (overrides?.branch ?? cur.branch).trim() || 'main',
        machineName: (overrides?.machineName ?? cur.machineName).trim(),
        groupByMachineDir: overrides?.groupByMachineDir ?? cur.groupByMachineDir,
        format: overrides?.format ?? cur.format,
        syncBeforeExport: overrides?.syncBeforeExport ?? cur.syncBeforeExport,
        includeArchived: overrides?.includeArchived ?? cur.includeArchived,
      };
      if (next.targetDir) {
        localStorage.setItem(ARCHIVE_DIR_STORAGE_KEY, next.targetDir);
      }
      if (next.remoteUrl) {
        localStorage.setItem(ARCHIVE_REMOTE_STORAGE_KEY, next.remoteUrl);
      }
      if (next.machineName) {
        localStorage.setItem(ARCHIVE_MACHINE_NAME_KEY, next.machineName);
      }
      localStorage.setItem(ARCHIVE_BRANCH_STORAGE_KEY, next.branch);
      localStorage.setItem(ARCHIVE_GROUP_MACHINE_KEY, next.groupByMachineDir ? '1' : '0');
      try {
        const saved = await api.saveMachineArchiveConfig(next);
        lastDiskConfigSigRef.current = JSON.stringify({
          ...saved.config,
          updatedAt: saved.config.updatedAt ?? null,
        });
        setConfigPath(saved.configPath);
        setConfigExistsOnDisk(saved.exists);
        setKnownMachines(saved.knownMachines ?? []);
      } catch {
        // Non-blocking: localStorage still holds settings if disk write fails
      }
    },
    []
  );

  const refreshGitStatus = useCallback(async (dir: string) => {
    const clean = dir.trim();
    if (!clean) {
      setGitStatus(null);
      return;
    }
    try {
      const status = await api.inspectArchiveGitRepo(clean);
      setGitStatus(status);
      if (status.branch) {
        setBranch(status.branch);
        localStorage.setItem(ARCHIVE_BRANCH_STORAGE_KEY, status.branch);
      }
      if (status.remote_url) {
        setRemoteUrl((prev) => {
          if (prev.trim()) return prev;
          localStorage.setItem(ARCHIVE_REMOTE_STORAGE_KEY, status.remote_url!);
          return status.remote_url!;
        });
      }
    } catch {
      setGitStatus(null);
    }
  }, []);

  const loadConfigFromDisk = useCallback(
    async (opts?: { forceNotify?: boolean; silentFocusSync?: boolean }) => {
      const seqAtStart = configMutationSeqRef.current;
      setIsReloadingConfig(true);
      try {
        const state = await api.getMachineArchiveConfig();
        setConfigPath(state.configPath);
        setConfigExistsOnDisk(state.exists);
        setKnownMachines(state.knownMachines ?? []);
        if (state.detectedMachineName) {
          setDetectedMachineName(state.detectedMachineName);
        }

        // Skip applying disk snapshot if user modified/saved fields while this read was in flight
        if (!opts?.forceNotify && configMutationSeqRef.current !== seqAtStart) {
          return;
        }

        if (state.exists) {
          const sig = JSON.stringify({
            ...state.config,
            updatedAt: state.config.updatedAt ?? null,
          });
          const changedOnDisk = sig !== lastDiskConfigSigRef.current;
          lastDiskConfigSigRef.current = sig;

          if (changedOnDisk || opts?.forceNotify) {
            const cfg = state.config;
            if (cfg.targetDir) {
              setTargetDir(cfg.targetDir);
              setBrowseDir(cfg.targetDir);
              setRestoreDir(cfg.targetDir);
              localStorage.setItem(ARCHIVE_DIR_STORAGE_KEY, cfg.targetDir);
            }
            if (cfg.remoteUrl) {
              setRemoteUrl(cfg.remoteUrl);
              localStorage.setItem(ARCHIVE_REMOTE_STORAGE_KEY, cfg.remoteUrl);
            }
            if (cfg.branch) {
              setBranch(cfg.branch);
              localStorage.setItem(ARCHIVE_BRANCH_STORAGE_KEY, cfg.branch);
            }
            const nextMachine = cfg.machineName || state.detectedMachineName || '';
            if (nextMachine) {
              setMachineName(nextMachine);
              localStorage.setItem(ARCHIVE_MACHINE_NAME_KEY, nextMachine);
            }
            setGroupByMachineDir(cfg.groupByMachineDir);
            localStorage.setItem(
              ARCHIVE_GROUP_MACHINE_KEY,
              cfg.groupByMachineDir ? '1' : '0'
            );
            setFormat(cfg.format);
            setSyncBeforeExport(cfg.syncBeforeExport);
            setIncludeArchived(cfg.includeArchived);
            if (cfg.targetDir) {
              void refreshGitStatus(cfg.targetDir);
            }
            if (opts?.forceNotify) {
              onToastRef.current('success', '已从 archive-config.json 重新载入最新归档配置');
            } else if (opts?.silentFocusSync) {
              onToastRef.current('info', '检测到 archive-config.json 已更新，已自动填入最新配置');
            }
          }
        } else {
          // Migrate legacy localStorage config to archive-config.json if present
          const legacyDir = localStorage.getItem(ARCHIVE_DIR_STORAGE_KEY)?.trim() || '';
          const legacyRemote = localStorage.getItem(ARCHIVE_REMOTE_STORAGE_KEY)?.trim() || '';
          const legacyMachine = localStorage.getItem(ARCHIVE_MACHINE_NAME_KEY)?.trim() || '';
          const fallbackName = legacyMachine || state.detectedMachineName || '';
          setMachineName((prev) => prev || fallbackName);
          if (legacyDir || legacyRemote) {
            void persistArchiveConfig({
              targetDir: legacyDir,
              remoteUrl: legacyRemote,
              machineName: fallbackName,
            });
          } else if (opts?.forceNotify) {
            onToastRef.current('info', '磁盘尚未找到 archive-config.json，保存或导出后将自动生成');
          }
        }
      } catch {
        api
          .getMachineName()
          .then((name) => {
            setDetectedMachineName(name);
            setMachineName((prev) => prev || name);
          })
          .catch(() => {});
      } finally {
        setIsReloadingConfig(false);
      }
    },
    [persistArchiveConfig, refreshGitStatus]
  );

  const loadWorkspaces = useCallback(async (dir: string, focusWorkspace?: string) => {
    const clean = dir.trim();
    if (!clean) {
      setBrowseData(null);
      setBrowseError(null);
      return;
    }
    setIsLoadingBrowse(true);
    setBrowseError(null);
    try {
      const data = await api.listArchiveWorkspaces(clean);
      setBrowseData(data);
      setExpandedWorkspaces((prev) => {
        const next = new Set(prev);
        if (focusWorkspace) {
          for (const ws of data.workspaces) {
            if (ws.workspace_name === focusWorkspace) {
              next.add(`${ws.machine_name}::${ws.workspace_name}`);
            }
          }
        } else if (next.size === 0 && data.workspaces.length > 0) {
          next.add(`${data.workspaces[0].machine_name}::${data.workspaces[0].workspace_name}`);
        }
        return next;
      });
    } catch (err) {
      setBrowseData(null);
      setBrowseError(errorMessage(err));
    } finally {
      setIsLoadingBrowse(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setExportResult(null);
    setPushResult(null);
    setPushError(null);
    setConfirmCleanReset(false);
    setRestoreResult(null);
    setSyncRepoResult(null);
    setCopiedAgentPrompt(false);
    void loadConfigFromDisk();
  }, [isOpen, loadConfigFromDisk]);

  // Auto-reload archive-config.json when window regains focus (e.g. an external Agent just wrote it)
  useEffect(() => {
    if (!isOpen) return;
    const onFocus = () => {
      void loadConfigFromDisk({ silentFocusSync: true });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [isOpen, loadConfigFromDisk]);

  useEffect(() => {
    if (!isOpen) return;
    const savedDir = targetDir.trim();
    if (savedDir) {
      void refreshGitStatus(savedDir);
    }
  }, [isOpen, refreshGitStatus, targetDir]);

  useEffect(() => {
    if (!isOpen || tab !== 'browse') return;
    const effectiveDir = browseDir.trim() || targetDir.trim();
    if (effectiveDir && effectiveDir !== browseDir) {
      setBrowseDir(effectiveDir);
    }
    if (effectiveDir) {
      void loadWorkspaces(effectiveDir);
    }
  }, [isOpen, tab, browseDir, targetDir, loadWorkspaces]);

  const handlePickExportDir = async () => {
    try {
      const picked = await api.pickFolderPath(targetDir || undefined);
      if (picked) {
        setTargetDir(picked);
        setBrowseDir(picked);
        setRestoreDir(picked);
        void persistArchiveConfig({ targetDir: picked });
        void refreshGitStatus(picked);
      }
    } catch (err) {
      onToast('error', `选择目录失败：${errorMessage(err)}`);
    }
  };

  const handlePickBrowseDir = async () => {
    try {
      const picked = await api.pickFolderPath(browseDir || targetDir || undefined);
      if (picked) {
        setBrowseDir(picked);
        void loadWorkspaces(picked);
      }
    } catch (err) {
      onToast('error', `选择目录失败：${errorMessage(err)}`);
    }
  };

  const handlePickRestoreDir = async () => {
    try {
      const picked = await api.pickFolderPath(restoreDir || undefined);
      if (picked) {
        setRestoreDir(picked);
      }
    } catch (err) {
      onToast('error', `选择目录失败：${errorMessage(err)}`);
    }
  };

  const performExport = async (
    pullBeforeExport = false,
    cleanExisting = false
  ): Promise<MachineArchiveResult | null> => {
    const dir = targetDir.trim();
    if (!dir) {
      onToast('warning', '请先选择一个保存目录（建议选择你的本地 GitHub 私有仓库文件夹）');
      return null;
    }
    await persistArchiveConfig({ targetDir: dir });
    if (syncBeforeExport) {
      await api.syncAllHarnesses();
    }
    const res = await api.exportMachineArchive({
      target_dir: dir,
      format,
      include_archived: includeArchived,
      machine_name: machineName.trim() || null,
      group_by_machine_dir: groupByMachineDir,
      pull_before_export: pullBeforeExport,
      clean_existing: cleanExisting,
    });
    setExportResult(res);
    setBrowseDir(dir);
    setRestoreDir(dir);
    await onSyncAndArchiveCompleted();
    return res;
  };

  const handleExportOnly = async () => {
    setIsExporting(true);
    setExportResult(null);
    setPushResult(null);
    setPushError(null);
    try {
      const res = await performExport();
      if (res) {
        await refreshGitStatus(targetDir.trim());
        onToast(
          'success',
          `已保存本机全部对话：${res.total_conversations} 个会话、${res.total_messages} 条消息`
        );
      }
    } catch (err) {
      onToast('error', `保存本机对话归档失败：${errorMessage(err)}`);
    } finally {
      setIsExporting(false);
    }
  };

  const handleExportAndPush = async (resetHistory = false) => {
    const dir = targetDir.trim();
    const remote = remoteUrl.trim() || gitStatus?.remote_url?.trim() || '';
    if (!dir) {
      onToast('warning', '请先选择本地归档文件夹');
      return;
    }
    if (!remote) {
      onToast('warning', '请先填写 GitHub 私有仓库地址（例如 https://github.com/你的用户名/仓库名.git）');
      return;
    }
    if (isLikelyPublicPrismStudioRepo(remote)) {
      onToast(
        'error',
        '检测到你填写的是 PrismStudio 软件公开仓库！为防止隐私泄露，请改填你的 Private 私有对话归档仓库地址。'
      );
      return;
    }
    setConfirmCleanReset(false);
    setIsPushing(true);
    setPushResult(null);
    setPushError(null);
    try {
      const res = await performExport(!resetHistory, resetHistory);
      if (!res) return;
      const today = new Date().toISOString().slice(0, 10);
      const effectiveBranch = gitStatus?.branch || branch.trim() || 'main';
      const pushRes = await api.pushMachineArchiveToGithub({
        target_dir: dir,
        remote_url: remote,
        branch: effectiveBranch,
        commit_message: resetHistory
          ? `backup(${res.machine_name}): clean reset ${res.total_conversations} conversations (${today})`
          : `backup(${res.machine_name}): ${res.total_conversations} conversations (${today})`,
        reset_history: resetHistory,
      });
      setPushResult(pushRes);
      void persistArchiveConfig({
        targetDir: dir,
        remoteUrl: pushRes.remote_url,
        branch: pushRes.branch || effectiveBranch,
      });
      await refreshGitStatus(dir);
      onToast(
        'success',
        resetHistory
          ? `已清空旧数据并全新推送至 GitHub：${res.total_conversations} 个会话已同步`
          : `已一键推送至 GitHub：${res.total_conversations} 个会话已同步`
      );
    } catch (err) {
      const msg = errorMessage(err);
      setPushError(msg);
      onToast('error', `推送到 GitHub 失败：${msg}`);
    } finally {
      setIsPushing(false);
    }
  };

  const handleCopyMarkdownHandoff = async (conv: ArchiveWorkspaceConversation) => {
    if (!conv.abs_markdown_path) {
      onToast('warning', '该会话尚未生成 Markdown 文件，请先以 Markdown 格式导出');
      return;
    }
    try {
      const mdText = await api.readArchiveMarkdown(conv.abs_markdown_path);
      await navigator.clipboard.writeText(mdText);
      setCopiedConvId(conv.id);
      setTimeout(() => {
        setCopiedConvId((cur) => (cur === conv.id ? null : cur));
      }, 2200);
      onToast(
        'success',
        `已复制「${conv.title}」完整 Markdown 接力内容，直接粘贴发送给任意 Harness 即可继续开发`
      );
    } catch (err) {
      onToast('error', `复制 Markdown 失败：${errorMessage(err)}`);
    }
  };

  const handleOpenMarkdownInWorkbench = async (conv: ArchiveWorkspaceConversation) => {
    if (!conv.abs_markdown_path) return;
    try {
      await api.openInPrismStudio(
        conv.abs_markdown_path,
        'file',
        undefined,
        conv.project_path || undefined
      );
      onClose();
    } catch (err) {
      onToast('error', `在工作台打开失败：${errorMessage(err)}`);
    }
  };

  const handleCloneOrPull = async () => {
    const url = remoteUrl.trim();
    const dir = restoreDir.trim();
    if (!url) {
      onToast('warning', '请填写 GitHub 仓库地址');
      return;
    }
    if (!dir) {
      onToast('warning', '请选择本地保存目录（首次克隆请选择空文件夹）');
      return;
    }
    void persistArchiveConfig({ remoteUrl: url, targetDir: dir });
    setIsCloning(true);
    setSyncRepoResult(null);
    try {
      const res = await api.cloneOrPullArchiveRepo(url, dir);
      setSyncRepoResult(res);
      setTargetDir(dir);
      setBrowseDir(dir);
      await refreshGitStatus(dir);
      onToast('success', res.summary);
    } catch (err) {
      onToast('error', errorMessage(err));
    } finally {
      setIsCloning(false);
    }
  };

  const handleRestore = async () => {
    const dir = restoreDir.trim();
    if (!dir) {
      onToast('warning', '请先选择从 GitHub 拉取的对话归档目录');
      return;
    }
    setIsRestoring(true);
    setRestoreResult(null);
    try {
      const res = await api.importMachineArchive(dir);
      setRestoreResult(res);
      await onSyncAndArchiveCompleted();
      onToast(
        'success',
        `恢复导入完成：新增 ${res.new_conversation_count} 个会话，写入 ${res.message_count} 条消息`
      );
    } catch (err) {
      onToast('error', `从归档目录恢复失败：${errorMessage(err)}`);
    } finally {
      setIsRestoring(false);
    }
  };

  const filteredWorkspaces = useMemo(() => {
    if (!browseData) return [];
    const q = workspaceSearch.trim().toLowerCase();
    return browseData.workspaces
      .filter((ws) => selectedMachine === 'all' || ws.machine_name === selectedMachine)
      .map((ws) => {
        const byHarness =
          selectedHarness === 'all'
            ? ws.conversations
            : ws.conversations.filter((c) => c.harness === selectedHarness);
        if (!q) {
          return {
            ...ws,
            conversation_count: byHarness.length,
            conversations: byHarness,
          };
        }
        const wsMatches =
          ws.workspace_name.toLowerCase().includes(q) ||
          (ws.project_path || '').toLowerCase().includes(q);
        if (wsMatches) {
          return {
            ...ws,
            conversation_count: byHarness.length,
            conversations: byHarness,
          };
        }
        const matchedConvs = byHarness.filter(
          (c) =>
            c.title.toLowerCase().includes(q) ||
            c.harness.toLowerCase().includes(q)
        );
        return {
          ...ws,
          conversation_count: matchedConvs.length,
          conversations: matchedConvs,
        };
      })
      .filter((ws) => ws.conversations.length > 0);
  }, [browseData, selectedMachine, selectedHarness, workspaceSearch]);

  const toggleWorkspace = (key: string) => {
    setExpandedWorkspaces((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const jumpToWorkspaceBrowser = (workspaceName?: string) => {
    const dir = targetDir.trim() || restoreDir.trim();
    if (dir) {
      setBrowseDir(dir);
      void loadWorkspaces(dir, workspaceName);
    }
    setTab('browse');
  };

  const effectiveRemoteUrl = (remoteUrl.trim() || gitStatus?.remote_url?.trim() || '').trim();
  const effectiveBranch = (gitStatus?.branch || branch.trim() || 'main').trim() || 'main';
  const isPublicRepoWarning = isLikelyPublicPrismStudioRepo(effectiveRemoteUrl);

  const allKnownMachines = useMemo(() => {
    const set = new Set<string>();
    for (const m of knownMachines) {
      if (m.trim()) set.add(m.trim());
    }
    for (const m of browseData?.machines ?? []) {
      if (m.trim()) set.add(m.trim());
    }
    if (machineName.trim()) set.add(machineName.trim());
    return Array.from(set);
  }, [browseData?.machines, knownMachines, machineName]);

  const defaultSuggestedDirForNewPc = useMemo(() => {
    const folderName = inferArchiveFolderName(targetDir, effectiveRemoteUrl);
    return `D:\\${folderName}`;
  }, [effectiveRemoteUrl, targetDir]);

  const generatedAgentPrompt = useMemo(
    () =>
      buildNewMachineAgentPrompt({
        remoteUrl: effectiveRemoteUrl,
        branch: effectiveBranch,
        suggestedLocalDir: agentSuggestedDir.trim() || defaultSuggestedDirForNewPc,
        targetMachineName: agentTargetMachine.trim(),
        sourceMachineName: machineName.trim() || detectedMachineName,
        knownMachines: allKnownMachines,
        groupByMachineDir,
        format,
        syncBeforeExport,
        includeArchived,
        mode: agentSetupMode,
      }),
    [
      agentSetupMode,
      agentSuggestedDir,
      agentTargetMachine,
      allKnownMachines,
      defaultSuggestedDirForNewPc,
      detectedMachineName,
      effectiveBranch,
      effectiveRemoteUrl,
      format,
      groupByMachineDir,
      includeArchived,
      machineName,
      syncBeforeExport,
    ]
  );

  const handleCopyAgentPrompt = async () => {
    if (!effectiveRemoteUrl) {
      onToast(
        'warning',
        '请先填写你的 GitHub 私有仓库地址，再复制新电脑 Agent 配置提示词'
      );
      setTab('agent-setup');
      return;
    }
    if (isPublicRepoWarning) {
      onToast(
        'error',
        '当前地址是 PrismStudio 公开软件仓库，请先改成你的 Private 私有归档仓库再复制提示词'
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(generatedAgentPrompt);
      setCopiedAgentPrompt(true);
      setTimeout(() => setCopiedAgentPrompt(false), 2600);
      onToast(
        'success',
        '已复制「新电脑 Agent 配置提示词」，直接发给另一台电脑的 Antigravity / Codex / Claude 即可一键配好'
      );
    } catch (err) {
      onToast('error', `复制提示词失败：${errorMessage(err)}`);
    }
  };

  const handleApplyImportSnippet = async () => {
    const parsed = parseArchiveConfigSnippet(importSnippetText);
    if (!parsed) {
      onToast(
        'warning',
        '未识别到有效配置，请粘贴 archive-config.json、GitHub 私有仓库地址或完整提示词'
      );
      return;
    }
    if (parsed.remoteUrl && isLikelyPublicPrismStudioRepo(parsed.remoteUrl)) {
      onToast('error', '导入内容指向 PrismStudio 公开仓库，已拦截以防误推私密对话');
      return;
    }
    if (parsed.targetDir) {
      setTargetDir(parsed.targetDir);
      setBrowseDir(parsed.targetDir);
      setRestoreDir(parsed.targetDir);
    }
    if (parsed.remoteUrl) {
      setRemoteUrl(parsed.remoteUrl);
    }
    if (parsed.branch) {
      setBranch(parsed.branch);
    }
    if (parsed.machineName) {
      setMachineName(parsed.machineName);
    }
    if (typeof parsed.groupByMachineDir === 'boolean') {
      setGroupByMachineDir(parsed.groupByMachineDir);
    }
    if (parsed.format) {
      setFormat(parsed.format);
    }
    if (typeof parsed.syncBeforeExport === 'boolean') {
      setSyncBeforeExport(parsed.syncBeforeExport);
    }
    if (typeof parsed.includeArchived === 'boolean') {
      setIncludeArchived(parsed.includeArchived);
    }

    await persistArchiveConfig(parsed);
    if (parsed.targetDir) {
      void refreshGitStatus(parsed.targetDir);
    }
    setImportSnippetText('');
    setShowImportSnippet(false);
    setTab('export');
    onToast('success', '已识别并保存归档配置到 archive-config.json，所有栏位已自动填好');
  };

  const webRepoUrl = toWebRepoUrl(effectiveRemoteUrl);
  const busy = isExporting || isPushing || isCloning || isRestoring;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="本机全量对话归档 & GitHub 同步"
      subtitle="按工作文件夹整理纯 Markdown 对话（单条即可复制发给任意 Harness 接力），并附带无损数据库供换机整库克隆恢复"
      widthClass="max-w-3xl"
    >
      <div className="space-y-4">
        {/* Mode Switch */}
        <div className="inline-flex flex-wrap p-1 rounded-xl bg-slate-100 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700/70 gap-1">
          <button
            type="button"
            onClick={() => setTab('export')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors ${
              tab === 'export'
                ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-sky-300 shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <CloudUpload size={13} />
            一键导出并推送 GitHub
          </button>
          <button
            type="button"
            onClick={() => setTab('browse')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors ${
              tab === 'browse'
                ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-sky-300 shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Folder size={13} />
            工作文件夹 MD（单条接力）
          </button>
          <button
            type="button"
            onClick={() => setTab('restore')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors ${
              tab === 'restore'
                ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-sky-300 shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Upload size={13} />
            从归档目录恢复导入（换机还原）
          </button>
          <button
            type="button"
            onClick={() => setTab('agent-setup')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors ${
              tab === 'agent-setup'
                ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-sky-300 shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Sparkles size={13} />
            新电脑 Agent 配置
          </button>
        </div>

        {tab === 'export' ? (
          <div className="space-y-3.5">
            {/* Target Directory */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                本地仓库保存目录
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                  onBlur={() => {
                    void refreshGitStatus(targetDir);
                    if (targetDir.trim()) {
                      void persistArchiveConfig({ targetDir });
                    }
                  }}
                  placeholder="例如：D:\huangjunjie\my-ai-conversations"
                  className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
                <Button
                  variant="secondary"
                  icon={<FolderOpen size={13} />}
                  onClick={handlePickExportDir}
                >
                  选择文件夹
                </Button>
              </div>
              {gitStatus && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border ${
                      !gitStatus.git_available
                        ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30'
                        : gitStatus.is_git_repo
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                          : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                    }`}
                  >
                    <GitBranch size={11} />
                    {!gitStatus.git_available
                      ? '未检测到 Git'
                      : gitStatus.is_git_repo
                        ? `Git 仓库（分支 ${gitStatus.branch || 'main'}）`
                        : '尚未初始化 Git（点击一键推送时将自动初始化）'}
                  </span>
                  {gitStatus.is_git_repo && gitStatus.pending_changes > 0 && (
                    <span>待提交变更：{gitStatus.pending_changes} 项</span>
                  )}
                </div>
              )}
            </div>

            {/* GitHub Remote URL */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                GitHub 私有仓库地址（HTTPS 或 SSH）
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={remoteUrl}
                  onChange={(e) => {
                    setRemoteUrl(e.target.value);
                    localStorage.setItem(ARCHIVE_REMOTE_STORAGE_KEY, e.target.value.trim());
                  }}
                  onBlur={() => {
                    if (remoteUrl.trim()) {
                      void persistArchiveConfig({ remoteUrl });
                    }
                  }}
                  placeholder="https://github.com/你的用户名/ai-conversations-backup.git"
                  className="flex-1 px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
                {webRepoUrl && (
                  <Button
                    variant="secondary"
                    icon={<ExternalLink size={13} />}
                    onClick={() => void api.openExternalUrl(webRepoUrl)}
                  >
                    打开 GitHub
                  </Button>
                )}
              </div>
              {isPublicRepoWarning && (
                <div className="flex items-start gap-1.5 rounded-lg border border-rose-300 dark:border-rose-700/70 bg-rose-50/90 dark:bg-rose-950/40 px-2.5 py-2 text-[11.5px] text-rose-700 dark:text-rose-200">
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  <span>
                    注意：这是 <b>PrismStudio 软件本身的公开仓库</b>！为避免私密对话泄露，请改填你的 Private 私有备份仓库（例如 <code className="font-mono">ai-conversations-backup.git</code>）。
                  </span>
                </div>
              )}
            </div>

            {/* Machine Name & Format */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                  本机标识名称
                </label>
                <input
                  type="text"
                  value={machineName}
                  onChange={(e) => {
                    setMachineName(e.target.value);
                    localStorage.setItem(ARCHIVE_MACHINE_NAME_KEY, e.target.value.trim());
                  }}
                  onBlur={() => {
                    if (machineName.trim()) {
                      void persistArchiveConfig({ machineName });
                    }
                  }}
                  placeholder="例如：LEIZUOSHENG-RTX"
                  className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                  导出格式
                </label>
                <select
                  value={format}
                  onChange={(e) => {
                    const nextFmt = e.target.value as 'both' | 'markdown' | 'json';
                    setFormat(nextFmt);
                    void persistArchiveConfig({ format: nextFmt });
                  }}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                >
                  <option value="both">
                    Markdown + JSON（推荐：工作目录读 MD 接力 + 整库无损还原）
                  </option>
                  <option value="markdown">仅 Markdown（按工作文件夹生成纯 MD 接力文件）</option>
                  <option value="json">仅 JSON（仅导出无损恢复数据库）</option>
                </select>
              </div>
            </div>

            {/* Checkboxes */}
            <div className="space-y-2 rounded-xl border border-slate-200/80 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-900/40 p-3 text-xs">
              <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={syncBeforeExport}
                  onChange={(e) => {
                    setSyncBeforeExport(e.target.checked);
                    void persistArchiveConfig({ syncBeforeExport: e.target.checked });
                  }}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span>
                  导出前先一键全量扫描全部 Harness（Codex / Antigravity / Claude Code / T3 Code）
                </span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={includeArchived}
                  onChange={(e) => {
                    setIncludeArchived(e.target.checked);
                    void persistArchiveConfig({ includeArchived: e.target.checked });
                  }}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span>包含已归档的历史会话</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={groupByMachineDir}
                  onChange={(e) => {
                    setGroupByMachineDir(e.target.checked);
                    void persistArchiveConfig({ groupByMachineDir: e.target.checked });
                  }}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span>
                  按机器名建子目录（写入{' '}
                  <code className="px-1 rounded bg-slate-200/70 dark:bg-slate-800">
                    machines/{machineName || '本机'}/workspaces/&lt;harness&gt;/&lt;工作文件夹&gt;/*.md
                  </code>
                  ，多台电脑共用同一个仓库）
                </span>
              </label>
            </div>

            {/* Layout & Private Repo Tip */}
            <div className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/80 dark:bg-amber-950/30 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <ShieldAlert size={15} className="shrink-0 mt-0.5" />
              <span className="leading-relaxed">
                目录分工清晰：<code className="font-mono">workspaces/&lt;harness&gt;/&lt;工作文件夹&gt;/*.md</code>{' '}
                先按 Codex / Antigravity / Claude / T3 Code 再按工作目录分类（单条复制即可接力）；
                <code className="font-mono">database/</code>{' '}
                存放给软件换机整库无损还原用的结构化 JSON。请务必推送到 <b>Private 私有仓库</b>。
              </span>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  variant="danger"
                  size="sm"
                  icon={<Trash2 size={13} />}
                  disabled={busy}
                  onClick={() => setConfirmCleanReset((v) => !v)}
                  title="清空本地旧归档并重置远端提交历史，仅保留本次全新导出的干净目录"
                >
                  清空旧数据并全新重推
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={copiedAgentPrompt ? <Check size={13} /> : <Sparkles size={13} />}
                  onClick={() =>
                    effectiveRemoteUrl
                      ? void handleCopyAgentPrompt()
                      : setTab('agent-setup')
                  }
                  title="一键复制给另一台电脑的 Antigravity / Codex / Claude Agent，自动完成克隆、写配置与首次备份"
                >
                  {copiedAgentPrompt ? '已复制新电脑提示词' : '复制新电脑 Agent 提示词'}
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  icon={
                    isExporting ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Download size={14} />
                    )
                  }
                  disabled={busy}
                  onClick={handleExportOnly}
                >
                  {isExporting ? '正在保存本地…' : '立即保存本机全部对话'}
                </Button>
                <Button
                  variant="primary"
                  icon={
                    isPushing ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <CloudUpload size={14} />
                    )
                  }
                  disabled={busy}
                  onClick={() => void handleExportAndPush(false)}
                >
                  {isPushing ? '正在同步并推送到 GitHub…' : '一键保存并推送到 GitHub'}
                </Button>
              </div>
            </div>

            {/* Clean Reset Confirmation Banner */}
            {confirmCleanReset && (
              <div className="rounded-xl border border-rose-300 dark:border-rose-700/70 bg-rose-50/90 dark:bg-rose-950/40 p-3 text-xs space-y-2.5">
                <div className="flex items-start gap-2 text-rose-800 dark:text-rose-200">
                  <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                  <div className="space-y-1 leading-relaxed">
                    <div className="font-semibold">确认清空 GitHub 旧数据并全新重推？</div>
                    <div>
                      将清理本地目录中的旧归档文件（保留 <code className="font-mono">.git</code>），以最新{' '}
                      <code className="font-mono">workspaces/&lt;harness&gt;/&lt;工作文件夹&gt;/*.md</code>{' '}
                      结构重新导出，并强制覆盖远端 <code className="font-mono">{gitStatus?.branch || 'main'}</code>{' '}
                      分支的旧提交历史（若远端已有其他电脑的数据，请先拉取再操作）。
                    </div>
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setConfirmCleanReset(false)}
                  >
                    取消
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={isPushing ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                    disabled={busy}
                    onClick={() => void handleExportAndPush(true)}
                  >
                    确认清空并重新推送
                  </Button>
                </div>
              </div>
            )}

            {/* Push Error Card */}
            {pushError && (
              <div className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50/80 dark:bg-rose-950/30 p-3 text-xs text-rose-700 dark:text-rose-200 flex items-start gap-2">
                <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                <div className="space-y-1 whitespace-pre-wrap break-all">
                  <div className="font-semibold">推送未完成（本地对话已保存成功）</div>
                  <div>{pushError}</div>
                </div>
              </div>
            )}

            {/* Export / Push Result Card */}
            {(exportResult || pushResult) && (
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-3.5 space-y-3 text-xs">
                {exportResult && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-semibold text-emerald-800 dark:text-emerald-200">
                        <CheckCircle2 size={15} />
                        <span>
                          已导出 {exportResult.total_conversations} 个会话、{exportResult.total_messages} 条消息
                        </span>
                      </div>
                      <span className="text-[11px] text-emerald-700 dark:text-emerald-300 font-mono">
                        更新 {exportResult.written_files} 个文件 · 未变更跳过 {exportResult.unchanged_files} 个
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5 text-[11.5px]">
                      <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-slate-900/60 border border-emerald-200/80 dark:border-emerald-800/50">
                        Codex: <b>{exportResult.counts_by_source.codex ?? 0}</b>
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-slate-900/60 border border-emerald-200/80 dark:border-emerald-800/50">
                        Antigravity: <b>{exportResult.counts_by_source.antigravity ?? 0}</b>
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-slate-900/60 border border-emerald-200/80 dark:border-emerald-800/50">
                        Claude Code: <b>{exportResult.counts_by_source.claude ?? 0}</b>
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-slate-900/60 border border-emerald-200/80 dark:border-emerald-800/50">
                        T3 Code: <b>{exportResult.counts_by_source.t3code ?? 0}</b>
                      </span>
                    </div>

                    {exportResult.workspace_counts &&
                      Object.keys(exportResult.workspace_counts).length > 0 && (
                        <div className="space-y-1">
                          <div className="text-[11px] font-medium text-emerald-800/90 dark:text-emerald-200/90">
                            点击工作文件夹直接浏览并复制单条 Markdown 接力：
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(exportResult.workspace_counts).map(([ws, count]) => (
                              <button
                                key={ws}
                                type="button"
                                onClick={() => jumpToWorkspaceBrowser(ws)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/90 dark:bg-slate-900/70 border border-emerald-300/80 dark:border-emerald-700/70 text-[11px] text-slate-700 dark:text-slate-200 hover:border-blue-500 hover:text-blue-600 dark:hover:text-sky-300 transition-colors"
                              >
                                <Folder size={11} />
                                <span>{ws}</span>
                                <span className="text-[10px] font-mono text-slate-400">({count})</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                  </>
                )}

                {pushResult && (
                  <div className="pt-2 border-t border-emerald-200/70 dark:border-emerald-800/50 flex flex-wrap items-center justify-between gap-2 text-emerald-800 dark:text-emerald-200">
                    <div className="flex items-center gap-1.5 font-medium">
                      <GitBranch size={13} />
                      <span>
                        {pushResult.summary}
                        {pushResult.commit_hash ? ` · #${pushResult.commit_hash}` : ''}
                      </span>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {exportResult && (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<FolderOpen size={13} />}
                      onClick={() => void api.openFolder(exportResult.archive_root)}
                    >
                      打开归档目录
                    </Button>
                  )}
                  <Button
                    variant="accent"
                    size="sm"
                    icon={<FileText size={13} />}
                    onClick={() => jumpToWorkspaceBrowser()}
                  >
                    按工作文件夹浏览 MD
                  </Button>
                  {webRepoUrl && (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<ExternalLink size={13} />}
                      onClick={() => void api.openExternalUrl(webRepoUrl)}
                    >
                      去 GitHub 查看
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Bot size={13} />}
                    onClick={() => setTab('agent-setup')}
                  >
                    生成新电脑 Agent 提示词
                  </Button>
                </div>
              </div>
            )}
          </div>
        ) : tab === 'browse' ? (
          <div className="space-y-3">
            {/* Archive Folder Picker & Refresh */}
            <div className="flex gap-2">
              <input
                type="text"
                value={browseDir}
                onChange={(e) => setBrowseDir(e.target.value)}
                placeholder="输入或选择本地归档/克隆仓库目录"
                className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
              />
              <Button variant="secondary" icon={<FolderOpen size={13} />} onClick={handlePickBrowseDir}>
                选择目录
              </Button>
              <Button
                variant="secondary"
                icon={<RefreshCw size={13} className={isLoadingBrowse ? 'animate-spin' : ''} />}
                onClick={() => void loadWorkspaces(browseDir)}
              >
                刷新
              </Button>
            </div>

            {/* Machine + Harness Filter + Search */}
            <div className="flex flex-wrap items-center gap-2">
              {browseData && browseData.machines.length > 1 && (
                <div className="inline-flex items-center gap-1 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setSelectedMachine('all')}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                      selectedMachine === 'all'
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    全部机器 ({browseData.machines.length})
                  </button>
                  {browseData.machines.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setSelectedMachine(m)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                        selectedMachine === m
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              )}
              <div className="inline-flex items-center gap-1 flex-wrap">
                {(
                  [
                    { key: 'all', label: '全部 Harness' },
                    { key: 'codex', label: 'Codex' },
                    { key: 'antigravity', label: 'Antigravity' },
                    { key: 'claude', label: 'Claude' },
                    { key: 't3code', label: 'T3 Code' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setSelectedHarness(item.key)}
                    className={`px-2 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
                      selectedHarness === item.key
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-400'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div className="relative flex-1 min-w-[180px]">
                <Search
                  size={13}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                />
                <input
                  type="text"
                  value={workspaceSearch}
                  onChange={(e) => setWorkspaceSearch(e.target.value)}
                  placeholder="按工作文件夹名、对话标题或 Harness 筛选…"
                  className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
              </div>
            </div>

            {browseError ? (
              <div className="rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 p-3 text-xs text-amber-800 dark:text-amber-200">
                {browseError}
              </div>
            ) : isLoadingBrowse ? (
              <div className="py-10 flex items-center justify-center gap-2 text-xs text-slate-500">
                <Loader2 size={15} className="animate-spin" />
                <span>正在读取工作文件夹与 Markdown 对话列表…</span>
              </div>
            ) : filteredWorkspaces.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400 rounded-xl border border-dashed border-slate-200 dark:border-slate-700">
                暂未扫描到工作文件夹对话。请先在「一键导出并推送 GitHub」保存本机对话，或先在「换机还原」中克隆远程仓库。
              </div>
            ) : (
              <div className="max-h-[420px] overflow-y-auto space-y-2 pr-1">
                {filteredWorkspaces.map((ws) => {
                  const key = `${ws.machine_name}::${ws.workspace_name}`;
                  const expanded = expandedWorkspaces.has(key) || workspaceSearch.trim().length > 0;
                  return (
                    <div
                      key={key}
                      className="rounded-xl border border-slate-200/85 dark:border-slate-700/80 bg-white dark:bg-slate-900/70 overflow-hidden"
                    >
                      <div className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-50/90 dark:bg-slate-800/60">
                        <button
                          type="button"
                          onClick={() => toggleWorkspace(key)}
                          className="flex items-center gap-2 min-w-0 flex-1 text-left"
                        >
                          {expanded ? (
                            <ChevronDown size={14} className="text-slate-400 shrink-0" />
                          ) : (
                            <ChevronRight size={14} className="text-slate-400 shrink-0" />
                          )}
                          <Folder size={14} className="text-blue-500 shrink-0" />
                          <span className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                            {ws.workspace_name}
                          </span>
                          <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-700 text-slate-600 dark:text-slate-300 font-mono">
                            {ws.conversation_count} 个 MD
                          </span>
                          {browseData && browseData.machines.length > 1 && (
                            <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
                              {ws.machine_name}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void api.openFolder(ws.workspace_dir)}
                          title={ws.project_path || ws.workspace_dir}
                          className="text-[11px] text-slate-500 hover:text-blue-600 dark:text-slate-400 dark:hover:text-sky-300 flex items-center gap-1 shrink-0"
                        >
                          <FolderOpen size={12} />
                          打开文件夹
                        </button>
                      </div>

                      {expanded && (
                        <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                          {(['codex', 'antigravity', 'claude', 't3code'] as const).map((harnessKey) => {
                            const groupConvs = ws.conversations.filter(
                              (c) => c.harness === harnessKey
                            );
                            if (groupConvs.length === 0) return null;
                            const badge = HARNESS_BADGE[harnessKey] || HARNESS_BADGE.codex;
                            return (
                              <div key={harnessKey} className="bg-white dark:bg-slate-900/50">
                                <div className="px-3 py-1.5 bg-slate-50/60 dark:bg-slate-800/35 border-b border-slate-100 dark:border-slate-800/70 flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${badge.cls}`}
                                    >
                                      {badge.label}
                                    </span>
                                    <span className="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono">
                                      {harnessKey}/ · {groupConvs.length} 个对话
                                    </span>
                                  </div>
                                </div>
                                <div className="divide-y divide-slate-100/80 dark:divide-slate-800/60">
                                  {groupConvs.map((conv) => {
                                    const isCopied = copiedConvId === conv.id;
                                    const updatedShort = conv.updated_at
                                      ? conv.updated_at.slice(0, 16).replace('T', ' ')
                                      : '';
                                    return (
                                      <div
                                        key={`${conv.id}:${conv.markdown_path}`}
                                        className="px-3 py-2 pl-5 flex items-center justify-between gap-2 hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                                      >
                                        <div className="min-w-0 flex-1 space-y-0.5">
                                          <div className="text-xs font-medium text-slate-800 dark:text-slate-100 truncate">
                                            {conv.title}
                                          </div>
                                          <div className="text-[10.5px] text-slate-400 dark:text-slate-500 flex items-center gap-2 font-mono">
                                            {conv.message_count > 0 && (
                                              <span>{conv.message_count} 条消息</span>
                                            )}
                                            {updatedShort && <span>· {updatedShort}</span>}
                                            {conv.size_bytes > 0 && (
                                              <span>· {formatFileSize(conv.size_bytes)}</span>
                                            )}
                                          </div>
                                        </div>

                                        <div className="flex items-center gap-1.5 shrink-0">
                                          <Button
                                            size="sm"
                                            variant={isCopied ? 'primary' : 'accent'}
                                            icon={isCopied ? <Check size={12} /> : <Copy size={12} />}
                                            disabled={!conv.abs_markdown_path}
                                            onClick={() => void handleCopyMarkdownHandoff(conv)}
                                          >
                                            {isCopied ? '已复制 MD' : '复制 MD 接力'}
                                          </Button>
                                          {conv.abs_markdown_path && (
                                            <>
                                              <Button
                                                size="sm"
                                                variant="secondary"
                                                icon={<FileText size={12} />}
                                                onClick={() => void handleOpenMarkdownInWorkbench(conv)}
                                                title="在棱镜工坊工作台打开阅读"
                                              >
                                                预览
                                              </Button>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                icon={<FolderOpen size={12} />}
                                                onClick={() => void api.openFolder(conv.abs_markdown_path!)}
                                                title="在资源管理器定位该 .md 文件"
                                              />
                                            </>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : tab === 'restore' ? (
          <div className="space-y-4">
            {/* Step A: Clone / Pull from GitHub */}
            <div className="rounded-xl border border-slate-200/85 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-900/40 p-3.5 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-100">
                <CloudDownload size={14} className="text-blue-600 dark:text-sky-400" />
                <span>步骤 1（可选）：从 GitHub 一键克隆 / 拉取多机对话仓库</span>
              </div>
              <div className="space-y-2">
                <input
                  type="text"
                  value={remoteUrl}
                  onChange={(e) => setRemoteUrl(e.target.value)}
                  placeholder="GitHub 仓库地址：https://github.com/你的用户名/ai-conversations-backup.git"
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={restoreDir}
                    onChange={(e) => setRestoreDir(e.target.value)}
                    placeholder="选择包含 workspaces/、database/、conversations/ 或 machines/ 的归档目录"
                    className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                  />
                  <Button
                    variant="secondary"
                    icon={<FolderOpen size={13} />}
                    onClick={handlePickRestoreDir}
                  >
                    选择文件夹
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  拉取后可选择只复制单个工作文件夹的 MD 接力，或把整个数据库无损还原到本机。
                </span>
                <Button
                  variant="accent"
                  size="sm"
                  icon={
                    isCloning ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <CloudDownload size={13} />
                    )
                  }
                  disabled={busy}
                  onClick={handleCloneOrPull}
                >
                  {isCloning ? '正在拉取仓库…' : '一键克隆 / 拉取仓库'}
                </Button>
              </div>
              {syncRepoResult && (
                <div className="rounded-lg border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/80 dark:bg-emerald-950/30 p-2.5 text-xs text-emerald-800 dark:text-emerald-200 flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 size={14} />
                    {syncRepoResult.summary}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Folder size={12} />}
                    onClick={() => jumpToWorkspaceBrowser()}
                  >
                    查看工作文件夹 MD
                  </Button>
                </div>
              )}
            </div>

            {/* Step B: Full DB Restore */}
            <div className="rounded-xl border border-slate-200/85 dark:border-slate-700/80 bg-white dark:bg-slate-900/50 p-3.5 space-y-3">
              <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                步骤 2：整库无损恢复到本机 PrismStudio 数据库
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                将归档目录中的全部 Codex / Antigravity / Claude Code / T3 Code 对话无损导入本机数据库（自动去重，支持新旧两种目录格式）。
              </p>
              <div className="flex justify-end gap-2">
                <Button
                  variant="secondary"
                  icon={<Folder size={13} />}
                  onClick={() => jumpToWorkspaceBrowser()}
                >
                  只复制单个工作文件夹 MD
                </Button>
                <Button
                  variant="primary"
                  icon={
                    isRestoring ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <RefreshCw size={14} />
                    )
                  }
                  disabled={busy}
                  onClick={handleRestore}
                >
                  {isRestoring ? '正在恢复导入…' : '从归档目录恢复导入'}
                </Button>
              </div>
            </div>

            {restoreResult && (
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-3.5 text-xs space-y-1">
                <div className="flex items-center gap-2 font-semibold text-emerald-800 dark:text-emerald-200">
                  <CheckCircle2 size={15} />
                  <span>
                    扫描 {restoreResult.scanned_files} 个 JSON 文件，新增 {restoreResult.new_conversation_count} 个会话、写入 {restoreResult.message_count} 条消息
                  </span>
                </div>
                {restoreResult.skipped_count > 0 && (
                  <div className="text-emerald-700/80 dark:text-emerald-300/80">
                    跳过已存在且无变更的条目：{restoreResult.skipped_count}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : null}

        {tab === 'agent-setup' && (
          <div className="space-y-3.5">
            {/* Explanation Banner */}
            <div className="rounded-xl border border-blue-200/80 dark:border-blue-800/60 bg-blue-50/75 dark:bg-blue-950/30 p-3 text-xs text-blue-900 dark:text-blue-100 flex items-start gap-2.5">
              <Bot size={16} className="shrink-0 mt-0.5 text-blue-600 dark:text-sky-400" />
              <div className="space-y-1 leading-relaxed">
                <div className="font-semibold">
                  一段提示词，让另一台电脑的 AI Agent 自动配好 PrismStudio 归档
                </div>
                <div className="text-blue-800/90 dark:text-blue-200/90">
                  提示词已内置你的<b>私有仓库地址、分支与已有机器防重名列表</b>。粘贴给新电脑的 Antigravity / Codex / Claude Code 后，Agent 会自动克隆仓库、写入{' '}
                  <code className="px-1 rounded bg-blue-100/80 dark:bg-blue-900/60 font-mono">
                    archive-config.json
                  </code>
                  （打开软件即自动填好全部栏位）并调用原生命令完成首次备份。
                </div>
              </div>
            </div>

            {/* Private Repo Input if missing */}
            {(!effectiveRemoteUrl || isPublicRepoWarning) && (
              <div className="space-y-1.5 rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/75 dark:bg-amber-950/30 p-3 text-xs">
                <label className="font-semibold text-amber-900 dark:text-amber-100 block">
                  请先填写你的 GitHub 私有对话归档仓库地址
                </label>
                <input
                  type="text"
                  value={remoteUrl}
                  onChange={(e) => {
                    setRemoteUrl(e.target.value);
                    localStorage.setItem(ARCHIVE_REMOTE_STORAGE_KEY, e.target.value.trim());
                  }}
                  onBlur={() => {
                    if (remoteUrl.trim()) {
                      void persistArchiveConfig({ remoteUrl });
                    }
                  }}
                  placeholder="https://github.com/你的用户名/私有归档仓库.git"
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
                {isPublicRepoWarning && (
                  <p className="text-rose-700 dark:text-rose-300 font-medium">
                    当前地址指向 PrismStudio 软件公开仓库，请改为你的 Private 私有备份仓库！
                  </p>
                )}
              </div>
            )}

            {/* Quick Customization Controls */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                  目标新电脑标识名称（可选）
                </label>
                <input
                  type="text"
                  value={agentTargetMachine}
                  onChange={(e) => setAgentTargetMachine(e.target.value)}
                  placeholder="留空由 Agent 自动避重命名，例如：4060TI / Lab-PC"
                  className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                  新电脑建议保存路径（可选）
                </label>
                <input
                  type="text"
                  value={agentSuggestedDir}
                  onChange={(e) => setAgentSuggestedDir(e.target.value)}
                  placeholder={defaultSuggestedDirForNewPc}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                />
              </div>
            </div>

            {/* Agent Mode Selector */}
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                期望 Agent 在新电脑执行的操作
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {(
                  [
                    {
                      id: 'configure_and_push' as const,
                      title: '配置并立即首次上传',
                      desc: '推荐：克隆 + 写配置 + 原生推送',
                    },
                    {
                      id: 'configure_only' as const,
                      title: '仅配好环境与配置',
                      desc: '随后在软件里手动点一键推送',
                    },
                    {
                      id: 'clone_and_restore' as const,
                      title: '克隆并换机还原 / 接力',
                      desc: '拉取其他机器的历史对话来续写',
                    },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setAgentSetupMode(item.id)}
                    className={`text-left px-3 py-2 rounded-xl border transition-colors ${
                      agentSetupMode === item.id
                        ? 'border-blue-500 bg-blue-50/80 dark:bg-blue-500/15 text-blue-700 dark:text-sky-300'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/60 text-slate-700 dark:text-slate-200 hover:border-blue-300'
                    }`}
                  >
                    <div className="text-xs font-semibold">{item.title}</div>
                    <div className="text-[11px] opacity-75 mt-0.5">{item.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* Context Summary Chips */}
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
              <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono">
                分支: {effectiveBranch}
              </span>
              {allKnownMachines.length > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-500/15 border border-indigo-200 dark:border-indigo-500/30 text-indigo-700 dark:text-indigo-300">
                  已防重名机器：{allKnownMachines.join(' · ')}
                </span>
              )}
            </div>

            {/* Prompt Preview & One-Click Copy */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  生成的 Agent 配置提示词（可直接粘贴发给任意 AI Agent）
                </span>
                <Button
                  variant="primary"
                  size="sm"
                  icon={copiedAgentPrompt ? <Check size={13} /> : <Copy size={13} />}
                  onClick={() => void handleCopyAgentPrompt()}
                >
                  {copiedAgentPrompt ? '已复制提示词' : '一键复制 Agent 配置提示词'}
                </Button>
              </div>
              <textarea
                readOnly
                rows={10}
                value={generatedAgentPrompt}
                aria-label="新电脑 Agent 配置提示词"
                className="w-full px-3 py-2.5 text-[11.5px] leading-relaxed font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/90 dark:bg-slate-950/70 text-slate-700 dark:text-slate-200 outline-none focus:border-blue-500 resize-y"
              />
            </div>

            {/* Local Config File Status + Paste Quick-Import (for the NEW machine) */}
            <div className="rounded-xl border border-slate-200/85 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-900/40 p-3 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                    <FileCode2 size={13} className="text-blue-600 dark:text-sky-400 shrink-0" />
                    <span>本机归档配置文件（Agent 可直接读写）</span>
                    <span
                      className={`text-[10.5px] px-1.5 py-0.5 rounded-full font-normal ${
                        configExistsOnDisk
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                          : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                      }`}
                    >
                      {configExistsOnDisk ? '已同步磁盘' : '待生成'}
                    </span>
                  </div>
                  {configPath && (
                    <div
                      className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate"
                      title={configPath}
                    >
                      {configPath}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={
                      <RefreshCw
                        size={12}
                        className={isReloadingConfig ? 'animate-spin' : ''}
                      />
                    }
                    onClick={() => void loadConfigFromDisk({ forceNotify: true })}
                  >
                    重新读取配置
                  </Button>
                  {configPath && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<FolderOpen size={12} />}
                      onClick={() => void api.openFolder(configPath)}
                      title="在资源管理器中定位 archive-config.json"
                    >
                      打开目录
                    </Button>
                  )}
                </div>
              </div>

              <div className="pt-2 border-t border-slate-200/70 dark:border-slate-700/60">
                <button
                  type="button"
                  onClick={() => setShowImportSnippet((v) => !v)}
                  className="text-[11.5px] font-medium text-blue-600 dark:text-sky-400 hover:underline flex items-center gap-1"
                >
                  {showImportSnippet ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  不用 Agent？点此粘贴 JSON / 提示词直接填入本机配置
                </button>
                {showImportSnippet && (
                  <div className="mt-2 space-y-2">
                    <textarea
                      rows={4}
                      value={importSnippetText}
                      onChange={(e) => setImportSnippetText(e.target.value)}
                      placeholder="粘贴另一台电脑复制的提示词、archive-config.json 或 GitHub 私有仓库地址…"
                      className="w-full px-2.5 py-2 text-[11.5px] font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 outline-none focus:border-blue-500"
                    />
                    <div className="flex justify-end">
                      <Button
                        variant="accent"
                        size="sm"
                        icon={<Check size={12} />}
                        onClick={() => void handleApplyImportSnippet()}
                      >
                        识别并自动填入
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between pt-3 border-t border-slate-200/80 dark:border-slate-700/70">
          <span className="text-[11.5px] text-slate-500 dark:text-slate-400">
            只导出对话文本与元数据，绝不导出任何 API Key 或登录凭据
          </span>
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
    </Modal>
  );
};
