export type ThemeMode = 'light' | 'sepia' | 'dark';
export type ContentWidth = 'narrow' | 'comfortable' | 'wide';
export type DocKind =
  | 'folder'
  | 'markdown'
  | 'notebook'
  | 'pdf'
  | 'html'
  | 'code'
  | 'image'
  | 'video'
  | 'model3d'
  | 'office'
  | 'file';

export interface SavedWorkspaceSession {
  id: string;
  name?: string | null;
  rootPaths: string[];
  leftTabPaths?: string[];
  leftActivePath?: string | null;
  rightTabPaths?: string[];
  rightActivePath?: string | null;
  splitMode?: boolean;
}

export interface UserPreferences {
  theme: ThemeMode;
  fontSize: number;
  contentWidth: ContentWidth;
  lastWorkspace: string | null;
  recentWorkspaces: string[];
  recentFiles: string[];
  bookmarks: string[];
  preferredPython?: string | null;
  savedWorkspaces?: SavedWorkspaceSession[];
  activeWorkspaceId?: string | null;
  keybindings?: Record<string, string>;
  restoreTabsOnStartup?: boolean;
  closeToTray?: boolean;
  globalHotkeyEnabled?: boolean;
  globalHotkey?: string;
  archivedConversationsDir?: string | null;
  markdownZoom?: number;
  markdownWidthPx?: number | null;
  markdownMarginPx?: number;
}

export interface RuntimeProfile {
  id: string;
  language: string; // "python" | "javascript" | "powershell" | "batch" | "rust"
  label: string;
  executable: string;
}

export interface BootstrapPayload {
  assetBaseUrl: string;
  isPortable: boolean;
  preferences: UserPreferences;
  cliFiles: string[];
  runtimes: RuntimeProfile[];
}

export interface FileTreeNode {
  name: string;
  path: string;
  slashPath: string;
  kind: DocKind;
  language?: string | null;
  sizeBytes: number;
  children: FileTreeNode[];
  truncated?: boolean;
}

export interface MarkdownDocument {
  name: string;
  path: string;
  slashPath: string;
  parentSlashPath: string;
  language: string;
  content: string;
  sizeBytes: number;
  modifiedMs: number;
}

export interface FileTextPreviewPayload {
  name: string;
  path: string;
  content: string;
  sizeBytes: number;
  previewBytes: number;
  truncated: boolean;
  isBinary: boolean;
}

export interface FileDescriptor {
  name: string;
  path: string;
  slashPath: string;
  kind: DocKind;
  language?: string | null;
  sizeBytes: number;
  modifiedMs: number;
}

export interface SaveResult {
  path: string;
  slashPath: string;
  name: string;
  sizeBytes: number;
  modifiedMs: number;
}

export type MarkdownImageCopyMode = 'smart' | 'always_copy' | 'relative_only';

export interface InsertedMarkdownImage {
  savedPath: string;
  slashPath: string;
  relativePath: string;
  markdownHref: string;
  altText: string;
  copied: boolean;
}

export interface FormatCodeResult {
  formatted: string;
  changed: boolean;
  engine: string;
}

export interface OpenTab {
  id: string;
  name: string;
  path: string;
  slashPath: string;
  kind: Exclude<DocKind, 'folder'>;
  language?: string;
  sizeBytes?: number;
  isScratchpad?: boolean;
  initialContent?: string;
  defaultSaveDir?: string;
  isDirty?: boolean;
}

export interface HeadingItem {
  id: string;
  text: string;
  level: number;
  line?: number;
  symbolKind?: 'heading' | 'class' | 'function' | 'property';
}

export interface WorkspaceSearchHit {
  path: string;
  slashPath: string;
  name: string;
  kind: Exclude<DocKind, 'folder'>;
  language: string;
  line: number;
  preview: string;
}

export interface RunCodeRequest {
  runId: string;
  language: string;
  code: string;
  filePath?: string | null;
  workingDir?: string | null;
  customExecutable?: string | null;
  isSavedFile: boolean;
}

