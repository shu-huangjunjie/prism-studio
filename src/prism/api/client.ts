import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AgentModelOption,
  AgentPermissionMode,
  AgentProvider,
  AgentProviderInfo,
  AgentSessionLoaded,
  AgentSessionSummary,
  AgentStreamEvent,
  AiSessionMarkdownPayload,
  AiSessionsQueryResult,
  BootstrapPayload,
  CompletionSymbolItem,
  ContextMenuStatus,
  ExportMarkdownPdfResult,
  ExternalModuleSymbols,
  FileDescriptor,
  FileTextPreviewPayload,
  FileTreeNode,
  FormatCodeResult,
  GitDiffPayload,
  GitWorkspaceStatus,
  GlobalHotkeyStatus,
  InsertedMarkdownImage,
  MarkdownDocument,
  MarkdownImageCopyMode,
  NotebookKernelEvent,
  NotebookKernelInfo,
  NotebookVariable,
  OfficeCacheStats,
  OfficeEnginesInfo,
  OfficePdfPreviewPayload,
  OfficeStructuredPreview,
  PdfAnnotationDocument,
  PrismBridgeAction,
  RunCodeRequest,
  RuntimeProfile,
  SaveResult,
  TerminalExitEvent,
  TerminalOutputEvent,
  TerminalProfile,
  TerminalSessionInfo,
  UserPreferences,
  WorkspaceSearchHit,
} from '@/types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const DEFAULT_PREFS: UserPreferences = {
  theme: 'light',
  fontSize: 16,
  contentWidth: 'comfortable',
  lastWorkspace: null,
  recentWorkspaces: [],
  recentFiles: [],
  bookmarks: [],
  preferredPython: null,
};

const DEMO_MD = `# 欢迎使用 棱镜工坊 PrismStudio 代码与科研文档工作台

> [!TIP]
> 现已支持直接打开并运行 **Python / JS / TS / PowerShell / Rust** 代码文件，文档内的代码块也可一键运行！

\`\`\`python
import math
for k in range(1, 5):
    print(f"第 {k} 阶傅里叶正弦波 sin({k}πx) 在 x=0.25 处的值 = {math.sin(k * math.pi * 0.25):.4f}")
\`\`\`
`;

export async function getBootstrap(): Promise<BootstrapPayload> {
  if (!isTauriRuntime()) {
    return {
      assetBaseUrl: '',
      isPortable: false,
      preferences: DEFAULT_PREFS,
      cliFiles: [],
      runtimes: [],
    };
  }
  return invoke<BootstrapPayload>('get_bootstrap');
}

export async function listRuntimes(workspaceDir?: string | null): Promise<RuntimeProfile[]> {
  if (!isTauriRuntime()) return [];
  return invoke<RuntimeProfile[]>('list_runtimes', {
    workspaceDir: workspaceDir ?? null,
  });
}

export async function startCodeRun(request: RunCodeRequest): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('start_code_run', { request });
}

export async function stopCodeRun(runId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('stop_code_run', { runId });
}

export async function notebookStartKernel(params: {
  sessionId: string;
  pythonExecutable?: string | null;
  workingDir?: string | null;
}): Promise<NotebookKernelInfo> {
  if (!isTauriRuntime()) {
    return {
      sessionId: params.sessionId,
      pythonExecutable: params.pythonExecutable || 'python',
      pythonVersion: '3.12.0 (mock)',
      workingDir: params.workingDir || '.',
      pid: 99999,
      status: 'idle',
    };
  }
  return invoke<NotebookKernelInfo>('notebook_start_kernel', {
    sessionId: params.sessionId,
    pythonExecutable: params.pythonExecutable ?? null,
    workingDir: params.workingDir ?? null,
  });
}

export async function notebookExecuteCell(params: {
  sessionId: string;
  cellId: string;
  code: string;
}): Promise<string> {
  if (!isTauriRuntime()) {
    return `mock-exec-${Date.now()}`;
  }
  return invoke<string>('notebook_execute_cell', {
    sessionId: params.sessionId,
    cellId: params.cellId,
    code: params.code,
  });
}

