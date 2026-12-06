import React from 'react';
import {
  Archive,
  Database,
  DatabaseZap,
  Ellipsis,
  ExternalLink,
  FolderArchive,
  FolderOpen,
  FolderSync,
  ListFilter,
  Loader2,
  RefreshCw,
  Send,
  ShieldCheck,
  UploadCloud,
} from 'lucide-react';
import { Button } from './common/Button';
import { DropdownMenu } from './common/DropdownMenu';
import { PageHeader } from './common/PageHeader';
import { Segmented } from './common/Segmented';
import { useI18n } from '../i18n';

export type SourceCategory = 'codex' | 'antigravity' | 'claude' | 't3code';

const SOURCE_NAME: Record<SourceCategory, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude',
  t3code: 'T3 Code',
};
export const SOURCE_COLOR: Record<SourceCategory, string> = {
  codex: '#2563eb',
  antigravity: '#8b5cf6',
  claude: '#d97706',
  t3code: '#0d9488',
};

interface SessionsHeaderProps {
  activeSource: SourceCategory;
  onSourceChange: (source: SourceCategory) => void;
  codexCount: number;
  /** Conversations Codex lists; absent when Codex keeps no project state. */
  codexVisibleCount?: number;
  antigravityCount: number;
  claudeCount: number;
  t3codeCount: number;
  selectionCount: number;
  onScan: () => void;
  onScanCurrentClient?: () => void;
  isScanning: boolean;
  onPublish?: () => void;
  onOpenClient: () => void;
  isOpeningClient: boolean;
  onClearDatabase: () => void;
  isClearingDatabase: boolean;
  onOpenImport: () => void;
  onOpenMachineArchive?: () => void;
  onBackup: () => void;
  autoSyncClients: Record<SourceCategory, boolean>;
  onToggleAutoSync: (source: SourceCategory) => void;
  onOpenCodexSnapshots: () => void;
  archivedCount?: number;
  archivedFolderPath?: string | null;
  onOpenArchivedFolder?: () => void;
  onBrowseArchivedFolderInPrism?: () => void;
  onSyncArchivedFolder?: () => void;
}

