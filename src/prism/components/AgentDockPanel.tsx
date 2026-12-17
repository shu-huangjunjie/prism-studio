import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { open as shellOpen } from '@tauri-apps/plugin-shell';
import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  FolderGit2,
  History,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
  XCircle,
  ZoomIn,
} from 'lucide-react';
import {
  agentCancelTurn,
  agentCreateSession,
  agentListModels,
  agentListProviders,
  agentListSessions,
  agentLoadSession,
  agentOpenInExternalClient,
  agentRespondApproval,
  agentSendPrompt,
  agentStopWatch,
  isTauriRuntime,
  onAgentStreamEvent,
} from '@/api/client';
import type {
  AgentApprovalRequest,
  AgentMessage,
  AgentModelOption,
  AgentPermissionMode,
  AgentProvider,
  AgentProviderInfo,
  AgentSessionLoaded,
  AgentSessionSummary,
  AgentStreamEvent,
  AgentToolCall,
  ThemeMode,
} from '@/types';
import { renderMarkdownToHtml } from '@/utils/markdownRenderer';
import { slashToWindowsPath } from '@/utils/pathUtils';
import { getPathBasename, pathsEqual } from '@/utils/workspaceUtils';

export interface AgentDockPanelProps {
  open: boolean;
  width: number;
  onResizeWidth: (nextWidth: number) => void;
  onClose: () => void;
  workspaceDir: string | null;
  activeFilePath: string | null;
  activeFileName: string | null;
  assetBaseUrl: string;
  theme?: ThemeMode;
  onStreamingChange?: (streaming: boolean) => void;
  onAgentFilesMaybeChanged?: () => void;
  onOpenLocalPath?: (filePath: string) => void;
}

const PROVIDER_STORAGE_KEY = 'prism_agent_dock_provider_v1';
const PERMISSION_STORAGE_KEY = 'prism_agent_dock_permission_v1';
const MODEL_STORAGE_PREFIX = 'prism_agent_dock_model_v1_';

const PROVIDER_ORDER: AgentProvider[] = ['antigravity', 'codex', 'claude'];

const PROVIDER_META: Record<
  AgentProvider,
  {
    shortLabel: string;
    fullLabel: string;
    dotColor: string;
    hint: string;
  }
> = {
  antigravity: {
    shortLabel: 'Antigravity',
    fullLabel: 'Antigravity',
    dotColor: 'text-sky-500',
    hint: '直连本地 Antigravity Desktop 会话库（双向实时同步）',
  },
  codex: {
    shortLabel: 'Codex',
    fullLabel: 'Codex',
    dotColor: 'text-emerald-500',
    hint: '直连本地 Codex Desktop / CLI 会话库（双向实时同步）',
  },
  claude: {
    shortLabel: 'Claude',
    fullLabel: 'Claude Code',
    dotColor: 'text-amber-500',
    hint: '直连本地 Claude Code 会话库（双向实时同步）',
  },
};

const PERMISSION_OPTIONS: Array<{
  value: AgentPermissionMode;
  label: string;
  shortLabel: string;
  desc: string;
}> = [
  {
    value: 'auto',
    label: '全自动执行',
    shortLabel: '自动',
    desc: '自动放行文件修改与终端命令，协作最流畅',
  },
  {
    value: 'accept_edits',
    label: '仅自动改文件',
    shortLabel: '改文件',
    desc: '自动放行代码修改，执行终端命令前询问',
  },
  {
    value: 'ask',
    label: '逐项审批',
    shortLabel: '审批',
    desc: '每次改文件或执行命令前在对话内弹窗确认',
  },
  {
    value: 'plan',
    label: '只读规划',
    shortLabel: '规划',
    desc: '只分析代码与输出方案，不修改任何文件',
  },
];

const QUICK_PROMPTS = [
  {
    label: '解读当前文件',
    text: '请结合我引用的文件，简明梳理它的核心逻辑、输入输出和关键设计。',
  },
  {
    label: '排查潜在问题',
    text: '请帮我审查当前工作区或引用文件中的潜在 Bug、性能瓶颈和边界问题。',
  },
  {
    label: '梳理项目结构',
    text: '请快速浏览当前工作目录，总结核心模块划分、入口文件和依赖关系。',
  },
];

// Shared Mermaid SVG cache across re-renders
const agentMermaidCache = new Map<string, string>();
let agentMermaidSeq = 0;