export async function notebookInterruptKernel(
  sessionId: string
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('notebook_interrupt_kernel', { sessionId });
}

export async function notebookRestartKernel(params: {
  sessionId: string;
  pythonExecutable?: string | null;
  workingDir?: string | null;
}): Promise<NotebookKernelInfo> {
  if (!isTauriRuntime()) {
    return {
      sessionId: params.sessionId,
      pythonExecutable: params.pythonExecutable || 'python',
      pythonVersion: '3.12.0 (mock)',
      workingDir: params.workingDir || '.',
      pid: 99999,
      status: 'idle',
    };
  }
  return invoke<NotebookKernelInfo>('notebook_restart_kernel', {
    sessionId: params.sessionId,
    pythonExecutable: params.pythonExecutable ?? null,
    workingDir: params.workingDir ?? null,
  });
}

export async function notebookStopKernel(sessionId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('notebook_stop_kernel', { sessionId });
}

export async function notebookInspectVariables(
  sessionId: string
): Promise<NotebookVariable[]> {
  if (!isTauriRuntime()) return [];
  return invoke<NotebookVariable[]>('notebook_inspect_variables', {
    sessionId,
  });
}

export async function subscribeNotebookEvents(
  handler: (event: NotebookKernelEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<NotebookKernelEvent>('prism://notebook-event', (e) => {
    handler(e.payload);
  });
}

export async function formatCodeDocument(
  language: string,
  code: string,
  indentSize = 4,
  customPython?: string | null
): Promise<FormatCodeResult> {
  if (!isTauriRuntime()) {
    return { formatted: code, changed: false, engine: 'Browser Fallback' };
  }
  return invoke<FormatCodeResult>('format_code_document', {
    language,
    code,
    indentSize,
    customPython: customPython ?? null,
  });
}

export async function pickWorkspaceFolder(initialDir?: string | null): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>('pick_workspace_folder', {
    initialDir: initialDir ?? null,
  });
}

export async function pickDocumentFile(
  initialDir?: string | null
): Promise<FileDescriptor | null> {
  if (!isTauriRuntime()) return null;
  return invoke<FileDescriptor | null>('pick_document_file', {
    initialDir: initialDir ?? null,
  });
}

export async function pickImageFiles(
  initialDir?: string | null
): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  return invoke<string[]>('pick_image_files', {
    initialDir: initialDir ?? null,
  });
}

export async function importMarkdownImage(params: {
  markdownPath: string;
  sourcePath?: string | null;
  base64Data?: string | null;
  suggestedName?: string | null;
  copyMode?: MarkdownImageCopyMode;
}): Promise<InsertedMarkdownImage> {
  if (!isTauriRuntime()) {
    const rawName =
      params.suggestedName ||
      params.sourcePath?.split(/[\\/]/).pop() ||
      'image.png';
    const stem = rawName.replace(/\.[^.]+$/, '') || '图片说明';
    const rel = `images/${rawName}`;
    return {
      savedPath: rel,
      slashPath: rel,
      relativePath: rel,
      markdownHref: rel.replace(/ /g, '%20'),
      altText: stem,
      copied: true,
    };
  }
  return invoke<InsertedMarkdownImage>('import_markdown_image', {
    markdownPath: params.markdownPath,
    sourcePath: params.sourcePath ?? null,
    base64Data: params.base64Data ?? null,
    suggestedName: params.suggestedName ?? null,
    copyMode: params.copyMode ?? 'smart',
  });
}

export async function importClipboardMarkdownImages(
  markdownPath: string,
  copyMode: MarkdownImageCopyMode = 'smart'
): Promise<InsertedMarkdownImage[]> {
  if (!isTauriRuntime()) return [];
  return invoke<InsertedMarkdownImage[]>('import_clipboard_markdown_images', {
    markdownPath,
    copyMode,
  });
}

export async function pickSaveDocument(
  initialDir?: string | null,
  defaultName?: string
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>('pick_save_document', {
    initialDir: initialDir ?? null,
    defaultName: defaultName ?? 'untitled.py',
  });
}

