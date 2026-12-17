export interface CodexProject {
  project_id: string;
  name: string;
  root_paths: string[];
}

/** Where the Codex sidebar lists a thread; `hidden` threads are only kept in its databases. */
export type CodexScope = 'project' | 'chat' | 'hidden';

export interface CodexPlacement {
  scope: CodexScope;
  /** The local project for `project`. */
  project_id?: string | null;
}

export interface CodexVisibility {
  /** False when Codex keeps no project state; the Codex tab then groups by folder. */
  available: boolean;
  /** The sidebar's projects, in sidebar order. */
  projects: CodexProject[];
  /** Placement by vault conversation ID; conversations left out are hidden in Codex. */
  conversations: Record<string, CodexPlacement>;
}

export interface CodexThreadCandidate {
  thread_id: string;
  title: string;
  rollout_path: string;
  project_path?: string;
  exists_locally: boolean;
  has_updates?: boolean;
  model?: string;
  observed_providers: string[];
  updated_at: string;
  archived: boolean;
  source_indexes: string[];
  /** The rollout file is gone; messages are read from Codex's history database. */
  history_only?: boolean;
  /** Absent when Codex keeps no project state. */
  codex_scope?: CodexScope | null;
  codex_project_id?: string | null;
}

export interface CodexRecoveryReport {
  candidates: CodexThreadCandidate[];
  index_count: number;
  missing_rollouts: number;
  excluded_count: number;
  warnings: string[];
  /** The Codex sidebar's projects in sidebar order; absent when Codex keeps no project state. */
  sidebar_projects?: CodexProject[] | null;
  /** Which global-state file provided sidebar project assignments. */
  sidebar_state_source?: string | null;
}

export interface CodexRecoveryResult {
  conversation_count: number;
  new_conversation_count: number;
  message_count: number;
  title_update_count: number;
  skipped_count: number;
  warnings: string[];
}

export interface ClientAutoSyncResult {
  scanned_count: number;
  synced_conversation_count: number;
  new_conversation_count: number;
  message_count: number;
  title_update_count: number;
  archive_state_change_count?: number;
  warnings: string[];
  synced_at: string;
}

export interface CodexAutoSyncResult extends ClientAutoSyncResult {
  visible_count: number;
}

export interface AllHarnessSyncReport {
  codex: CodexAutoSyncResult;
  antigravity: ClientAutoSyncResult;
  claude: ClientAutoSyncResult;
  t3code: ClientAutoSyncResult;
  total_scanned: number;
  total_new_conversations: number;
  total_synced_conversations: number;
  total_messages: number;
  total_title_updates: number;
  total_archive_state_changes?: number;
  synced_at: string;
}

export interface MachineArchiveOptions {
  target_dir: string;
  format: 'both' | 'markdown' | 'json';
  include_archived: boolean;
  machine_name?: string | null;
  group_by_machine_dir: boolean;
  pull_before_export?: boolean;
  clean_existing?: boolean;
}

export interface MachineArchiveConfig {
  targetDir: string;
  remoteUrl: string;
  branch: string;
  machineName: string;
  groupByMachineDir: boolean;
  format: 'both' | 'markdown' | 'json';
  syncBeforeExport: boolean;
  includeArchived: boolean;
  updatedAt?: string | null;
}

export interface MachineArchiveConfigState {
  config: MachineArchiveConfig;
  configPath: string;
  exists: boolean;
  detectedMachineName: string;
  exePath?: string | null;
  knownMachines: string[];
}

export interface MachineArchiveResult {
  archive_root: string;
  repo_root?: string;
  machine_name: string;
  exported_at: string;
  total_conversations: number;
  total_messages: number;
  counts_by_source: Record<string, number>;
  workspace_counts?: Record<string, number>;
  written_files: number;
  unchanged_files: number;
  is_git_repo: boolean;
  warnings: string[];
}

export interface ArchiveWorkspaceConversation {
  id: string;
  title: string;
  harness: string;
  project_folder: string;
  project_path?: string | null;
  message_count: number;
  updated_at: string;
  markdown_path?: string | null;
  abs_markdown_path?: string | null;
  json_path?: string | null;
  size_bytes: number;
}

export interface ArchiveWorkspaceGroup {
  machine_name: string;
  workspace_name: string;
  project_path?: string | null;
  workspace_dir: string;
  conversation_count: number;
  total_messages: number;
  conversations: ArchiveWorkspaceConversation[];
}

export interface ArchiveBrowseResult {
  archive_root: string;
  machines: string[];
  workspaces: ArchiveWorkspaceGroup[];
  total_conversations: number;
}

export interface GitRepoStatus {
  git_available: boolean;
  git_version?: string | null;
  target_dir: string;
  is_git_repo: boolean;
  branch?: string | null;
  remote_url?: string | null;
  git_user_name?: string | null;
  git_user_email?: string | null;
  pending_changes: number;
}

export interface GitArchivePushOptions {
  target_dir: string;
  remote_url?: string | null;
  branch?: string | null;
  commit_message?: string | null;
  git_user_name?: string | null;
  git_user_email?: string | null;
  reset_history?: boolean;
}

export interface GitArchivePushResult {
  repo_root: string;
  remote_url: string;
  branch: string;
  initialized: boolean;
  committed: boolean;
  commit_hash?: string | null;
  pushed: boolean;
  changed_files: number;
  summary: string;
}

export interface GitArchiveSyncResult {
  target_dir: string;
  remote_url: string;
  branch: string;
  action: 'cloned' | 'pulled' | string;
  summary: string;
}

export interface MachineArchiveImportResult {
  archive_root: string;
  scanned_files: number;
  conversation_count: number;
  new_conversation_count: number;
  message_count: number;
  skipped_count: number;
  warnings: string[];
}

export interface CodexSnapshotInfo {
  id: string;
  created_at: string;
  reason: 'auto' | 'manual' | 'pre_restore' | string;
  path: string;
  files: string[];
  total_bytes: number;
  project_count: number;
  thread_count: number;
  healthy: boolean;
  notes?: string[];
}

export interface CodexSnapshotRestoreResult {
  snapshot_id: string;
  restored_files: string[];
  pre_restore_backup_path?: string | null;
  warnings: string[];
}

export interface CodexPublishPreview {
  active_provider: string;
  eligible_thread_count: number;
  selected_thread_count: number;
  hidden_thread_count: number;
  project_count: number;
  existing_catalog_count: number;
}

export interface CodexPublishResult {
  active_provider: string;
  state_thread_count: number;
  catalog_thread_count: number;
  hidden_thread_count: number;
  purged_thread_count: number;
  removed_catalog_count: number;
  backup_directory: string;
  quarantined_rollout_count: number;
  quarantine_warnings: string[];
}