/** Top bar of the sessions page: source tabs, then scan, publish and database actions. */
export const SessionsHeader: React.FC<SessionsHeaderProps> = ({
  activeSource,
  onSourceChange,
  codexCount,
  codexVisibleCount,
  antigravityCount,
  claudeCount,
  t3codeCount,
  selectionCount,
  onScan,
  onScanCurrentClient,
  isScanning,
  onPublish,
  onOpenClient,
  isOpeningClient,
  onClearDatabase,
  isClearingDatabase,
  onOpenImport,
  onOpenMachineArchive,
  onBackup,
  autoSyncClients,
  onToggleAutoSync,
  onOpenCodexSnapshots,
  archivedCount = 0,
  archivedFolderPath,
  onOpenArchivedFolder,
  onBrowseArchivedFolderInPrism,
  onSyncArchivedFolder,
}) => {
  const { t, interpolate } = useI18n();
  const name = SOURCE_NAME[activeSource];

  const scanTooltip = t.sessions.scanAllTooltip;
  const publish =
    activeSource === 't3code'
      ? null
      : {
          codex: { label: t.sidebar.publishToCodex, tooltip: t.sidebar.publishToCodexTooltip, icon: <Send size={13} /> },
          antigravity: { label: t.sidebar.updateToAntigravity, tooltip: t.sidebar.updateToAntigravityTooltip, icon: <UploadCloud size={13} /> },
          claude: { label: t.sidebar.updateToClaudeClient, tooltip: t.sidebar.updateToClaudeClientTooltip, icon: <UploadCloud size={13} /> },
        }[activeSource];

  return (
    <PageHeader
      title={t.sessions.title}
      tabs={
        <Segmented
          value={activeSource}
          onChange={onSourceChange}
          items={[
            {
              key: 'codex',
              label: 'Codex',
              dot: SOURCE_COLOR.codex,
              count: codexVisibleCount === undefined ? codexCount : `${codexVisibleCount}/${codexCount}`,
              title:
                codexVisibleCount === undefined
                  ? 'Codex'
                  : interpolate(t.header.codexCountTooltip, { visible: codexVisibleCount, total: codexCount }),
            },
            { key: 'antigravity', label: 'Antigravity', dot: SOURCE_COLOR.antigravity, count: antigravityCount, title: 'Antigravity' },
            { key: 'claude', label: 'Claude', dot: SOURCE_COLOR.claude, count: claudeCount, title: 'Claude' },
            { key: 't3code', label: 'T3 Code', dot: SOURCE_COLOR.t3code, count: t3codeCount, title: 'T3 Code' },
          ]}
        />
      }
    >
      <Button
        icon={isScanning ? <Loader2 size={13} className="animate-spin" /> : <FolderSync size={13} />}
        onClick={onScan}
        disabled={isScanning}
        title={scanTooltip}
      >
        {isScanning ? t.sidebar.scanning : t.sessions.scan}
      </Button>
      {publish && onPublish && (
        <Button
          variant={selectionCount > 0 ? 'primary' : 'accent'}
          icon={publish.icon}
          onClick={onPublish}
          title={publish.tooltip}
        >
          {publish.label}
          {selectionCount > 0 && ` (${selectionCount})`}
        </Button>
      )}
      <Button
        icon={isOpeningClient ? <Loader2 size={13} className="animate-spin" /> : <ExternalLink size={13} />}
        onClick={onOpenClient}
        disabled={isOpeningClient}
        title={interpolate(t.header.openClientTooltip, { name })}
      >
        {interpolate(t.header.openClient, { name })}
      </Button>
      {onOpenMachineArchive && (
        <Button
          icon={<Archive size={13} />}
          onClick={onOpenMachineArchive}
          title={t.sessions.machineArchiveTooltip}
        >
          {t.sessions.machineArchive}
        </Button>
      )}
      {onOpenArchivedFolder && (
        <Button
          icon={<FolderArchive size={13} />}
          onClick={onOpenArchivedFolder}
          title={
            archivedFolderPath
              ? `${t.sessions.archivedFolderTooltip}\n${archivedFolderPath}`
              : t.sessions.archivedFolderTooltip
          }
        >
          {t.sessions.archivedFolder}
          {archivedCount > 0 ? ` (${archivedCount})` : ''}
        </Button>
      )}
      <div className="h-4 w-px bg-slate-200 dark:bg-slate-700/80 mx-0.5" />
      <Button
        variant="danger"
        icon={<DatabaseZap size={13} />}
        onClick={onClearDatabase}
        disabled={isClearingDatabase}
        title={t.header.clearDatabaseTooltip}
      >
        {t.header.clearDatabase}
      </Button>
      <DropdownMenu
        variant="ghost"
        title={t.sessions.more}
        icon={<Ellipsis size={16} />}
        items={[
          ...(onScanCurrentClient
            ? [
                {
                  key: 'scan-single',
                  label: interpolate(t.sessions.scanSingleClient, { name }),
                  icon: <ListFilter size={13} />,
                  disabled: isScanning,
                  onSelect: onScanCurrentClient,
                },
              ]
            : []),
          ...(onOpenMachineArchive
            ? [
                {
                  key: 'machine-archive',
                  label: t.sessions.machineArchiveMenu,
                  icon: <Archive size={13} />,
                  onSelect: onOpenMachineArchive,
                },
              ]
            : []),
          { key: 'auto-sync-codex', label: t.sessions.autoSyncCodex, icon: <RefreshCw size={13} />, checked: autoSyncClients.codex, dividerBefore: Boolean(onScanCurrentClient || onOpenMachineArchive), onSelect: () => onToggleAutoSync('codex') },
          { key: 'auto-sync-antigravity', label: t.sessions.autoSyncAntigravity, icon: <RefreshCw size={13} />, checked: autoSyncClients.antigravity, onSelect: () => onToggleAutoSync('antigravity') },
          { key: 'auto-sync-claude', label: t.sessions.autoSyncClaude, icon: <RefreshCw size={13} />, checked: autoSyncClients.claude, onSelect: () => onToggleAutoSync('claude') },
          { key: 'auto-sync-t3code', label: t.sessions.autoSyncT3Code, icon: <RefreshCw size={13} />, checked: autoSyncClients.t3code, onSelect: () => onToggleAutoSync('t3code') },
          { key: 'codex-snapshots', label: t.sessions.codexSnapshots, icon: <ShieldCheck size={13} />, dividerBefore: true, onSelect: onOpenCodexSnapshots },
          { key: 'import', label: t.sessions.importConversations, icon: <UploadCloud size={13} />, onSelect: onOpenImport },
          { key: 'backup', label: t.sessions.backupDatabase, icon: <Database size={13} />, onSelect: onBackup },
          ...(onOpenArchivedFolder
            ? [
                {
                  key: 'open-archived-folder',
                  label: t.sessions.openArchivedFolder,
                  icon: <FolderArchive size={13} />,
                  dividerBefore: true,
                  onSelect: onOpenArchivedFolder,
                },
              ]
            : []),
          ...(onBrowseArchivedFolderInPrism
            ? [
                {
                  key: 'browse-archived-prism',
                  label: t.sessions.browseArchivedInPrism,
                  icon: <FolderOpen size={13} />,
                  onSelect: onBrowseArchivedFolderInPrism,
                },
              ]
            : []),
          ...(onSyncArchivedFolder
            ? [
                {
                  key: 'sync-archived-folder',
                  label: t.sessions.syncArchivedFolder,
                  icon: <RefreshCw size={13} />,
                  onSelect: onSyncArchivedFolder,
                },
              ]
            : []),
        ]}
      />
    </PageHeader>
  );
};