export async function pickSavePdfFile(
  initialDir?: string | null,
  defaultName?: string
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>('pick_save_pdf_file', {
    initialDir: initialDir ?? null,
    defaultName: defaultName ?? 'document.pdf',
  });
}

export async function exportMarkdownToPdf(params: {
  htmlDocument: string;
  outputPdfPath: string;
  markdownPath?: string | null;
}): Promise<ExportMarkdownPdfResult> {
  if (!isTauriRuntime()) {
    const clean = params.outputPdfPath.replace(/\\/g, '/');
    const fileName = clean.split('/').pop() || 'document.pdf';
    return {
      pdfPath: params.outputPdfPath,
      slashPath: clean,
      fileName,
      sizeBytes: Math.max(4096, params.htmlDocument.length),
      engineName: 'Mock PDF Engine',
      elapsedMs: 120,
    };
  }
  return invoke<ExportMarkdownPdfResult>('export_markdown_to_pdf', {
    htmlDocument: params.htmlDocument,
    outputPdfPath: params.outputPdfPath,
    markdownPath: params.markdownPath ?? null,
  });
}

export async function inspectPath(path: string): Promise<FileDescriptor | null> {
  if (!isTauriRuntime()) return null;
  return invoke<FileDescriptor | null>('inspect_path', { path });
}

export async function scanWorkspace(folderPath: string): Promise<FileTreeNode> {
  if (!isTauriRuntime()) {
    return {
      name: '示例工作区',
      path: 'demo',
      slashPath: 'demo',
      kind: 'folder',
      sizeBytes: 0,
      children: [
        {
          name: '欢迎使用说明.md',
          path: 'demo/welcome.md',
          slashPath: 'demo/welcome.md',
          kind: 'markdown',
          language: 'markdown',
          sizeBytes: DEMO_MD.length,
          children: [],
        },
      ],
    };
  }
  return invoke<FileTreeNode>('scan_workspace', { folderPath });
}

export async function watchWorkspaceRoots(rootPaths: string[]): Promise<number> {
  if (!isTauriRuntime()) return 0;
  return invoke<number>('watch_workspace_roots', { rootPaths });
}

export async function readMarkdownDocument(filePath: string): Promise<MarkdownDocument> {
  if (!isTauriRuntime()) {
    return {
      name: '欢迎使用说明.md',
      path: filePath,
      slashPath: filePath,
      parentSlashPath: 'demo',
      language: 'markdown',
      content: DEMO_MD,
      sizeBytes: DEMO_MD.length,
      modifiedMs: Date.now(),
    };
  }
  return invoke<MarkdownDocument>('read_markdown_document', { filePath });
}

export async function saveTextDocument(
  filePath: string,
  content: string
): Promise<SaveResult> {
  return invoke<SaveResult>('save_text_document', { filePath, content });
}

export async function savePreferences(preferences: UserPreferences): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('save_preferences', { preferences });
}

export async function revealInExplorer(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('reveal_in_explorer', { path });
}

export async function createWorkspaceItem(
  parentDir: string,
  name: string,
  isDir: boolean
): Promise<FileDescriptor> {
  return invoke<FileDescriptor>('create_workspace_item', {
    parentDir,
    name,
    isDir,
  });
}

export async function renameWorkspaceItem(
  oldPath: string,
  newName: string
): Promise<FileDescriptor> {
  return invoke<FileDescriptor>('rename_workspace_item', {
    oldPath,
    newName,
  });
}

export async function deleteWorkspaceItem(path: string): Promise<void> {
  return invoke<void>('delete_workspace_item', { path });
}

export async function searchInWorkspace(
  folderPath: string,
  query: string,
  caseSensitive = false
): Promise<WorkspaceSearchHit[]> {
  if (!isTauriRuntime() || !query.trim()) return [];
  return invoke<WorkspaceSearchHit[]>('search_in_workspace', {
    folderPath,
    query,
    caseSensitive,
  });
}

export async function scanSiblingCodeSymbols(
  filePath?: string | null,
  workspaceDir?: string | null
): Promise<ExternalModuleSymbols[]> {
  if (!isTauriRuntime()) return [];
  return invoke<ExternalModuleSymbols[]>('scan_sibling_code_symbols', {
    filePath: filePath ?? null,
    workspaceDir: workspaceDir ?? null,
  });
}