function loadSavedProvider(): AgentProvider {
  try {
    const raw = localStorage.getItem(PROVIDER_STORAGE_KEY);
    if (raw === 'antigravity' || raw === 'codex' || raw === 'claude') {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'antigravity';
}

function loadSavedPermission(): AgentPermissionMode {
  try {
    const raw = localStorage.getItem(PERMISSION_STORAGE_KEY);
    if (
      raw === 'auto' ||
      raw === 'accept_edits' ||
      raw === 'ask' ||
      raw === 'plan'
    ) {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'auto';
}

function loadSavedModel(provider: AgentProvider): string {
  try {
    return localStorage.getItem(`${MODEL_STORAGE_PREFIX}${provider}`) || '';
  } catch {
    return '';
  }
}

function saveModel(provider: AgentProvider, modelId: string) {
  try {
    if (modelId) {
      localStorage.setItem(`${MODEL_STORAGE_PREFIX}${provider}`, modelId);
    }
  } catch {
    // ignore
  }
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatClockTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Turn raw tool payloads (especially verbose PowerShell commands sent as ACP `title`)
 * into crisp, human-readable IDE step badges + compact single-line preview.
 */
function formatToolPresentation(tool: AgentToolCall): {
  verb: string;
  preview: string;
  rawDetail: string;
} {
  const cleanFirstLine = (s: string) =>
    s
      .replace(/\r?\n/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const rawName = cleanFirstLine(tool.name || '');
  const rawSummary = cleanFirstLine(tool.summary || '');
  const lowerKind = (tool.kind || '').toLowerCase();

  let verb = '工具';
  if (
    lowerKind === 'command' ||
    lowerKind === 'execute' ||
    /^(bash|powershell|cmd|run_command|commandexecution)$/i.test(rawName)
  ) {
    verb = '终端';
  } else if (
    lowerKind === 'edit' ||
    /^(edit|write|edit_file|write_file|multiedit|filechange)/i.test(rawName)
  ) {
    verb = '编辑';
  } else if (
    lowerKind === 'read' ||
    /^(read|read_file|view_file|view_file_outline|list_dir|glob|grep|find_by_name|grep_search)/i.test(
      rawName
    )
  ) {
    verb = '读取';
  } else if (/search|web/i.test(lowerKind) || /search/i.test(rawName)) {
    verb = '搜索';
  }

  // If `tool.name` is actually a raw shell command (contains spaces/quotes/pipes or > 32 chars)
  const nameLooksLikeCommand =
    rawName.length > 32 ||
    rawName.includes(' ') ||
    rawName.startsWith('$') ||
    rawName.startsWith('&') ||
    rawName.includes('\\');

  let preview = '';
  let rawDetail = '';
  if (nameLooksLikeCommand) {
    preview = rawName.length > 68 ? `${rawName.slice(0, 68)}…` : rawName;
    rawDetail = [tool.name, tool.summary, tool.output]
      .filter((x) => x && x.trim())
      .join('\n\n');
  } else {
    const shortTarget = rawSummary
      ? rawSummary.length > 68
        ? `${rawSummary.slice(0, 68)}…`
        : rawSummary
      : rawName;
    preview =
      rawSummary && !rawName.toLowerCase().includes(verb)
        ? `${rawName} · ${shortTarget}`
        : shortTarget;
    rawDetail = [
      tool.summary && tool.summary !== preview ? tool.summary : '',
      tool.output || '',
    ]
      .filter((x) => x && x.trim())
      .join('\n\n');
  }

  return { verb, preview, rawDetail };
}

// ---------------------------------------------------------------------------
// Sub-component: Rich Editorial Markdown Renderer (with Mermaid + Lightbox)
// ---------------------------------------------------------------------------

const AgentMarkdownBody: React.FC<{
  content: string;
  workspaceDir: string | null;
  assetBaseUrl: string;
  theme: ThemeMode;
  onOpenLocalPath?: (filePath: string) => void;
  onZoomImage?: (src: string, alt: string) => void;
}> = React.memo(
  ({
    content,
    workspaceDir,
    assetBaseUrl,
    theme,
    onOpenLocalPath,
    onZoomImage,
  }) => {
    const hostRef = useRef<HTMLDivElement>(null);

    const html = useMemo(() => {
      if (!content.trim()) return '';
      const parentSlash = workspaceDir
        ? workspaceDir.replace(/\\/g, '/')
        : '';
      return renderMarkdownToHtml(content, parentSlash, assetBaseUrl).html;
    }, [content, workspaceDir, assetBaseUrl]);

    // Gracefully hide broken <img> icons and show a neat inline note instead
    useEffect(() => {
      const root = hostRef.current;
      if (!root) return;
      const imgs = Array.from(root.querySelectorAll('img'));
      const cleanups: Array<() => void> = [];
      for (const img of imgs) {
        const onErr = () => {
          img.classList.add('dp-img-broken');
          const fig = img.closest('figure');
          if (fig && !fig.querySelector('.dp-img-fallback')) {
            const note = document.createElement('div');
            note.className =
              'dp-img-fallback text-[11px] opacity-65 py-1.5 px-2 font-mono';
            note.textContent = `🖼 图片暂不可预览：${img.alt || '本地图片'}`;
            fig.insertBefore(note, fig.firstChild);
          }
        };
        img.addEventListener('error', onErr);
        cleanups.push(() => img.removeEventListener('error', onErr));
      }
      return () => {
        cleanups.forEach((fn) => fn());
      };
    }, [html]);

    // Render Mermaid diagrams lazily with shared SVG cache
    useEffect(() => {
      const root = hostRef.current;
      if (!root || !html) return;
      const wrappers = Array.from(
        root.querySelectorAll<HTMLElement>('.dp-mermaid-wrapper[data-mermaid]')
      );
      if (wrappers.length === 0) return;

      const mermaidTheme = theme === 'dark' ? 'dark' : 'default';
      const uncached: HTMLElement[] = [];
      for (const box of wrappers) {
        const rawCode = decodeURIComponent(box.dataset.mermaid || '');
        const key = `${mermaidTheme}::${rawCode}`;
        const hit = agentMermaidCache.get(key);
        if (hit) {
          box.innerHTML = hit;
        } else if (rawCode.trim()) {
          uncached.push(box);
        }
      }
      if (uncached.length === 0) return;

      let cancelled = false;
      const timer = window.setTimeout(async () => {
        try {
          const { default: mermaid } = await import('mermaid');
          if (cancelled) return;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'loose',
            theme: mermaidTheme,
            fontFamily: '"Microsoft YaHei", "PingFang SC", sans-serif',
          });
          for (const box of uncached) {
            if (cancelled) break;
            const rawCode = decodeURIComponent(box.dataset.mermaid || '');
            const key = `${mermaidTheme}::${rawCode}`;
            try {
              agentMermaidSeq += 1;
              const { svg } = await mermaid.render(
                `dp-agent-mmd-${agentMermaidSeq}`,
                rawCode
              );
              agentMermaidCache.set(key, svg);
              if (!cancelled) box.innerHTML = svg;
            } catch {
              if (!cancelled) {
                box.innerHTML = `<pre class="text-xs opacity-75 whitespace-pre-wrap">${rawCode}</pre>`;
              }
            }
          }
        } catch {
          // ignore
        }
      }, 60);

      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [html, theme]);

    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        const target = e.target as HTMLElement | null;
        if (!target) return;

        // Copy code button inside .dp-code-card
        const copyBtn = target.closest(
          '.dp-copy-btn'
        ) as HTMLButtonElement | null;
        if (copyBtn) {
          e.preventDefault();
          const raw = copyBtn.getAttribute('data-copy-code');
          if (raw) {
            try {
              void navigator.clipboard?.writeText(decodeURIComponent(raw));
              const prev = copyBtn.textContent;
              copyBtn.textContent = '已复制 ✓';
              window.setTimeout(() => {
                copyBtn.textContent = prev || '复制代码';
              }, 1400);
            } catch {
              // ignore
            }
          }
          return;
        }

        // Clickable image -> open zoom lightbox
        const imgEl = target.closest(
          'img.dp-zoomable-img'
        ) as HTMLImageElement | null;
        if (imgEl && imgEl.src && !imgEl.classList.contains('dp-img-broken')) {
          e.preventDefault();
          onZoomImage?.(imgEl.src, imgEl.alt || '');
          return;
        }

        // Clickable local file link -> convert slash path to Windows path & open in workbench
        const localLink = target.closest(
          '[data-local-doc]'
        ) as HTMLElement | null;
        if (localLink) {
          e.preventDefault();
          const slashDoc = localLink.getAttribute('data-local-doc');
          if (slashDoc && onOpenLocalPath) {
            onOpenLocalPath(slashToWindowsPath(slashDoc));
          }
          return;
        }

        // External web link -> open in system browser when running in Tauri
        const extLink = target.closest('a.dp-link-ext') as HTMLAnchorElement | null;
        if (extLink && extLink.href && isTauriRuntime()) {
          e.preventDefault();
          void shellOpen(extLink.href).catch(() => {});
        }
      },
      [onOpenLocalPath, onZoomImage]
    );

    return (
      <div
        ref={hostRef}
        onClick={handleClick}
        className="dp-markdown-body dp-agent-prose"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }
);
AgentMarkdownBody.displayName = 'AgentMarkdownBody';

// ---------------------------------------------------------------------------
// Sub-component: Sleek Grouped Activity Drawer (Thinking + Tool Steps)
// ---------------------------------------------------------------------------

const SingleToolRow: React.FC<{ tool: AgentToolCall }> = React.memo(
  ({ tool }) => {
    const [detailOpen, setDetailOpen] = useState(false);
    const { verb, preview, rawDetail } = useMemo(
      () => formatToolPresentation(tool),
      [tool]
    );
    const hasDetail = rawDetail.trim().length > 0;

    return (
      <div
        className="rounded-lg border text-[11.5px] overflow-hidden transition"
        style={{
          backgroundColor: 'var(--dp-surface)',
          borderColor: 'var(--dp-border)',
        }}
      >
        <button
          type="button"
          onClick={() => hasDetail && setDetailOpen((v) => !v)}
          disabled={!hasDetail}
          className={`w-full px-2.5 py-1.5 flex items-center gap-2 text-left ${
            hasDetail ? 'hover:opacity-85 cursor-pointer' : 'cursor-default'
          }`}
        >
          {tool.status === 'running' ? (
            <Loader2 className="w-3 h-3 animate-spin text-sky-500 shrink-0" />
          ) : tool.status === 'failed' ? (
            <XCircle className="w-3 h-3 text-rose-500 shrink-0" />
          ) : (
            <CheckCircle2 className="w-3 h-3 text-emerald-500 shrink-0" />
          )}

          <span
            className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
            style={{
              backgroundColor: 'var(--dp-sidebar)',
              color: 'var(--dp-text-secondary)',
            }}
          >
            {verb}
          </span>

          <span
            className="truncate flex-1 font-mono text-[11px] opacity-85"
            title={tool.name + (tool.summary ? ` ${tool.summary}` : '')}
          >
            {preview}
          </span>

          {hasDetail &&
            (detailOpen ? (
              <ChevronDown className="w-3 h-3 opacity-55 shrink-0" />
            ) : (
              <ChevronRight className="w-3 h-3 opacity-55 shrink-0" />
            ))}
        </button>

        {detailOpen && hasDetail && (
          <pre
            className="px-2.5 py-2 border-t text-[10.5px] font-mono whitespace-pre-wrap break-all max-h-48 overflow-y-auto leading-relaxed"
            style={{
              borderColor: 'var(--dp-border)',
              backgroundColor: 'var(--dp-sidebar)',
              color: 'var(--dp-text-secondary)',
            }}
          >
            {rawDetail}
          </pre>
        )}
      </div>
    );
  }
);
SingleToolRow.displayName = 'SingleToolRow';

const AgentActivityDrawer: React.FC<{
  thinking?: string | null;
  toolCalls: AgentToolCall[];
  isStreaming: boolean;
}> = React.memo(({ thinking, toolCalls, isStreaming }) => {
  const [expanded, setExpanded] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);

  const hasThinking = Boolean(thinking && thinking.trim().length > 0);
  const hasTools = toolCalls.length > 0;
  if (!hasThinking && !hasTools) return null;

  const runningTool = toolCalls.find((t) => t.status === 'running');
  const failedCount = toolCalls.filter((t) => t.status === 'failed').length;

  const summaryParts: string[] = [];
  if (hasThinking) {
    summaryParts.push(
      isStreaming && !hasTools
        ? '正在深度思考...'
        : `思考 (${thinking!.length.toLocaleString()} 字)`
    );
  }
  if (hasTools) {
    if (runningTool) {
      const pres = formatToolPresentation(runningTool);
      summaryParts.push(`正在${pres.verb} · ${pres.preview}`);
    } else {
      summaryParts.push(
        failedCount > 0
          ? `执行了 ${toolCalls.length} 项操作 (${failedCount} 失败)`
          : `执行了 ${toolCalls.length} 项操作`
      );
    }
  }

  return (
    <div className="my-1">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="group inline-flex items-center gap-1.5 max-w-full px-2 py-1 rounded-lg text-[11.5px] transition hover:bg-black/5 dark:hover:bg-white/10"
        style={{ color: 'var(--dp-text-muted)' }}
      >
        {isStreaming && (runningTool || !hasTools) ? (
          <Loader2 className="w-3 h-3 animate-spin text-sky-500 shrink-0" />
        ) : hasThinking && !hasTools ? (
          <Brain className="w-3 h-3 text-violet-500/80 shrink-0" />
        ) : failedCount > 0 ? (
          <AlertTriangle className="w-3 h-3 text-amber-500 shrink-0" />
        ) : (
          <Sparkles className="w-3 h-3 text-emerald-500/85 shrink-0" />
        )}
        <span className="truncate font-medium">
          {summaryParts.join(' · ')}
        </span>
        {expanded ? (
          <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
        ) : (
          <ChevronRight className="w-3 h-3 opacity-60 shrink-0" />
        )}
      </button>

      {expanded && (
        <div
          className="mt-1.5 pl-2.5 ml-1.5 border-l-2 space-y-1.5"
          style={{ borderColor: 'var(--dp-border)' }}
        >
          {hasThinking && (
            <div
              className="rounded-lg border overflow-hidden text-[11.5px]"
              style={{
                backgroundColor: 'var(--dp-sidebar)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <button
                type="button"
                onClick={() => setThinkingOpen((v) => !v)}
                className="w-full px-2.5 py-1.5 flex items-center gap-1.5 text-left hover:opacity-90"
                style={{ color: 'var(--dp-text-secondary)' }}
              >
                <Brain className="w-3 h-3 text-violet-500 shrink-0" />
                <span className="font-medium">
                  思考过程（{thinking!.length.toLocaleString()} 字）
                </span>
                <span className="ml-auto opacity-60">
                  {thinkingOpen ? (
                    <ChevronDown className="w-3 h-3" />
                  ) : (
                    <ChevronRight className="w-3 h-3" />
                  )}
                </span>
              </button>
              {thinkingOpen && (
                <div
                  className="px-2.5 py-2 border-t whitespace-pre-wrap break-words text-[11.5px] leading-relaxed max-h-60 overflow-y-auto"
                  style={{
                    borderColor: 'var(--dp-border)',
                    color: 'var(--dp-text-secondary)',
                  }}
                >
                  {thinking}
                </div>
              )}
            </div>
          )}

          {hasTools && (
            <div className="space-y-1">
              {toolCalls.map((tc) => (
                <SingleToolRow key={tc.id} tool={tc} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
AgentActivityDrawer.displayName = 'AgentActivityDrawer';

// ---------------------------------------------------------------------------
// Main Component: Cursor / Antigravity-Style Right-Docked Native Agent Panel
// ---------------------------------------------------------------------------

export const AgentDockPanel: React.FC<AgentDockPanelProps> = ({
  open,
  width,
  onResizeWidth,
  onClose,
  workspaceDir,
  activeFilePath,
  activeFileName,
  assetBaseUrl,
  theme = 'light',
  onStreamingChange,
  onAgentFilesMaybeChanged,
  onOpenLocalPath,
}) => {
  const [providers, setProviders] = useState<AgentProviderInfo[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [activeProvider, setActiveProvider] =
    useState<AgentProvider>(loadSavedProvider);
  const [permissionMode, setPermissionMode] =
    useState<AgentPermissionMode>(loadSavedPermission);

  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [sessionSearch, setSessionSearch] = useState('');

  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [permMenuOpen, setPermMenuOpen] = useState(false);

  const [activeSession, setActiveSession] = useState<AgentSessionLoaded | null>(
    null
  );
  const [sessionLoading, setSessionLoading] = useState(false);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [models, setModels] = useState<AgentModelOption[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>(() =>
    loadSavedModel(loadSavedProvider())
  );

  const [draft, setDraft] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<
    Array<{ path: string; name: string }>
  >([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [syncPulse, setSyncPulse] = useState<{
    text: string;
    at: string;
  } | null>(null);
  const [contextUsage, setContextUsage] = useState<{
    used: number;
    size: number;
  } | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<
    AgentApprovalRequest[]
  >([]);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(
    null
  );
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const sessionMenuRef = useRef<HTMLDivElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const permMenuRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const syncPulseTimerRef = useRef<number | null>(null);

  // Refs for fresh access inside event listener
  const activeProviderRef = useRef<AgentProvider>(activeProvider);
  const activeSessionRef = useRef<AgentSessionLoaded | null>(activeSession);
  const isStreamingRef = useRef<boolean>(isStreaming);
  const isNewClaudeSessionRef = useRef<boolean>(false);
  const unnotifiedMutationsRef = useRef<boolean>(false);
  const mutatingToolIdsRef = useRef<Set<string>>(new Set());
  const onAgentFilesMaybeChangedRef = useRef(onAgentFilesMaybeChanged);

  useEffect(() => {
    activeProviderRef.current = activeProvider;
  }, [activeProvider]);

  useEffect(() => {
    activeSessionRef.current = activeSession;
  }, [activeSession]);

  useEffect(() => {
    isStreamingRef.current = isStreaming;
    onStreamingChange?.(isStreaming);
  }, [isStreaming, onStreamingChange]);

  useEffect(() => {
    onAgentFilesMaybeChangedRef.current = onAgentFilesMaybeChanged;
  }, [onAgentFilesMaybeChanged]);

  useEffect(() => {
    return () => {
      if (syncPulseTimerRef.current !== null) {
        window.clearTimeout(syncPulseTimerRef.current);
      }
    };
  }, []);

  const flashSyncPulse = useCallback((text: string) => {
    setSyncPulse({ text, at: formatClockTime(new Date()) });
    if (syncPulseTimerRef.current !== null) {
      window.clearTimeout(syncPulseTimerRef.current);
    }
    syncPulseTimerRef.current = window.setTimeout(() => {
      setSyncPulse(null);
    }, 5000);
  }, []);

  // Auto-scroll to bottom on new messages/deltas
  useEffect(() => {
    if (!open) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [open, messages, pendingApprovals]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!sessionMenuOpen && !modelMenuOpen && !permMenuOpen && !lightbox) {
      return;
    }
    const onDown = (e: MouseEvent) => {
      const node = e.target as Node;
      if (
        sessionMenuOpen &&
        sessionMenuRef.current &&
        !sessionMenuRef.current.contains(node)
      ) {
        setSessionMenuOpen(false);
      }
      if (
        modelMenuOpen &&
        modelMenuRef.current &&
        !modelMenuRef.current.contains(node)
      ) {
        setModelMenuOpen(false);
      }
      if (
        permMenuOpen &&
        permMenuRef.current &&
        !permMenuRef.current.contains(node)
      ) {
        setPermMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSessionMenuOpen(false);
        setModelMenuOpen(false);
        setPermMenuOpen(false);
        setLightbox(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [sessionMenuOpen, modelMenuOpen, permMenuOpen, lightbox]);

  // Auto-grow textarea cleanly between 2 and 6 lines
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(148, Math.max(48, el.scrollHeight))}px`;
  }, [draft, open]);

  const refreshProviders = useCallback(async () => {
    try {
      const list = await agentListProviders();
      setProviders(list);
      setProvidersLoaded(true);
      const curInfo = list.find((p) => p.provider === activeProviderRef.current);
      if (curInfo && !curInfo.available) {
        const fallback = list.find((p) => p.available);
        if (fallback) {
          setActiveProvider(fallback.provider);
        }
      }
    } catch (err) {
      setProvidersLoaded(true);
      setErrorText(String(err));
    }
  }, []);

  const refreshSessionsAndModels = useCallback(
    async (provider: AgentProvider, silent = false) => {
      if (!silent) setSessionsLoading(true);
      try {
        const [sessionList, modelList] = await Promise.all([
          agentListSessions(provider, 40).catch(() => [] as AgentSessionSummary[]),
          agentListModels(provider).catch(() => [] as AgentModelOption[]),
        ]);
        if (activeProviderRef.current !== provider) return;
        setSessions(sessionList);
        if (modelList.length > 0) {
          setModels((prev) =>
            modelList.length >= prev.length ? modelList : prev
          );
        }
      } finally {
        if (!silent && activeProviderRef.current === provider) {
          setSessionsLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!open) {
      void agentStopWatch().catch(() => {});
      return;
    }
    if (!providersLoaded) {
      void refreshProviders();
    }
  }, [open, providersLoaded, refreshProviders]);

  useEffect(() => {
    if (!open) return;
    try {
      localStorage.setItem(PROVIDER_STORAGE_KEY, activeProvider);
    } catch {
      // ignore
    }
    setErrorText(null);
    setSyncPulse(null);
    setContextUsage(null);
    setSelectedModel(loadSavedModel(activeProvider));
    void refreshSessionsAndModels(activeProvider);
  }, [open, activeProvider, refreshSessionsAndModels]);

  // Subscribe to Tauri real-time streaming & bidirectional sync events
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const handleEvent = (ev: AgentStreamEvent) => {
      if (disposed) return;

      if (ev.kind === 'sessions_changed') {
        if (ev.provider === activeProviderRef.current) {
          void refreshSessionsAndModels(ev.provider, true);
        }
        return;
      }

      if (ev.kind === 'approval_required') {
        setPendingApprovals((prev) => {
          if (prev.some((a) => a.requestId === ev.approval.requestId)) {
            return prev;
          }
          return [...prev, ev.approval];
        });
        return;
      }

      const curSession = activeSessionRef.current;

      if (ev.kind === 'session_synced') {
        if (
          curSession &&
          ev.provider === curSession.provider &&
          ev.sessionId === curSession.sessionId &&
          !isStreamingRef.current
        ) {
          setMessages(ev.messages);
          flashSyncPulse(`已从 ${ev.source} 实时同步最新对话`);
          onAgentFilesMaybeChangedRef.current?.();
        }
        return;
      }

      if (ev.kind === 'error') {
        if (
          !ev.sessionId ||
          (curSession && ev.sessionId === curSession.sessionId)
        ) {
          setErrorText(ev.message);
          setIsStreaming(false);
        }
        return;
      }

      if (
        !curSession ||
        ev.provider !== curSession.provider ||
        ev.sessionId !== curSession.sessionId
      ) {
        return;
      }

      switch (ev.kind) {
        case 'turn_started': {
          setIsStreaming(true);
          setErrorText(null);
          break;
        }
        case 'text_delta': {
          setMessages((prev) => {
            if (prev.length === 0 || prev[prev.length - 1].role !== 'assistant') {
              return [
                ...prev,
                {
                  id: `asst-${Date.now()}`,
                  role: 'assistant',
                  content: ev.delta,
                  thinking: null,
                  toolCalls: [],
                  timestamp: new Date().toISOString(),
                },
              ];
            }
            const next = [...prev];
            const last = next[next.length - 1];
            next[next.length - 1] = {
              ...last,
              content: last.content + ev.delta,
            };
            return next;
          });
          break;
        }
        case 'thought_delta': {
          setMessages((prev) => {
            if (prev.length === 0 || prev[prev.length - 1].role !== 'assistant') {
              return [
                ...prev,
                {
                  id: `asst-${Date.now()}`,
                  role: 'assistant',
                  content: '',
                  thinking: ev.delta,
                  toolCalls: [],
                  timestamp: new Date().toISOString(),
                },
              ];
            }
            const next = [...prev];
            const last = next[next.length - 1];
            next[next.length - 1] = {
              ...last,
              thinking: (last.thinking || '') + ev.delta,
            };
            return next;
          });
          break;
        }
        case 'tool_start': {
          const isMutatingTool =
            ev.tool.kind === 'edit' ||
            ev.tool.kind === 'command' ||
            /(write|edit|replace|patch|bash|powershell|cmd|run_command|filechange)/i.test(
              ev.tool.name || ''
            );
          if (isMutatingTool) {
            mutatingToolIdsRef.current.add(ev.tool.id);
            unnotifiedMutationsRef.current = true;
          }
          setMessages((prev) => {
            const next = [...prev];
            if (next.length === 0 || next[next.length - 1].role !== 'assistant') {
              next.push({
                id: `asst-${Date.now()}`,
                role: 'assistant',
                content: '',
                thinking: null,
                toolCalls: [ev.tool],
                timestamp: new Date().toISOString(),
              });
              return next;
            }
            const last = next[next.length - 1];
            const exists = last.toolCalls.some((t) => t.id === ev.tool.id);
            const updatedCalls = exists
              ? last.toolCalls.map((t) => (t.id === ev.tool.id ? ev.tool : t))
              : [...last.toolCalls, ev.tool];
            next[next.length - 1] = { ...last, toolCalls: updatedCalls };
            return next;
          });
          break;
        }
        case 'tool_update': {
          setMessages((prev) => {
            if (prev.length === 0) return prev;
            const next = [...prev];
            for (let i = next.length - 1; i >= 0; i--) {
              const msg = next[i];
              const idx = msg.toolCalls.findIndex((t) => t.id === ev.toolId);
              if (idx >= 0) {
                const updatedCalls = [...msg.toolCalls];
                const cur = updatedCalls[idx];
                const nextOutput =
                  ev.output != null
                    ? ev.output
                    : ev.outputDelta
                      ? `${cur.output || ''}${ev.outputDelta}`
                      : cur.output;
                updatedCalls[idx] = {
                  ...cur,
                  status: ev.status || cur.status,
                  summary: ev.summary ?? cur.summary,
                  output: nextOutput,
                };
                next[i] = { ...msg, toolCalls: updatedCalls };
                return next;
              }
            }
            return prev;
          });
          if (
            ev.status === 'completed' &&
            mutatingToolIdsRef.current.has(ev.toolId)
          ) {
            mutatingToolIdsRef.current.delete(ev.toolId);
            unnotifiedMutationsRef.current = false;
            onAgentFilesMaybeChangedRef.current?.();
          }
          break;
        }
        case 'session_updated': {
          if (ev.title) {
            setActiveSession((prev) =>
              prev && prev.sessionId === ev.sessionId
                ? { ...prev, title: ev.title! }
                : prev
            );
          }
          if (ev.usageUsed != null && ev.usageSize != null && ev.usageSize > 0) {
            setContextUsage({ used: ev.usageUsed, size: ev.usageSize });
          }
          break;
        }
        case 'turn_completed': {
          setIsStreaming(false);
          setPendingApprovals((prev) =>
            prev.filter((a) => a.sessionId !== ev.sessionId)
          );
          if (ev.error) {
            setErrorText(ev.error);
          }
          setMessages((prev) => {
            if (prev.length === 0) return prev;
            const last = prev[prev.length - 1];
            if (
              last.role === 'assistant' &&
              !last.content.trim() &&
              !last.thinking?.trim() &&
              last.toolCalls.length === 0
            ) {
              return prev.slice(0, -1);
            }
            return prev;
          });
          mutatingToolIdsRef.current.clear();
          if (unnotifiedMutationsRef.current) {
            unnotifiedMutationsRef.current = false;
            onAgentFilesMaybeChangedRef.current?.();
          }
          void refreshSessionsAndModels(ev.provider, true);
          break;
        }
      }
    };

    void onAgentStreamEvent(handleEvent).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [flashSyncPulse, open, refreshSessionsAndModels]);

  const handleSelectProvider = useCallback(
    (next: AgentProvider) => {
      if (next === activeProvider) return;
      if (isStreamingRef.current) {
        void agentCancelTurn().catch(() => {});
        setIsStreaming(false);
      }
      setActiveProvider(next);
      setActiveSession(null);
      setMessages([]);
      setModels([]);
      setSessionMenuOpen(false);
      setModelMenuOpen(false);
      setPermMenuOpen(false);
      setPendingApprovals([]);
      setErrorText(null);
      setSyncPulse(null);
      isNewClaudeSessionRef.current = false;
    },
    [activeProvider]
  );

  const handleLoadSession = useCallback(
    async (summary: AgentSessionSummary) => {
      setSessionMenuOpen(false);
      setSessionLoading(true);
      setErrorText(null);
      setSyncPulse(null);
      setContextUsage(null);
      setPendingApprovals([]);
      try {
        const loaded = await agentLoadSession({
          provider: summary.provider,
          sessionId: summary.id,
          cwd: summary.cwd || workspaceDir,
          permissionMode,
        });
        setActiveSession(loaded);
        setMessages(loaded.messages);
        if (loaded.models.length > 0) {
          setModels(loaded.models);
        }
        if (loaded.currentModel) {
          setSelectedModel(loaded.currentModel);
        }
        isNewClaudeSessionRef.current = false;
      } catch (err) {
        setErrorText(`加载会话失败：${String(err)}`);
      } finally {
        setSessionLoading(false);
      }
    },
    [permissionMode, workspaceDir]
  );

  const handleCreateSession = useCallback(
    async (
      providerOverride?: AgentProvider
    ): Promise<AgentSessionLoaded | null> => {
      const targetProvider = providerOverride ?? activeProvider;
      setSessionMenuOpen(false);
      setSessionLoading(true);
      setErrorText(null);
      setSyncPulse(null);
      setContextUsage(null);
      setPendingApprovals([]);
      try {
        const created = await agentCreateSession({
          provider: targetProvider,
          cwd: workspaceDir,
          model: selectedModel || null,
          permissionMode,
        });
        setActiveSession(created);
        setMessages([]);
        if (created.models.length > 0) {
          setModels(created.models);
        }
        if (created.currentModel) {
          setSelectedModel(created.currentModel);
        }
        isNewClaudeSessionRef.current = targetProvider === 'claude';
        void refreshSessionsAndModels(targetProvider, true);
        requestAnimationFrame(() => textareaRef.current?.focus());
        return created;
      } catch (err) {
        setErrorText(`创建新会话失败：${String(err)}`);
        return null;
      } finally {
        setSessionLoading(false);
      }
    },
    [
      activeProvider,
      permissionMode,
      refreshSessionsAndModels,
      selectedModel,
      workspaceDir,
    ]
  );

  const handleSend = useCallback(
    async (promptOverride?: string) => {
      const rawText = (promptOverride ?? draft).trim();
      if (!rawText || isStreaming) return;

      setErrorText(null);
      let session = activeSession;
      if (!session || session.provider !== activeProvider) {
        session = await handleCreateSession(activeProvider);
        if (!session) return;
      }

      let finalPrompt = rawText;
      if (attachedFiles.length > 0) {
        const refs = attachedFiles.map((f) => `- \`${f.path}\``).join('\n');
        finalPrompt = `[当前工作台引用文件]\n${refs}\n\n${rawText}`;
      }

      if (!promptOverride) {
        setDraft('');
      }
      setAttachedFiles([]);

      const nowIso = new Date().toISOString();
      const userMsg: AgentMessage = {
        id: `user-${Date.now()}`,
        role: 'user',
        content: finalPrompt,
        thinking: null,
        toolCalls: [],
        timestamp: nowIso,
      };
      const streamingPlaceholder: AgentMessage = {
        id: `asst-${Date.now() + 1}`,
        role: 'assistant',
        content: '',
        thinking: null,
        toolCalls: [],
        timestamp: nowIso,
      };

      setMessages((prev) => [...prev, userMsg, streamingPlaceholder]);
      setIsStreaming(true);
      unnotifiedMutationsRef.current = false;
      mutatingToolIdsRef.current.clear();

      const isNewClaude =
        session.provider === 'claude' && isNewClaudeSessionRef.current;
      if (isNewClaude) {
        isNewClaudeSessionRef.current = false;
      }

      try {
        await agentSendPrompt({
          provider: session.provider,
          sessionId: session.sessionId,
          prompt: finalPrompt,
          cwd: session.cwd || workspaceDir,
          model: selectedModel || session.currentModel || null,
          permissionMode,
          isNewClaudeSession: isNewClaude,
        });
      } catch (err) {
        setIsStreaming(false);
        setErrorText(`发送失败：${String(err)}`);
        setMessages((prev) => {
          if (
            prev.length > 0 &&
            prev[prev.length - 1].id === streamingPlaceholder.id &&
            !prev[prev.length - 1].content
          ) {
            return prev.slice(0, -1);
          }
          return prev;
        });
      }
    },
    [
      activeProvider,
      activeSession,
      attachedFiles,
      draft,
      handleCreateSession,
      isStreaming,
      permissionMode,
      selectedModel,
      workspaceDir,
    ]
  );

  const handleCancel = useCallback(async () => {
    try {
      await agentCancelTurn();
    } catch (err) {
      setErrorText(String(err));
    } finally {
      setIsStreaming(false);
    }
  }, []);

  const handleApprovalDecision = useCallback(
    async (requestId: string, approved: boolean) => {
      setPendingApprovals((prev) =>
        prev.filter((a) => a.requestId !== requestId)
      );
      try {
        await agentRespondApproval(requestId, approved);
      } catch (err) {
        setErrorText(`审批响应失败：${String(err)}`);
      }
    },
    []
  );

  const handleManualSync = useCallback(async () => {
    await refreshSessionsAndModels(activeProvider);
    if (activeSession && !isStreaming) {
      try {
        const reloaded = await agentLoadSession({
          provider: activeSession.provider,
          sessionId: activeSession.sessionId,
          cwd: activeSession.cwd || workspaceDir,
          permissionMode,
        });
        setActiveSession(reloaded);
        setMessages(reloaded.messages);
        flashSyncPulse(
          `已手动同步 ${PROVIDER_META[activeSession.provider].shortLabel}`
        );
      } catch (err) {
        setErrorText(`同步失败：${String(err)}`);
      }
    }
  }, [
    activeProvider,
    activeSession,
    flashSyncPulse,
    isStreaming,
    permissionMode,
    refreshSessionsAndModels,
    workspaceDir,
  ]);

  const handleAttachActiveFile = useCallback(() => {
    if (!activeFilePath || !activeFileName) return;
    setAttachedFiles((prev) => {
      if (prev.some((f) => pathsEqual(f.path, activeFilePath))) return prev;
      return [...prev, { path: activeFilePath, name: activeFileName }];
    });
    textareaRef.current?.focus();
  }, [activeFileName, activeFilePath]);

  const startWidthResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = width;
      const onMove = (ev: MouseEvent) => {
        const delta = startX - ev.clientX;
        const clamped = Math.min(780, Math.max(360, startWidth + delta));
        onResizeWidth(clamped);
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [onResizeWidth, width]
  );

  const currentProviderInfo = useMemo(
    () => providers.find((p) => p.provider === activeProvider) || null,
    [activeProvider, providers]
  );

  const sortedFilteredSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    const list = q
      ? sessions.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            (s.cwd || '').toLowerCase().includes(q) ||
            s.id.toLowerCase().includes(q)
        )
      : sessions;
    if (!workspaceDir) return list;
    return [...list].sort((a, b) => {
      const aMatch = a.cwd && pathsEqual(workspaceDir, a.cwd) ? 1 : 0;
      const bMatch = b.cwd && pathsEqual(workspaceDir, b.cwd) ? 1 : 0;
      return bMatch - aMatch;
    });
  }, [sessionSearch, sessions, workspaceDir]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.description || '').toLowerCase().includes(q)
    );
  }, [modelSearch, models]);

  const activeModelDisplay = useMemo(() => {
    if (!selectedModel) return '默认模型';
    const hit = models.find((m) => m.id === selectedModel);
    return hit ? hit.name : selectedModel;
  }, [models, selectedModel]);

  const activePermOption = useMemo(
    () =>
      PERMISSION_OPTIONS.find((o) => o.value === permissionMode) ||
      PERMISSION_OPTIONS[0],
    [permissionMode]
  );

  const isActiveFileAttached = Boolean(
    activeFilePath &&
      attachedFiles.some((f) => pathsEqual(f.path, activeFilePath))
  );

  if (!open) return null;

  const providerMeta = PROVIDER_META[activeProvider];
  const canSend =
    draft.trim().length > 0 &&
    !isStreaming &&
    !sessionLoading &&
    (currentProviderInfo ? currentProviderInfo.available : isTauriRuntime());

  const contextPct =
    contextUsage && contextUsage.size > 0
      ? Math.min(100, Math.round((contextUsage.used / contextUsage.size) * 100))
      : null;

  return (
    <aside
      data-agent-dock-panel="true"
      aria-label="AI Agent 对话面板"
      style={{
        width: `${width}px`,
        backgroundColor: 'var(--dp-surface)',
        borderColor: 'var(--dp-border)',
        color: 'var(--dp-text)',
      }}
      className="h-full shrink-0 border-l flex flex-col relative select-text overflow-hidden z-20"
    >
      {/* Left draggable resize handle */}
      <div
        onMouseDown={startWidthResize}
        onDoubleClick={() => onResizeWidth(460)}
        title="左右拖拽调整 Agent 面板宽度，双击恢复默认宽度"
        className="absolute left-0 top-0 bottom-0 w-1.5 -ml-0.5 cursor-col-resize hover:bg-blue-500/35 transition z-30"
      />

      {/* Row 1: Sleek Segmented Provider Tabs + Minimal Utility Icons */}
      <div
        className="h-10 px-3 border-b flex items-center justify-between gap-2 shrink-0 select-none"
        style={{
          backgroundColor: 'var(--dp-surface)',
          borderColor: 'var(--dp-border)',
        }}
      >
        <div
          className="inline-flex items-center rounded-lg p-0.5 gap-0.5"
          style={{ backgroundColor: 'var(--dp-sidebar)' }}
        >
          {PROVIDER_ORDER.map((prov) => {
            const info = providers.find((p) => p.provider === prov);
            const active = activeProvider === prov;
            const available = info ? info.available : true;
            const meta = PROVIDER_META[prov];
            return (
              <button
                key={prov}
                type="button"
                data-agent-provider={prov}
                onClick={() => handleSelectProvider(prov)}
                title={
                  info
                    ? `${meta.fullLabel}${
                        info.available
                          ? info.desktopRunning
                            ? ' · 桌面端运行中'
                            : ' · 已就绪'
                          : ' · 未检测到本地客户端'
                      }\n${info.syncNote}`
                    : meta.fullLabel
                }
                className={`px-2.5 py-1 rounded-md text-[11.5px] font-semibold transition flex items-center gap-1.5 ${
                  active ? 'shadow-sm' : 'opacity-70 hover:opacity-100'
                } ${!available ? 'opacity-40' : ''}`}
                style={{
                  backgroundColor: active ? 'var(--dp-elevated)' : 'transparent',
                  color: active ? 'var(--dp-text)' : 'var(--dp-text-secondary)',
                }}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    !available
                      ? 'bg-slate-400'
                      : info?.desktopRunning
                        ? 'bg-emerald-500'
                        : 'bg-sky-500'
                  }`}
                />
                <span>{meta.shortLabel}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => void handleCreateSession()}
            disabled={sessionLoading || isStreaming}
            title="新建本地共享对话"
            aria-label="新建对话"
            className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition disabled:opacity-40"
            style={{ color: 'var(--dp-text-secondary)' }}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void handleManualSync()}
            disabled={sessionsLoading || isStreaming}
            title="立即与本地客户端双向同步"
            aria-label="立即同步"
            className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition disabled:opacity-40"
            style={{ color: 'var(--dp-text-secondary)' }}
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${sessionsLoading ? 'animate-spin' : ''}`}
            />
          </button>
          <button
            type="button"
            onClick={() =>
              void agentOpenInExternalClient({
                provider: activeProvider,
                sessionId: activeSession?.sessionId ?? null,
                cwd: activeSession?.cwd ?? workspaceDir,
              }).catch((err) => setErrorText(String(err)))
            }
            title={`在本地 ${providerMeta.shortLabel} 客户端中打开此会话`}
            aria-label="在原客户端打开"
            className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition"
            style={{ color: 'var(--dp-text-secondary)' }}
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="收起 Agent 面板 (Ctrl+I)"
            aria-label="关闭 Agent 面板"
            className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition"
            style={{ color: 'var(--dp-text-secondary)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Row 2: Slim Borderless Session Selector + Subtle Inline Live-Sync Pulse */}
      <div
        className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0 select-none relative"
        style={{
          backgroundColor: 'var(--dp-bg)',
          borderColor: 'var(--dp-border)',
        }}
      >
        <div ref={sessionMenuRef} className="relative flex-1 min-w-0">
          <button
            type="button"
            data-agent-session-picker="true"
            onClick={() => setSessionMenuOpen((v) => !v)}
            className="max-w-full px-1.5 py-1 -ml-1.5 rounded-lg text-left text-xs flex items-center gap-1.5 hover:bg-black/5 dark:hover:bg-white/10 transition"
            style={{ color: 'var(--dp-text)' }}
          >
            <History className="w-3.5 h-3.5 opacity-55 shrink-0" />
            <span className="truncate font-medium">
              {sessionLoading
                ? '正在同步本地会话...'
                : activeSession
                  ? activeSession.title
                  : `选择已有 ${providerMeta.shortLabel} 会话或直接提问`}
            </span>
            <ChevronDown className="w-3 h-3 opacity-50 shrink-0" />
          </button>

          {sessionMenuOpen && (
            <div
              className="absolute left-0 top-full mt-1.5 w-[340px] max-w-[calc(100vw-48px)] rounded-xl border shadow-2xl z-50 overflow-hidden flex flex-col max-h-96"
              style={{
                backgroundColor: 'var(--dp-elevated)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text)',
              }}
            >
              <div
                className="p-2 border-b flex items-center gap-1.5"
                style={{ borderColor: 'var(--dp-border)' }}
              >
                <Search className="w-3.5 h-3.5 opacity-55 shrink-0" />
                <input
                  type="text"
                  value={sessionSearch}
                  onChange={(e) => setSessionSearch(e.target.value)}
                  placeholder={`搜索 ${providerMeta.shortLabel} 本地会话...`}
                  autoFocus
                  className="w-full bg-transparent text-xs outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleCreateSession()}
                  className="px-2 py-1 rounded-md text-[11px] font-semibold bg-blue-600 text-white hover:bg-blue-700 shrink-0 flex items-center gap-1"
                >
                  <Plus className="w-3 h-3" />
                  <span>新对话</span>
                </button>
              </div>
              <div className="overflow-y-auto p-1.5 space-y-0.5">
                {sessionsLoading && sessions.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs opacity-60 flex items-center justify-center gap-1.5">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>正在读取本地会话...</span>
                  </div>
                ) : sortedFilteredSessions.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs opacity-60">
                    暂无匹配的本地会话，可直接开始新对话
                  </div>
                ) : (
                  sortedFilteredSessions.map((s) => {
                    const isCurrent = activeSession?.sessionId === s.id;
                    const matchesWs =
                      Boolean(workspaceDir && s.cwd) &&
                      pathsEqual(workspaceDir!, s.cwd!);
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => void handleLoadSession(s)}
                        className="w-full px-2.5 py-2 rounded-lg text-left transition flex items-start gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                        style={{
                          backgroundColor: isCurrent
                            ? 'var(--dp-accent-soft)'
                            : undefined,
                        }}
                      >
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="text-xs font-medium truncate"
                              style={{
                                color: isCurrent
                                  ? 'var(--dp-accent)'
                                  : 'var(--dp-text)',
                              }}
                            >
                              {s.title}
                            </span>
                            {matchesWs && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 shrink-0">
                                当前项目
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] opacity-55 flex items-center gap-2 mt-0.5 truncate">
                            {s.cwd && (
                              <span className="truncate font-mono">
                                {getPathBasename(s.cwd)}
                              </span>
                            )}
                            {s.updatedAt && (
                              <span className="shrink-0 ml-auto">
                                {formatRelativeTime(s.updatedAt)}
                              </span>
                            )}
                          </div>
                        </div>
                        {isCurrent && (
                          <Check className="w-3.5 h-3.5 shrink-0 mt-0.5 text-blue-500" />
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Quiet inline bidirectional live-sync indicator (flashes text briefly on sync) */}
        <div
          data-agent-sync-status="true"
          title={
            syncPulse
              ? `${syncPulse.text} (${syncPulse.at})`
              : currentProviderInfo?.syncNote || providerMeta.hint
          }
          className="inline-flex items-center gap-1.5 text-[11px] shrink-0"
          style={{
            color: syncPulse ? '#10b981' : 'var(--dp-text-muted)',
          }}
        >
          {currentProviderInfo?.available !== false && (
            <span className="cv-live-dot shrink-0" aria-hidden="true" />
          )}
          <span className="truncate max-w-[160px] font-medium">
            {syncPulse ? `${syncPulse.text}` : '实时同步'}
          </span>
        </div>
      </div>

      {/* Error Banner (only when needed) */}
      {errorText && (
        <div
          role="alert"
          className="px-3 py-2 border-b text-xs flex items-start gap-2 bg-rose-500/10 text-rose-700 dark:text-rose-300 shrink-0"
          style={{ borderColor: 'var(--dp-border)' }}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="flex-1 break-all leading-relaxed">{errorText}</span>
          <button
            type="button"
            onClick={() => setErrorText(null)}
            className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 shrink-0"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Main Chat Timeline */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4 min-h-0">
        {currentProviderInfo && !currentProviderInfo.available ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 gap-2.5 opacity-80">
            <Bot className="w-9 h-9 opacity-40" />
            <div className="text-sm font-semibold">
              未检测到本地 {providerMeta.shortLabel} 客户端
            </div>
            <p className="text-xs leading-relaxed opacity-70">
              {currentProviderInfo.syncNote}
            </p>
            <button
              type="button"
              onClick={() => void refreshProviders()}
              className="mt-1 px-3 py-1.5 rounded-lg text-xs font-medium border hover:opacity-85 transition"
              style={{ borderColor: 'var(--dp-border-strong)' }}
            >
              重新检测本地客户端
            </button>
          </div>
        ) : sessionLoading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2.5 opacity-70 text-xs">
            <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
            <span>正在与本地 {providerMeta.shortLabel} 同步会话记录...</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="h-full flex flex-col justify-between py-2">
            <div className="space-y-4 mt-2">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <div
                    className="w-7 h-7 rounded-lg flex items-center justify-center"
                    style={{
                      backgroundColor: 'var(--dp-accent-soft)',
                      color: 'var(--dp-accent)',
                    }}
                  >
                    <Bot className="w-4 h-4" />
                  </div>
                  <div className="text-sm font-semibold">
                    {providerMeta.fullLabel} 协作空间
                  </div>
                </div>
                <p
                  className="text-xs leading-relaxed"
                  style={{ color: 'var(--dp-text-secondary)' }}
                >
                  与本机 {providerMeta.shortLabel} 共享原生会话；无论在 PrismStudio 还是原桌面客户端发消息，都会双向实时同步。
                </p>
              </div>

              {/* Recent sessions quick resume */}
              {sessions.length > 0 && !activeSession && (
                <div className="space-y-1.5">
                  <div
                    className="text-[11px] font-semibold uppercase tracking-wide flex items-center gap-1.5"
                    style={{ color: 'var(--dp-text-muted)' }}
                  >
                    <History className="w-3 h-3" />
                    <span>接续最近对话</span>
                  </div>
                  <div className="space-y-1">
                    {sortedFilteredSessions.slice(0, 4).map((s) => {
                      const matchesWs =
                        Boolean(workspaceDir && s.cwd) &&
                        pathsEqual(workspaceDir!, s.cwd!);
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => void handleLoadSession(s)}
                          className="w-full px-3 py-2 rounded-xl border text-left transition hover:border-blue-500/45 flex items-center gap-2"
                          style={{
                            backgroundColor: 'var(--dp-bg)',
                            borderColor: 'var(--dp-border)',
                          }}
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-medium truncate">
                                {s.title}
                              </span>
                              {matchesWs && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 shrink-0">
                                  当前目录
                                </span>
                              )}
                            </div>
                            {s.cwd && (
                              <div className="text-[11px] opacity-55 font-mono truncate mt-0.5">
                                {getPathBasename(s.cwd)}
                              </div>
                            )}
                          </div>
                          <span className="text-[11px] opacity-50 shrink-0">
                            {formatRelativeTime(s.updatedAt)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Quick starter prompts */}
              <div className="space-y-1.5">
                <div
                  className="text-[11px] font-semibold uppercase tracking-wide"
                  style={{ color: 'var(--dp-text-muted)' }}
                >
                  快捷指令
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_PROMPTS.map((qp) => (
                    <button
                      key={qp.label}
                      type="button"
                      onClick={() => {
                        if (
                          qp.label === '解读当前文件' &&
                          activeFilePath &&
                          activeFileName &&
                          !isActiveFileAttached
                        ) {
                          setAttachedFiles((prev) => [
                            ...prev,
                            { path: activeFilePath, name: activeFileName },
                          ]);
                        }
                        setDraft(qp.text);
                        textareaRef.current?.focus();
                      }}
                      className="px-2.5 py-1 rounded-full border text-xs hover:border-blue-500/50 transition"
                      style={{
                        backgroundColor: 'var(--dp-bg)',
                        borderColor: 'var(--dp-border)',
                        color: 'var(--dp-text-secondary)',
                      }}
                    >
                      {qp.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <>
            {messages.map((msg, idx) => {
              const isUser = msg.role === 'user';
              const prevRole = idx > 0 ? messages[idx - 1].role : null;
              const isLastStreaming =
                isStreaming && !isUser && idx === messages.length - 1;

              if (isUser) {
                return (
                  <div
                    key={msg.id}
                    data-agent-message-role="user"
                    className="group relative"
                  >
                    <div
                      className="rounded-xl border px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap break-words"
                      style={{
                        backgroundColor: 'var(--dp-sidebar)',
                        borderColor: 'var(--dp-border)',
                        color: 'var(--dp-text)',
                      }}
                    >
                      {msg.content}
                    </div>
                    <button
                      type="button"
                      title="复制提问"
                      onClick={() => {
                        void navigator.clipboard?.writeText(msg.content);
                        setCopiedMsgId(msg.id);
                        window.setTimeout(() => setCopiedMsgId(null), 1200);
                      }}
                      className="opacity-0 group-hover:opacity-100 transition absolute right-2 top-2 p-1 rounded-md border"
                      style={{
                        backgroundColor: 'var(--dp-elevated)',
                        borderColor: 'var(--dp-border)',
                        color: 'var(--dp-text-muted)',
                      }}
                    >
                      {copiedMsgId === msg.id ? (
                        <Check className="w-3 h-3 text-emerald-500" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                  </div>
                );
              }

              const showHeader = prevRole !== 'assistant';

              return (
                <div
                  key={msg.id}
                  data-agent-message-role="assistant"
                  className="space-y-1.5"
                >
                  {showHeader && (
                    <div className="flex items-center gap-1.5 text-[11px] select-none">
                      <Bot className={`w-3.5 h-3.5 ${providerMeta.dotColor}`} />
                      <span
                        className="font-semibold"
                        style={{ color: 'var(--dp-text-secondary)' }}
                      >
                        {providerMeta.shortLabel}
                      </span>
                      {isLastStreaming && (
                        <span className="inline-flex items-center gap-1 text-blue-500 font-medium">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>生成中</span>
                        </span>
                      )}
                    </div>
                  )}

                  <AgentActivityDrawer
                    thinking={msg.thinking}
                    toolCalls={msg.toolCalls}
                    isStreaming={isLastStreaming}
                  />

                  {msg.content ? (
                    <AgentMarkdownBody
                      content={msg.content}
                      workspaceDir={activeSession?.cwd || workspaceDir}
                      assetBaseUrl={assetBaseUrl}
                      theme={theme}
                      onOpenLocalPath={onOpenLocalPath}
                      onZoomImage={(src, alt) => setLightbox({ src, alt })}
                    />
                  ) : isLastStreaming &&
                    msg.toolCalls.length === 0 &&
                    !msg.thinking ? (
                    <div
                      className="flex items-center gap-2 text-xs py-1"
                      style={{ color: 'var(--dp-text-muted)' }}
                    >
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500" />
                      <span>
                        正在等待本地 {providerMeta.shortLabel} 响应...
                      </span>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </>
        )}

        {/* Interactive Approval Cards */}
        {pendingApprovals.map((req) => (
          <div
            key={req.requestId}
            data-agent-approval={req.requestId}
            className="rounded-xl border border-amber-500/45 bg-amber-500/8 p-3 space-y-2.5"
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span className="truncate">{req.title}</span>
            </div>
            {req.detail && (
              <pre
                className="text-[11px] font-mono whitespace-pre-wrap break-all p-2.5 rounded-lg border max-h-36 overflow-y-auto"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border)',
                }}
              >
                {req.detail}
              </pre>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => void handleApprovalDecision(req.requestId, false)}
                className="px-3 py-1 rounded-lg text-xs font-medium border border-rose-500/40 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 transition"
              >
                拒绝
              </button>
              <button
                type="button"
                onClick={() => void handleApprovalDecision(req.requestId, true)}
                className="px-3 py-1 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 transition flex items-center gap-1"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>允许执行</span>
              </button>
            </div>
          </div>
        ))}

        <div ref={messagesEndRef} />
      </div>

      {/* Floating Cursor / Antigravity-Style Unified Composer */}
      <div className="px-3 pb-3 pt-1.5 shrink-0">
        <div
          className="rounded-2xl border shadow-sm focus-within:ring-2 focus-within:ring-blue-500/30 focus-within:border-blue-500/50 transition flex flex-col"
          style={{
            backgroundColor: 'var(--dp-elevated)',
            borderColor: 'var(--dp-border-strong)',
          }}
        >
          {/* Context Chips inside Composer Top */}
          <div className="px-3 pt-2.5 flex items-center flex-wrap gap-1.5 text-[11px]">
            <span
              title={activeSession?.cwd || workspaceDir || '默认工作目录'}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-mono max-w-[165px] truncate"
              style={{
                backgroundColor: 'var(--dp-sidebar)',
                color: 'var(--dp-text-secondary)',
              }}
            >
              <FolderGit2 className="w-3 h-3 shrink-0 opacity-70" />
              <span className="truncate">
                {getPathBasename(activeSession?.cwd || workspaceDir || '') ||
                  '默认目录'}
              </span>
            </span>

            {activeFilePath && activeFileName && !isActiveFileAttached && (
              <button
                type="button"
                onClick={handleAttachActiveFile}
                title={`将当前打开的文件路径注入到对话上下文：${activeFilePath}`}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition hover:opacity-85 max-w-[190px]"
                style={{
                  backgroundColor: 'var(--dp-accent-soft)',
                  color: 'var(--dp-accent)',
                }}
              >
                <AtSign className="w-3 h-3 shrink-0" />
                <span className="truncate font-medium">
                  引用 {activeFileName}
                </span>
              </button>
            )}

            {attachedFiles.map((f) => (
              <span
                key={f.path}
                title={f.path}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-blue-500/35 bg-blue-500/10 text-blue-700 dark:text-blue-300 max-w-[190px]"
              >
                <FileCode2 className="w-3 h-3 shrink-0" />
                <span className="truncate">{f.name}</span>
                <button
                  type="button"
                  aria-label={`移除引用 ${f.name}`}
                  onClick={() =>
                    setAttachedFiles((prev) =>
                      prev.filter((item) => !pathsEqual(item.path, f.path))
                    )
                  }
                  className="hover:opacity-70"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </span>
            ))}
          </div>

          {/* Input Textarea */}
          <div className="px-3 pt-1.5 pb-1">
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              rows={2}
              placeholder={`向本地 ${providerMeta.shortLabel} 提问或布置任务...`}
              className="w-full resize-none bg-transparent text-[13px] leading-relaxed outline-none"
              style={{ color: 'var(--dp-text)' }}
            />
          </div>

          {/* Composer Footer: Custom Model & Permission Popovers + Context % + Circular Send */}
          <div className="px-2.5 pb-2 pt-1 flex items-center justify-between gap-1.5 select-none">
            <div className="flex items-center gap-1 min-w-0 flex-1">
              {/* Custom Model Popover Button */}
              <div ref={modelMenuRef} className="relative min-w-0">
                <button
                  type="button"
                  aria-label="选择 Agent 模型"
                  disabled={isStreaming}
                  onClick={() => {
                    setPermMenuOpen(false);
                    setModelSearch('');
                    setModelMenuOpen((v) => !v);
                  }}
                  className="max-w-[180px] px-2 py-1 rounded-lg text-[11.5px] font-medium flex items-center gap-1 hover:bg-black/5 dark:hover:bg-white/10 transition disabled:opacity-50"
                  style={{ color: 'var(--dp-text-secondary)' }}
                >
                  <span className="truncate">{activeModelDisplay}</span>
                  <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
                </button>

                {modelMenuOpen && (
                  <div
                    className="absolute left-0 bottom-full mb-2 w-72 max-h-72 rounded-xl border shadow-2xl z-50 overflow-hidden flex flex-col"
                    style={{
                      backgroundColor: 'var(--dp-elevated)',
                      borderColor: 'var(--dp-border-strong)',
                      color: 'var(--dp-text)',
                    }}
                  >
                    {models.length > 6 && (
                      <div
                        className="p-2 border-b flex items-center gap-1.5"
                        style={{ borderColor: 'var(--dp-border)' }}
                      >
                        <Search className="w-3.5 h-3.5 opacity-55 shrink-0" />
                        <input
                          type="text"
                          value={modelSearch}
                          onChange={(e) => setModelSearch(e.target.value)}
                          placeholder="筛选模型..."
                          autoFocus
                          className="w-full bg-transparent text-xs outline-none"
                        />
                      </div>
                    )}
                    <div className="overflow-y-auto p-1 space-y-0.5">
                      {filteredModels.length === 0 ? (
                        <div className="px-3 py-4 text-center text-xs opacity-60">
                          {models.length === 0
                            ? '当前跟随客户端默认模型'
                            : '未找到匹配模型'}
                        </div>
                      ) : (
                        filteredModels.map((m) => {
                          const isSel = selectedModel === m.id;
                          return (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() => {
                                setSelectedModel(m.id);
                                saveModel(activeProvider, m.id);
                                setModelMenuOpen(false);
                              }}
                              className="w-full px-2.5 py-1.5 rounded-lg text-left transition flex items-start gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                              style={{
                                backgroundColor: isSel
                                  ? 'var(--dp-accent-soft)'
                                  : undefined,
                              }}
                            >
                              <div className="flex-1 min-w-0">
                                <div
                                  className="text-xs font-medium truncate"
                                  style={{
                                    color: isSel
                                      ? 'var(--dp-accent)'
                                      : 'var(--dp-text)',
                                  }}
                                >
                                  {m.name}
                                </div>
                                {m.description && (
                                  <div className="text-[10.5px] opacity-55 truncate mt-0.5">
                                    {m.description}
                                  </div>
                                )}
                              </div>
                              {isSel && (
                                <Check className="w-3.5 h-3.5 text-blue-500 shrink-0 mt-0.5" />
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Custom Permission Popover Button */}
              <div ref={permMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  aria-label="选择执行权限模式"
                  disabled={isStreaming}
                  onClick={() => {
                    setModelMenuOpen(false);
                    setPermMenuOpen((v) => !v);
                  }}
                  title={activePermOption.desc}
                  className="px-2 py-1 rounded-lg text-[11.5px] font-medium flex items-center gap-1 hover:bg-black/5 dark:hover:bg-white/10 transition disabled:opacity-50"
                  style={{ color: 'var(--dp-text-secondary)' }}
                >
                  <SlidersHorizontal className="w-3 h-3 opacity-65 shrink-0" />
                  <span>{activePermOption.shortLabel}</span>
                </button>

                {permMenuOpen && (
                  <div
                    className="absolute left-0 bottom-full mb-2 w-64 rounded-xl border shadow-2xl z-50 p-1 space-y-0.5"
                    style={{
                      backgroundColor: 'var(--dp-elevated)',
                      borderColor: 'var(--dp-border-strong)',
                      color: 'var(--dp-text)',
                    }}
                  >
                    {PERMISSION_OPTIONS.map((opt) => {
                      const isSel = opt.value === permissionMode;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            setPermissionMode(opt.value);
                            try {
                              localStorage.setItem(
                                PERMISSION_STORAGE_KEY,
                                opt.value
                              );
                            } catch {
                              // ignore
                            }
                            setPermMenuOpen(false);
                          }}
                          className="w-full px-2.5 py-2 rounded-lg text-left transition flex items-start gap-2 hover:bg-black/5 dark:hover:bg-white/10"
                          style={{
                            backgroundColor: isSel
                              ? 'var(--dp-accent-soft)'
                              : undefined,
                          }}
                        >
                          <div className="flex-1 min-w-0">
                            <div
                              className="text-xs font-semibold"
                              style={{
                                color: isSel
                                  ? 'var(--dp-accent)'
                                  : 'var(--dp-text)',
                              }}
                            >
                              {opt.label}
                            </div>
                            <div className="text-[11px] opacity-60 leading-snug mt-0.5">
                              {opt.desc}
                            </div>
                          </div>
                          {isSel && (
                            <Check className="w-3.5 h-3.5 text-blue-500 shrink-0 mt-0.5" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Right: Context % pill + Circular Send / Stop */}
            <div className="flex items-center gap-2 shrink-0">
              {contextPct !== null && (
                <span
                  title={`上下文占用：${contextUsage!.used.toLocaleString()} / ${contextUsage!.size.toLocaleString()} tokens`}
                  className="px-1.5 py-0.5 rounded-md text-[10.5px] font-mono"
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    color:
                      contextPct > 80
                        ? '#f59e0b'
                        : 'var(--dp-text-muted)',
                  }}
                >
                  {contextPct}%
                </span>
              )}

              {isStreaming ? (
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  title="停止生成"
                  aria-label="停止"
                  className="w-7 h-7 rounded-full bg-rose-600 text-white hover:bg-rose-700 transition flex items-center justify-center shadow-sm"
                >
                  <Square className="w-3 h-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={!canSend}
                  title="发送消息 (Enter)"
                  aria-label="发送"
                  className="w-7 h-7 rounded-full bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-35 transition flex items-center justify-center shadow-sm"
                >
                  <ArrowUp className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Image Zoom Lightbox Modal */}
      {lightbox && (
        <div
          onClick={() => setLightbox(null)}
          className="fixed inset-0 z-[160] bg-slate-950/85 backdrop-blur-sm flex flex-col items-center justify-center p-6 cursor-zoom-out"
        >
          <div className="max-w-[92vw] max-h-[86vh] flex flex-col items-center gap-3">
            <img
              src={lightbox.src}
              alt={lightbox.alt}
              onClick={(e) => e.stopPropagation()}
              className="max-w-full max-h-[80vh] object-contain rounded-xl shadow-2xl bg-white cursor-default"
            />
            {lightbox.alt && (
              <div className="text-xs text-slate-200 flex items-center gap-1.5">
                <ZoomIn className="w-3.5 h-3.5 opacity-70" />
                <span>{lightbox.alt}</span>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setLightbox(null)}
            aria-label="关闭大图预览"
            className="fixed top-5 right-5 p-2 rounded-full bg-white/10 text-white hover:bg-white/20 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      )}
    </aside>
  );
};