export interface RunOutputEvent {
  runId: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export interface RunDoneEvent {
  runId: string;
  exitCode: number | null;
  durationMs: number;
  killed: boolean;
}

export interface ConsoleChunk {
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export interface CompletionSymbolItem {
  label: string;
  kind: 'function' | 'class' | 'variable' | 'module' | 'property' | 'constant' | string;
  detail?: string | null;
  doc?: string | null;
}

export interface ExternalModuleSymbols {
  moduleName: string;
  filePath: string;
  symbols: CompletionSymbolItem[];
}

export type PdfAnnotationType = 'highlight' | 'underline' | 'rect' | 'pin';
export type PdfAnnotationColor = 'amber' | 'emerald' | 'sky' | 'rose' | 'violet';

export interface PdfNormalizedRect {
  x: number; // 0..1 relative to unrotated/viewport page width
  y: number; // 0..1 relative to unrotated/viewport page height
  w: number; // 0..1
  h: number; // 0..1
}

export interface PdfAnnotationReply {
  id: string;
  author: string;
  content: string;
  createdAt: number;
  updatedAt?: number;
}

export interface PdfAnnotation {
  id: string;
  pageNumber: number; // 1-indexed
  type: PdfAnnotationType;
  color: PdfAnnotationColor;
  rects: PdfNormalizedRect[];
  selectedText?: string;
  imageDataUrl?: string; // cropped figure/formula snapshot for rect annotations
  comment: string;
  author: string;
  resolved?: boolean;
  replies: PdfAnnotationReply[];
  createdAt: number;
  updatedAt: number;
}

export interface PdfAnnotationDocument {
  version: 1;
  filePath: string;
  defaultAuthor?: string;
  annotations: PdfAnnotation[];
}

export type PrismBridgeAction =
  | {
      action: 'open-workspace';
      path: string;
      mode: 'new-workspace' | 'parallel-root' | string;
    }
  | {
      action: 'open-file';
      path: string;
      line?: number | null;
      projectPath?: string | null;
    }
  | {
      action: 'open-code-snippet';
      language: string;
      code: string;
      title: string;
      projectPath?: string | null;
      autoRun?: boolean;
    }
  | {
      action: 'open-markdown-note';
      title: string;
      markdown: string;
      projectPath?: string | null;
    };

export interface AiSessionSummary {
  id: string;
  title: string;
  projectPath?: string | null;
  sourceKind: string;
  messageCount: number;
  updatedAt: string;
  pinnedAt?: string | null;
}

export interface AiSessionsQueryResult {
  available: boolean;
  vaultRunning: boolean;
  totalMatched: number;
  sessions: AiSessionSummary[];
}

export interface AiSessionMarkdownPayload {
  id: string;
  title: string;
  projectPath?: string | null;
  sourceKind: string;
  markdown: string;
}

export interface OfficeEnginesInfo {
  hasMsPowerpoint: boolean;
  hasMsWord: boolean;
  hasMsExcel: boolean;
  wpsPptProgId?: string | null;
  wpsWordProgId?: string | null;
  wpsExcelProgId?: string | null;
  libreofficePath?: string | null;
}

export interface OfficeCacheStats {
  cacheDir: string;
  pdfCount: number;
  totalBytes: number;
}

export interface OfficePdfPreviewPayload {
  sourcePath: string;
  pdfPath: string;
  pdfSlashPath: string;
  pdfSizeBytes: number;
  engine: string;
  fromCache: boolean;
  conversionMs: number;
  category: 'presentation' | 'document' | 'spreadsheet' | string;
}

export interface OfficeSlideItem {
  index: number;
  title: string;
  paragraphs: string[];
  tables: string[][][];
  notes: string;
  images: string[];
}

export interface OfficeDocBlock {
  kind: 'heading' | 'paragraph' | 'table' | 'image' | string;
  level?: number | null;
  text?: string | null;
  rows?: string[][] | null;
  imagePath?: string | null;
}

export interface OfficeSheetData {
  name: string;
  totalRows: number;
  totalCols: number;
  rows: string[][];
  truncated: boolean;
}

export interface OfficeStructuredPreview {
  sourcePath: string;
  extension: string;
  category: 'presentation' | 'document' | 'spreadsheet' | string;
  title?: string | null;
  slides: OfficeSlideItem[];
  blocks: OfficeDocBlock[];
  sheets: OfficeSheetData[];
  warnings: string[];
  truncated: boolean;
}

export interface ContextMenuStatus {
  enabled: boolean;
  supported: boolean;
  executablePath: string;
  isDevBuild: boolean;
}

export interface GlobalHotkeyStatus {
  enabled: boolean;
  shortcut: string;
  registered: boolean;
  error?: string | null;
}

export interface TerminalProfile {
  id: string;
  name: string;
  shellKind: 'powershell' | 'pwsh' | 'cmd' | 'bash' | 'wsl' | 'python' | string;
  executable: string;
  args: string[];
  description: string;
  isDefault: boolean;
  envPrependPaths: string[];
  virtualEnv?: string | null;
}

export interface TerminalSessionInfo {
  sessionId: string;
  profileId: string;
  profileName: string;
  shellKind: string;
  cwd: string;
  pid: number;
  cols: number;
  rows: number;
}

export interface TerminalOutputEvent {
  sessionId: string;
  stream: 'pty' | 'stdout' | 'stderr' | 'system' | string;
  text: string;
}

export interface TerminalExitEvent {
  sessionId: string;
  exitCode?: number | null;
}

export interface GitFileEntry {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitWorkspaceStatus {
  isGitRepo: boolean;
  repoRoot: string;
  branch: string;
  upstream?: string | null;
  ahead: number;
  behind: number;
  files: GitFileEntry[];
}

export interface GitDiffPayload {
  path: string;
  staged: boolean;
  diff: string;
  isUntracked: boolean;
}

// ---------------------------------------------------------------------------
// Native Local AI Agent Dock (Bidirectional Sync with Antigravity / Codex / Claude)
// ---------------------------------------------------------------------------

export type AgentProvider = 'antigravity' | 'codex' | 'claude';

export type AgentPermissionMode = 'auto' | 'accept_edits' | 'ask' | 'plan';

export interface AgentProviderInfo {
  provider: AgentProvider;
  label: string;
  available: boolean;
  executablePath?: string | null;
  desktopRunning: boolean;
  syncNote: string;
}

export interface AgentModelOption {
  id: string;
  name: string;
  description?: string | null;
}

export interface AgentSessionSummary {
  provider: AgentProvider;
  id: string;
  title: string;
  cwd?: string | null;
  model?: string | null;
  updatedAt?: string | null;
  filePath?: string | null;
}

export interface AgentToolCall {
  id: string;
  name: string;
  kind: 'command' | 'edit' | 'read' | 'tool' | string;
  status: 'running' | 'completed' | 'failed' | string;
  summary: string;
  output?: string | null;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | string;
  content: string;
  thinking?: string | null;
  toolCalls: AgentToolCall[];
  timestamp?: string | null;
}

export interface AgentSessionLoaded {
  provider: AgentProvider;
  sessionId: string;
  title: string;
  cwd?: string | null;
  models: AgentModelOption[];
  currentModel?: string | null;
  messages: AgentMessage[];
  filePath?: string | null;
}

export interface AgentApprovalRequest {
  requestId: string;
  provider: AgentProvider;
  sessionId: string;
  title: string;
  detail: string;
  kind: string;
}

export type AgentStreamEvent =
  | {
      kind: 'turn_started';
      provider: AgentProvider;
      sessionId: string;
      turnId?: string | null;
    }
  | {
      kind: 'text_delta';
      provider: AgentProvider;
      sessionId: string;
      delta: string;
    }
  | {
      kind: 'thought_delta';
      provider: AgentProvider;
      sessionId: string;
      delta: string;
    }
  | {
      kind: 'tool_start';
      provider: AgentProvider;
      sessionId: string;
      tool: AgentToolCall;
    }
  | {
      kind: 'tool_update';
      provider: AgentProvider;
      sessionId: string;
      toolId: string;
      status: string;
      summary?: string | null;
      outputDelta?: string | null;
      output?: string | null;
    }
  | {
      kind: 'turn_completed';
      provider: AgentProvider;
      sessionId: string;
      status: string;
      error?: string | null;
    }
  | {
      kind: 'session_updated';
      provider: AgentProvider;
      sessionId: string;
      title?: string | null;
      usageUsed?: number | null;
      usageSize?: number | null;
    }
  | {
      kind: 'session_synced';
      provider: AgentProvider;
      sessionId: string;
      messages: AgentMessage[];
      source: string;
    }
  | {
      kind: 'sessions_changed';
      provider: AgentProvider;
    }
  | {
      kind: 'approval_required';
      approval: AgentApprovalRequest;
    }
  | {
      kind: 'error';
      provider: AgentProvider;
      sessionId?: string | null;
      message: string;
    };

export type MarkdownPdfPageSize = 'A4' | 'Letter' | 'A3';
export type MarkdownPdfOrientation = 'portrait' | 'landscape';
export type MarkdownPdfMargins = 'narrow' | 'standard' | 'wide';
export type MarkdownPdfTheme = 'light' | 'sepia' | 'dark';

export interface MarkdownPdfExportOptions {
  pageSize: MarkdownPdfPageSize;
  orientation: MarkdownPdfOrientation;
  margins: MarkdownPdfMargins;
  theme: MarkdownPdfTheme;
  scalePercent: number;
  showPageNumbers: boolean;
  showHeaderTitle: boolean;
  openAfterExport: boolean;
}

export interface ExportMarkdownPdfResult {
  pdfPath: string;
  slashPath: string;
  fileName: string;
  sizeBytes: number;
  engineName: string;
  elapsedMs: number;
}

export type NotebookCellType = 'code' | 'markdown' | 'raw';

export interface NotebookStreamOutput {
  output_type: 'stream';
  name: 'stdout' | 'stderr';
  text: string | string[];
}

export interface NotebookRichOutput {
  output_type: 'execute_result' | 'display_data';
  execution_count?: number | null;
  data: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface NotebookErrorOutput {
  output_type: 'error';
  ename: string;
  evalue: string;
  traceback: string[];
}

export type NotebookOutput =
  | NotebookStreamOutput
  | NotebookRichOutput
  | NotebookErrorOutput;

export interface NotebookCell {
  id: string;
  cell_type: NotebookCellType;
  source: string;
  execution_count: number | null;
  outputs: NotebookOutput[];
  metadata: Record<string, unknown>;
  /** Transient UI-only duration of the last run in ms (not persisted to .ipynb) */
  lastDurationMs?: number | null;
}

export interface NotebookDocument {
  nbformat: number;
  nbformat_minor: number;
  metadata: Record<string, unknown>;
  cells: NotebookCell[];
}

export interface NotebookKernelInfo {
  sessionId: string;
  pythonExecutable: string;
  pythonVersion: string;
  workingDir: string;
  pid: number;
  status: 'idle' | 'busy' | 'stopped';
}

export interface NotebookVariable {
  name: string;
  typeName: string;
  shape: string;
  preview: string;
}

export interface NotebookKernelEvent {
  sessionId: string;
  eventType:
    | 'started'
    | 'output'
    | 'clear_output'
    | 'done'
    | 'kernel_status'
    | 'kernel_exited';
  execId?: string | null;
  cellId?: string | null;
  executionCount?: number | null;
  status?: string | null;
  durationMs?: number | null;
  output?: NotebookOutput | null;
  message?: string | null;
}