export async function inspectPythonModule(
  moduleName: string,
  customPython?: string | null,
  filePath?: string | null,
  workspaceDir?: string | null
): Promise<CompletionSymbolItem[]> {
  if (!isTauriRuntime() || !moduleName.trim()) return [];
  return invoke<CompletionSymbolItem[]>('inspect_python_module', {
    moduleName,
    customPython: customPython ?? null,
    filePath: filePath ?? null,
    workspaceDir: workspaceDir ?? null,
  });
}

export async function loadPdfAnnotations(
  filePath: string
): Promise<PdfAnnotationDocument | null> {
  try {
    if (!isTauriRuntime()) {
      const raw = window.localStorage.getItem(`ps_pdf_ann_${filePath}`);
      return raw ? (JSON.parse(raw) as PdfAnnotationDocument) : null;
    }
    const raw = await invoke<string | null>('load_pdf_annotations', { filePath });
    if (!raw) return null;
    return JSON.parse(raw) as PdfAnnotationDocument;
  } catch (err) {
    console.warn('Failed to load PDF annotations:', err);
    return null;
  }
}

export async function savePdfAnnotations(
  filePath: string,
  doc: PdfAnnotationDocument
): Promise<void> {
  const jsonData = JSON.stringify(doc, null, 2);
  if (!isTauriRuntime()) {
    window.localStorage.setItem(`ps_pdf_ann_${filePath}`, jsonData);
    return;
  }
  await invoke<void>('save_pdf_annotations', { filePath, jsonData });
}

export async function drainPrismBridgeActions(): Promise<PrismBridgeAction[]> {
  if (!isTauriRuntime()) return [];
  return invoke<PrismBridgeAction[]>('drain_prism_bridge_actions');
}

export async function queryAiSessions(params: {
  rootPaths: string[];
  query?: string;
  limit?: number;
  includeAllProjects?: boolean;
}): Promise<AiSessionsQueryResult> {
  if (!isTauriRuntime()) {
    return {
      available: true,
      vaultRunning: false,
      totalMatched: 0,
      sessions: [],
    };
  }
  return invoke<AiSessionsQueryResult>('query_ai_sessions', {
    rootPaths: params.rootPaths,
    query: params.query ?? '',
    limit: params.limit ?? 60,
    includeAllProjects: params.includeAllProjects ?? false,
  });
}

export async function getAiSessionMarkdown(
  conversationId: string
): Promise<AiSessionMarkdownPayload> {
  return invoke<AiSessionMarkdownPayload>('get_ai_session_markdown', {
    conversationId,
  });
}

export async function openInContextVault(
  conversationId?: string | null,
  projectPath?: string | null
): Promise<string> {
  if (!isTauriRuntime()) return 'mock';
  return invoke<string>('open_in_context_vault', {
    conversationId: conversationId ?? null,
    projectPath: projectPath ?? null,
  });
}

export async function openFileInSystem(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('open_file_in_system', { path });
}

export async function saveBinaryFile(
  filePath: string,
  base64Data: string
): Promise<SaveResult> {
  if (!isTauriRuntime()) {
    return {
      path: filePath,
      slashPath: filePath.replace(/\\/g, '/'),
      name: filePath.split(/[\\/]/).pop() || filePath,
      sizeBytes: base64Data.length,
      modifiedMs: Date.now(),
    };
  }
  return invoke<SaveResult>('save_binary_file', { filePath, base64Data });
}

export async function getContextMenuStatus(): Promise<ContextMenuStatus> {
  if (!isTauriRuntime()) {
    return { enabled: false, supported: true, executablePath: '', isDevBuild: true };
  }
  return invoke<ContextMenuStatus>('get_context_menu_status');
}

export async function setContextMenuEnabled(enabled: boolean): Promise<ContextMenuStatus> {
  if (!isTauriRuntime()) {
    return { enabled, supported: true, executablePath: '', isDevBuild: true };
  }
  return invoke<ContextMenuStatus>('set_context_menu_enabled', { enabled });
}

export async function getGlobalHotkeyStatus(): Promise<GlobalHotkeyStatus> {
  if (!isTauriRuntime()) {
    return { enabled: true, shortcut: 'Ctrl+Alt+Space', registered: true, error: null };
  }
  return invoke<GlobalHotkeyStatus>('get_global_hotkey_status');
}

export async function setGlobalHotkeyConfig(
  enabled: boolean,
  shortcut: string
): Promise<GlobalHotkeyStatus> {
  if (!isTauriRuntime()) {
    return { enabled, shortcut, registered: enabled, error: null };
  }
  return invoke<GlobalHotkeyStatus>('set_global_hotkey_config', { enabled, shortcut });
}

export async function setCloseToTray(enabled: boolean): Promise<boolean> {
  if (!isTauriRuntime()) return enabled;
  return invoke<boolean>('set_close_to_tray', { enabled });
}

export async function listTerminalProfiles(
  workspaceDir?: string | null
): Promise<TerminalProfile[]> {
  if (!isTauriRuntime()) {
    return [
      {
        id: 'powershell',
        name: 'PowerShell',
        shellKind: 'powershell',
        executable: 'powershell.exe',
        args: ['-NoLogo'],
        description: 'Windows PowerShell（演示模式）',
        isDefault: true,
        envPrependPaths: [],
        virtualEnv: null,
      },
      {
        id: 'cmd',
        name: 'Command Prompt',
        shellKind: 'cmd',
        executable: 'cmd.exe',
        args: ['/K', 'chcp 65001 >nul'],
        description: 'Windows 命令提示符 (CMD)',
        isDefault: false,
        envPrependPaths: [],
        virtualEnv: null,
      },
      {
        id: 'git-bash',
        name: 'Git Bash',
        shellKind: 'bash',
        executable: 'bash.exe',
        args: ['--login', '-i'],
        description: 'Git for Windows Bash',
        isDefault: false,
        envPrependPaths: [],
        virtualEnv: null,
      },
    ];
  }
  return invoke<TerminalProfile[]>('list_terminal_profiles', {
    workspaceDir: workspaceDir ?? null,
  });
}

export async function startInteractiveTerminal(params?: {
  cwd?: string | null;
  profileId?: string | null;
  cols?: number;
  rows?: number;
}): Promise<TerminalSessionInfo> {
  if (!isTauriRuntime()) {
    const pid = Math.floor(10000 + Math.random() * 50000);
    const id = params?.profileId || 'powershell';
    return {
      sessionId: `mock-term-${Date.now()}-${pid}`,
      profileId: id,
      profileName:
        id === 'cmd' ? 'Command Prompt' : id === 'git-bash' ? 'Git Bash' : 'PowerShell',
      shellKind: id === 'cmd' ? 'cmd' : id === 'git-bash' ? 'bash' : 'powershell',
      cwd: params?.cwd || 'D:\\workspace',
      pid,
      cols: params?.cols ?? 100,
      rows: params?.rows ?? 24,
    };
  }
  return invoke<TerminalSessionInfo>('start_interactive_terminal', {
    cwd: params?.cwd ?? null,
    profileId: params?.profileId ?? null,
    cols: params?.cols ?? 100,
    rows: params?.rows ?? 24,
  });
}

export async function writeTerminalInput(
  sessionId: string,
  input: string
): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('write_terminal_input', { sessionId, input });
}

export async function resizeTerminal(
  sessionId: string,
  cols: number,
  rows: number
): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('resize_terminal', {
    sessionId,
    cols: Math.max(20, Math.min(400, Math.round(cols))),
    rows: Math.max(5, Math.min(200, Math.round(rows))),
  });
}

export async function stopInteractiveTerminal(sessionId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('stop_interactive_terminal', { sessionId });
}

export async function subscribeTerminalOutput(
  handler: (event: TerminalOutputEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<TerminalOutputEvent>('prism-terminal-output', (e) => {
    handler(e.payload);
  });
}

export async function subscribeTerminalExit(
  handler: (event: TerminalExitEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<TerminalExitEvent>('prism-terminal-exit', (e) => {
    handler(e.payload);
  });
}

export async function getWorkspaceGitStatus(rootPath: string): Promise<GitWorkspaceStatus> {
  if (!isTauriRuntime()) {
    return {
      isGitRepo: false,
      repoRoot: rootPath,
      branch: '',
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [],
    };
  }
  return invoke<GitWorkspaceStatus>('get_workspace_git_status', { rootPath });
}

export async function getGitFileDiff(
  rootPath: string,
  relPath: string,
  staged: boolean
): Promise<GitDiffPayload> {
  if (!isTauriRuntime()) {
    return { path: relPath, staged, diff: '', isUntracked: false };
  }
  return invoke<GitDiffPayload>('get_git_file_diff', { rootPath, relPath, staged });
}

export async function gitStageFile(rootPath: string, relPath: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('git_stage_file', { rootPath, relPath });
}

export async function gitUnstageFile(rootPath: string, relPath: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('git_unstage_file', { rootPath, relPath });
}

export async function gitCommitChanges(
  rootPath: string,
  message: string,
  stageAll = false
): Promise<string> {
  if (!isTauriRuntime()) return 'mock commit';
  return invoke<string>('git_commit_changes', { rootPath, message, stageAll });
}

export async function gitSyncRemote(
  rootPath: string,
  action: 'pull' | 'push'
): Promise<string> {
  if (!isTauriRuntime()) return 'mock sync';
  return invoke<string>('git_sync_remote', { rootPath, action });
}

export async function getOfficeEnginesInfo(): Promise<OfficeEnginesInfo> {
  if (!isTauriRuntime()) {
    return {
      hasMsPowerpoint: false,
      hasMsWord: false,
      hasMsExcel: false,
      wpsPptProgId: null,
      wpsWordProgId: null,
      wpsExcelProgId: null,
      libreofficePath: null,
    };
  }
  return invoke<OfficeEnginesInfo>('get_office_engines_info');
}

export async function getOfficeCacheStats(): Promise<OfficeCacheStats> {
  if (!isTauriRuntime()) {
    return { cacheDir: '', pdfCount: 0, totalBytes: 0 };
  }
  return invoke<OfficeCacheStats>('get_office_cache_stats');
}

export async function clearOfficePreviewCache(): Promise<OfficeCacheStats> {
  if (!isTauriRuntime()) {
    return { cacheDir: '', pdfCount: 0, totalBytes: 0 };
  }
  return invoke<OfficeCacheStats>('clear_office_preview_cache');
}

export async function prepareOfficePdfPreview(
  filePath: string,
  forceRefresh = false
): Promise<OfficePdfPreviewPayload> {
  if (!isTauriRuntime()) {
    throw new Error('仅桌面端支持本地 Office 文档高清渲染');
  }
  return invoke<OfficePdfPreviewPayload>('prepare_office_pdf_preview', {
    filePath,
    forceRefresh,
  });
}

export async function readOfficeStructuredPreview(
  filePath: string
): Promise<OfficeStructuredPreview> {
  if (!isTauriRuntime()) {
    return {
      sourcePath: filePath,
      extension: filePath.split('.').pop()?.toLowerCase() || '',
      category: 'document',
      title: filePath.split(/[\\/]/).pop() || filePath,
      slides: [],
      blocks: [],
      sheets: [],
      warnings: ['当前为浏览器演示环境，请在桌面客户端中打开本地办公文档。'],
      truncated: false,
    };
  }
  return invoke<OfficeStructuredPreview>('read_office_structured_preview', {
    filePath,
  });
}

export async function readFileTextPreview(
  filePath: string,
  maxBytes?: number
): Promise<FileTextPreviewPayload> {
  if (!isTauriRuntime()) {
    return {
      name: filePath.split(/[\\/]/).pop() || filePath,
      path: filePath,
      content: '',
      sizeBytes: 0,
      previewBytes: 0,
      truncated: false,
      isBinary: false,
    };
  }
  return invoke<FileTextPreviewPayload>('read_file_text_preview', {
    filePath,
    maxBytes: maxBytes ?? null,
  });
}

// ---------------------------------------------------------------------------
// Native Local AI Agent Dock APIs (Antigravity ACP / Codex App-Server / Claude Code)
// ---------------------------------------------------------------------------

export async function agentListProviders(): Promise<AgentProviderInfo[]> {
  if (!isTauriRuntime()) {
    return [
      {
        provider: 'antigravity',
        label: 'Antigravity',
        available: false,
        executablePath: null,
        desktopRunning: false,
        syncNote: '仅桌面端支持连接本地 Antigravity 客户端',
      },
      {
        provider: 'codex',
        label: 'Codex',
        available: false,
        executablePath: null,
        desktopRunning: false,
        syncNote: '仅桌面端支持连接本地 Codex 客户端',
      },
      {
        provider: 'claude',
        label: 'Claude Code',
        available: false,
        executablePath: null,
        desktopRunning: false,
        syncNote: '仅桌面端支持连接本地 Claude Code',
      },
    ];
  }
  return invoke<AgentProviderInfo[]>('agent_list_providers');
}

export async function agentListSessions(
  provider: AgentProvider,
  limit = 40
): Promise<AgentSessionSummary[]> {
  if (!isTauriRuntime()) return [];
  return invoke<AgentSessionSummary[]>('agent_list_sessions', {
    provider,
    limit,
  });
}

export async function agentListModels(
  provider: AgentProvider
): Promise<AgentModelOption[]> {
  if (!isTauriRuntime()) return [];
  return invoke<AgentModelOption[]>('agent_list_models', { provider });
}

export async function agentCreateSession(params: {
  provider: AgentProvider;
  cwd?: string | null;
  model?: string | null;
  permissionMode?: AgentPermissionMode;
}): Promise<AgentSessionLoaded> {
  if (!isTauriRuntime()) {
    throw new Error('仅桌面端支持启动本地 Agent 对话');
  }
  return invoke<AgentSessionLoaded>('agent_create_session', {
    provider: params.provider,
    cwd: params.cwd ?? null,
    model: params.model ?? null,
    permissionMode: params.permissionMode ?? 'auto',
  });
}

export async function agentLoadSession(params: {
  provider: AgentProvider;
  sessionId: string;
  cwd?: string | null;
  permissionMode?: AgentPermissionMode;
}): Promise<AgentSessionLoaded> {
  if (!isTauriRuntime()) {
    throw new Error('仅桌面端支持加载本地 Agent 会话');
  }
  return invoke<AgentSessionLoaded>('agent_load_session', {
    provider: params.provider,
    sessionId: params.sessionId,
    cwd: params.cwd ?? null,
    permissionMode: params.permissionMode ?? 'auto',
  });
}

export async function agentSendPrompt(params: {
  provider: AgentProvider;
  sessionId: string;
  prompt: string;
  cwd?: string | null;
  model?: string | null;
  permissionMode?: AgentPermissionMode;
  isNewClaudeSession?: boolean;
}): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error('仅桌面端支持发送本地 Agent 消息');
  }
  return invoke<void>('agent_send_prompt', {
    provider: params.provider,
    sessionId: params.sessionId,
    prompt: params.prompt,
    cwd: params.cwd ?? null,
    model: params.model ?? null,
    permissionMode: params.permissionMode ?? 'auto',
    isNewClaudeSession: params.isNewClaudeSession ?? false,
  });
}

export async function agentCancelTurn(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('agent_cancel_turn');
}

export async function agentRespondApproval(
  requestId: string,
  approved: boolean
): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('agent_respond_approval', { requestId, approved });
}

export async function agentStopWatch(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('agent_stop_watch');
}

export async function agentOpenInExternalClient(params: {
  provider: AgentProvider;
  sessionId?: string | null;
  cwd?: string | null;
}): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('agent_open_in_external_client', {
    provider: params.provider,
    sessionId: params.sessionId ?? null,
    cwd: params.cwd ?? null,
  });
}

export async function onAgentStreamEvent(
  handler: (event: AgentStreamEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<AgentStreamEvent>('prism://agent-event', (e) => {
    if (e.payload) {
      handler(e.payload);
    }
  });
}
