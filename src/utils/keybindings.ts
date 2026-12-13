/**
 * Centralized keyboard shortcut registry, live event matcher, conflict detector,
 * and cross-component persistence for PrismStudio.
 */

export type ShortcutCategory = 'global' | 'workbench' | 'files' | 'reading';

export type ShortcutActionId =
  | 'open-settings'
  | 'open-sessions-search'
  | 'toggle-quick-launch'
  | 'reset-ui-zoom'
  | 'quick-open-files'
  | 'command-palette'
  | 'fulltext-search'
  | 'toggle-ai-sidebar'
  | 'toggle-agent-panel'
  | 'toggle-sidebar'
  | 'toggle-split'
  | 'toggle-outline'
  | 'toggle-console'
  | 'open-file'
  | 'new-workspace-folder'
  | 'append-parallel-folder'
  | 'new-scratchpad'
  | 'close-tab'
  | 'prev-workspace'
  | 'next-workspace'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset';

export interface ShortcutActionDef {
  id: ShortcutActionId;
  category: ShortcutCategory;
  label: string;
  description: string;
  defaultShortcut: string;
  scope: 'global' | 'workbench';
}

export const SHORTCUT_CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  global: '全局导航与系统',
  workbench: '工作台视图与命令',
  files: '文件与多工作空间',
  reading: '阅读与字号缩放',
};

export const SHORTCUT_ACTIONS: ShortcutActionDef[] = [
  // Global
  {
    id: 'open-settings',
    category: 'global',
    label: '打开应用设置',
    description: '随时打开设置中心，自定义快捷键、外观、自启动与办公预览缓存',
    defaultShortcut: 'Ctrl+,',
    scope: 'global',
  },
  {
    id: 'open-sessions-search',
    category: 'global',
    label: '跳转 AI 会话库并检索',
    description: '一键切到 AI 会话库并聚焦全文检索框',
    defaultShortcut: 'Ctrl+K',
    scope: 'global',
  },
  {
    id: 'toggle-quick-launch',
    category: 'global',
    label: '打开 / 关闭快捷启动',
    description: '唤起 AI 客户端、IDE 与终端快速启动面板',
    defaultShortcut: 'Ctrl+L',
    scope: 'global',
  },
  {
    id: 'reset-ui-zoom',
    category: 'global',
    label: '重置全局界面缩放 (100%)',
    description: '将整个应用窗口缩放比例还原为 100%',
    defaultShortcut: 'Ctrl+Shift+0',
    scope: 'global',
  },

  // Workbench
  {
    id: 'quick-open-files',
    category: 'workbench',
    label: '快速跳转文件',
    description: '跨当前空间全部挂载目录模糊搜索并秒开文件',
    defaultShortcut: 'Ctrl+P',
    scope: 'workbench',
  },
  {
    id: 'command-palette',
    category: 'workbench',
    label: '打开命令面板',
    description: '检索并执行工作空间、主题、视图与系统命令',
    defaultShortcut: 'Ctrl+Shift+P',
    scope: 'workbench',
  },
  {
    id: 'fulltext-search',
    category: 'workbench',
    label: '工作区全文检索',
    description: '在左侧栏打开跨多目录全文代码与文档搜索',
    defaultShortcut: 'Ctrl+Shift+F',
    scope: 'workbench',
  },
  {
    id: 'toggle-ai-sidebar',
    category: 'workbench',
    label: '侧栏查看关联 AI 会话',
    description: '在工作台侧栏直接浏览当前项目关联的 AI 历史对话',
    defaultShortcut: 'Ctrl+Shift+A',
    scope: 'workbench',
  },
  {
    id: 'toggle-agent-panel',
    category: 'workbench',
    label: '打开 / 收起右侧 AI Agent 对话面板',
    description: '像 VS Code 插件一样在右侧直接与本地 Antigravity / Codex / Claude 实时对话并双向同步',
    defaultShortcut: 'Ctrl+I',
    scope: 'workbench',
  },
  {
    id: 'toggle-sidebar',
    category: 'workbench',
    label: '展开 / 收起左侧目录树',
    description: '切换工作台左侧资源管理器面板显隐',
    defaultShortcut: 'Ctrl+B',
    scope: 'workbench',
  },
  {
    id: 'toggle-split',
    category: 'workbench',
    label: '开启 / 关闭左右双栏对照',
    description: '一边看 PPT / PDF / Markdown，一边对照写代码',
    defaultShortcut: 'Ctrl+\\',
    scope: 'workbench',
  },
  {
    id: 'toggle-outline',
    category: 'workbench',
    label: '显示 / 隐藏右侧大纲面板',
    description: '切换 Markdown 标题目录与代码符号大纲栏',
    defaultShortcut: 'Ctrl+Shift+M',
    scope: 'workbench',
  },
  {
    id: 'toggle-console',
    category: 'workbench',
    label: '展开 / 收起底部运行控制台',
    description: '查看 Python / JS / TS / Rust / PowerShell 实时输出',
    defaultShortcut: 'Ctrl+`',
    scope: 'workbench',
  },

  // Files & Workspaces
  {
    id: 'open-file',
    category: 'files',
    label: '打开本地文件',
    description: '支持 Office (PPT/Word/Excel)、PDF、Markdown、图片与代码',
    defaultShortcut: 'Ctrl+O',
    scope: 'workbench',
  },
  {
    id: 'new-workspace-folder',
    category: 'files',
    label: '新工作空间打开文件夹',
    description: '保留当前空间与标签，开启独立的新工作空间',
    defaultShortcut: 'Ctrl+Shift+O',
    scope: 'workbench',
  },
  {
    id: 'append-parallel-folder',
    category: 'files',
    label: '当前空间追加并列目录',
    description: '在左侧目录树中同时挂载多个相关项目文件夹',
    defaultShortcut: 'Ctrl+Alt+O',
    scope: 'workbench',
  },
  {
    id: 'new-scratchpad',
    category: 'files',
    label: '新建轻量代码实验页',
    description: '零样板空白代码页，支持 F5 即时运行',
    defaultShortcut: 'Ctrl+N',
    scope: 'workbench',
  },
  {
    id: 'close-tab',
    category: 'files',
    label: '关闭当前标签页',
    description: '关闭当前聚焦栏中的活动文件标签',
    defaultShortcut: 'Ctrl+W',
    scope: 'workbench',
  },
  {
    id: 'prev-workspace',
    category: 'files',
    label: '切换上一个工作空间',
    description: '在已打开的多个工作空间之间向后 0ms 切换',
    defaultShortcut: 'Ctrl+Alt+ArrowLeft',
    scope: 'workbench',
  },
  {
    id: 'next-workspace',
    category: 'files',
    label: '切换下一个工作空间',
    description: '在已打开的多个工作空间之间向前 0ms 切换',
    defaultShortcut: 'Ctrl+Alt+ArrowRight',
    scope: 'workbench',
  },

  // Reading & Zoom
  {
    id: 'zoom-in',
    category: 'reading',
    label: '放大文档 / 代码字号',
    description: '增大阅读区与代码编辑器文字大小',
    defaultShortcut: 'Ctrl+=',
    scope: 'workbench',
  },
  {
    id: 'zoom-out',
    category: 'reading',
    label: '缩小文档 / 代码字号',
    description: '减小阅读区与代码编辑器文字大小',
    defaultShortcut: 'Ctrl+-',
    scope: 'workbench',
  },
  {
    id: 'zoom-reset',
    category: 'reading',
    label: '重置文档 / 代码字号',
    description: '恢复默认 100% 阅读字号',
    defaultShortcut: 'Ctrl+0',
    scope: 'workbench',
  },
];

export const BUILTIN_FIXED_SHORTCUTS: Array<{ keys: string; label: string }> = [
  { keys: 'Alt+1 ~ Alt+9', label: '0ms 直达第 1～9 个工作空间' },
  { keys: 'Ctrl+Tab / Ctrl+Shift+Tab', label: '切换同栏下一个 / 上一个标签页' },
  { keys: 'Ctrl+S', label: '保存当前编辑的代码或 Markdown 文档' },
  { keys: 'Ctrl+E', label: 'Markdown 切换实时分屏编辑 / 预览视图' },
  { keys: 'F5', label: '运行当前代码文件（编辑区聚焦时）' },
  { keys: 'Ctrl+滚轮', label: '上下文精细缩放（PDF / 图片 / 文档字号 / 全局界面）' },
];

export type KeybindingOverrides = Partial<Record<ShortcutActionId, string>>;
export type ResolvedKeybindings = Record<ShortcutActionId, string>;

const STORAGE_KEY = 'ps_keybindings_v1';
const CHANGE_EVENT = 'prism://keybindings-changed';

const VALID_ACTION_IDS = new Set<string>(SHORTCUT_ACTIONS.map((a) => a.id));

let shortcutCaptureActive = false;

export function setShortcutCaptureActive(active: boolean): void {
  shortcutCaptureActive = active;
}

export function isShortcutCaptureActive(): boolean {
  return shortcutCaptureActive;
}

const MODIFIER_KEYS = new Set(['control', 'shift', 'alt', 'meta', 'os']);

const CODE_KEY_FALLBACK: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Space: 'Space',
};

function normalizeSingleKey(rawKey: string, code?: string): string | null {
  const lower = rawKey.toLowerCase();
  if (!rawKey || MODIFIER_KEYS.has(lower) || lower === 'dead' || lower === 'process') {
    return null;
  }

  // Prefer physical code for letters/digits/symbols so Shift/Alt/IME don't corrupt key identity
  if (code) {
    if (/^Key([A-Z])$/.test(code)) {
      return code.slice(3);
    }
    if (/^Digit([0-9])$/.test(code)) {
      return code.slice(5);
    }
    if (CODE_KEY_FALLBACK[code]) {
      return CODE_KEY_FALLBACK[code];
    }
  }

  if (rawKey === ' ') return 'Space';
  if (rawKey === '+') return '=';
  if (rawKey === 'Escape') return 'Esc';
  if (/^f([1-9]|1[0-2])$/i.test(rawKey)) return rawKey.toUpperCase();
  if (
    rawKey === 'ArrowLeft' ||
    rawKey === 'ArrowRight' ||
    rawKey === 'ArrowUp' ||
    rawKey === 'ArrowDown' ||
    rawKey === 'Tab' ||
    rawKey === 'Enter' ||
    rawKey === 'Backspace' ||
    rawKey === 'Delete' ||
    rawKey === 'Home' ||
    rawKey === 'End' ||
    rawKey === 'PageUp' ||
    rawKey === 'PageDown'
  ) {
    return rawKey;
  }
  if (rawKey.length === 1) {
    return rawKey.toUpperCase();
  }
  return rawKey;
}

export function normalizeShortcutString(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const rawParts = trimmed.split('+').map((p) => p.trim()).filter(Boolean);
  let ctrl = false;
  let shift = false;
  let alt = false;
  let mainKey: string | null = null;

  for (const part of rawParts) {
    const low = part.toLowerCase();
    if (low === 'ctrl' || low === 'control' || low === 'cmd' || low === 'meta' || low === 'mod') {
      ctrl = true;
    } else if (low === 'shift') {
      shift = true;
    } else if (low === 'alt' || low === 'option') {
      alt = true;
    } else {
      mainKey = normalizeSingleKey(part);
    }
  }

  if (!mainKey) return '';
  const parts: string[] = [];
  if (ctrl) parts.push('Ctrl');
  if (alt) parts.push('Alt');
  if (shift) parts.push('Shift');
  parts.push(mainKey);
  return parts.join('+');
}

/**
 * Capture a keyboard event into a normalized shortcut string for the Settings recorder.
 * Returns `null` if only modifiers were pressed or if the key is an unsafe bare character.
 */
export function captureShortcutFromEvent(e: KeyboardEvent): {
  shortcut: string | null;
  error?: string;
} {
  const mainKey = normalizeSingleKey(e.key, e.code);
  if (!mainKey) {
    return { shortcut: null };
  }

  const ctrl = e.ctrlKey || e.metaKey;
  const alt = e.altKey;
  const shift = e.shiftKey;
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);

  // Prevent unsafe bare character shortcuts that would break text input
  if (!ctrl && !alt && !isFunctionKey) {
    return {
      shortcut: null,
      error: '快捷键需要包含 Ctrl 或 Alt 修饰键（或单独使用 F1～F12 功能键）',
    };
  }

  const parts: string[] = [];
  if (ctrl) parts.push('Ctrl');
  if (alt) parts.push('Alt');
  if (shift) parts.push('Shift');
  parts.push(mainKey);
  return { shortcut: parts.join('+') };
}

export function matchesShortcut(e: KeyboardEvent, binding: string): boolean {
  if (shortcutCaptureActive || !binding) return false;
  const normalized = normalizeShortcutString(binding);
  if (!normalized) return false;

  const parts = normalized.split('+');
  const wantCtrl = parts.includes('Ctrl');
  const wantAlt = parts.includes('Alt');
  const wantShift = parts.includes('Shift');
  const wantKey = parts[parts.length - 1];

  const hasCtrl = e.ctrlKey || e.metaKey;
  const hasAlt = e.altKey;
  const hasShift = e.shiftKey;

  if (hasCtrl !== wantCtrl || hasAlt !== wantAlt) {
    return false;
  }

  const actualKey = normalizeSingleKey(e.key, e.code);
  if (!actualKey) return false;

  // Special case: Ctrl+= also matches Shift+= (Ctrl++) on US/CN keyboards when binding is Ctrl+=
  if (wantKey === '=' && !wantShift && (e.key === '+' || e.key === '=')) {
    return true;
  }

  if (hasShift !== wantShift) {
    return false;
  }

  return actualKey.toLowerCase() === wantKey.toLowerCase();
}

export function formatShortcutParts(binding: string): string[] {
  const normalized = normalizeShortcutString(binding);
  if (!normalized) return [];
  return normalized.split('+').map((part) => {
    switch (part) {
      case 'ArrowLeft':
        return '←';
      case 'ArrowRight':
        return '→';
      case 'ArrowUp':
        return '↑';
      case 'ArrowDown':
        return '↓';
      case 'Space':
        return 'Space';
      default:
        return part;
    }
  });
}

export function formatShortcutLabel(binding: string): string {
  const parts = formatShortcutParts(binding);
  return parts.length > 0 ? parts.join('+') : '未绑定';
}

export function getDefaultKeybindings(): ResolvedKeybindings {
  const map = {} as ResolvedKeybindings;
  for (const action of SHORTCUT_ACTIONS) {
    map[action.id] = normalizeShortcutString(action.defaultShortcut);
  }
  return map;
}

export function resolveKeybindings(
  overrides?: Record<string, string> | null
): ResolvedKeybindings {
  const resolved = getDefaultKeybindings();
  if (!overrides) return resolved;
  for (const [id, rawVal] of Object.entries(overrides)) {
    if (!VALID_ACTION_IDS.has(id)) continue;
    const actionId = id as ShortcutActionId;
    resolved[actionId] = rawVal === '' ? '' : normalizeShortcutString(rawVal);
  }
  return resolved;
}

export function computeKeybindingOverrides(
  resolved: ResolvedKeybindings
): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const action of SHORTCUT_ACTIONS) {
    const defNorm = normalizeShortcutString(action.defaultShortcut);
    const curNorm = resolved[action.id] === '' ? '' : normalizeShortcutString(resolved[action.id]);
    if (curNorm !== defNorm) {
      overrides[action.id] = curNorm;
    }
  }
  return overrides;
}

export function findShortcutConflicts(
  resolved: ResolvedKeybindings,
  targetActionId: ShortcutActionId,
  candidateBinding: string
): ShortcutActionDef[] {
  const norm = normalizeShortcutString(candidateBinding);
  if (!norm) return [];
  return SHORTCUT_ACTIONS.filter(
    (a) =>
      a.id !== targetActionId &&
      normalizeShortcutString(resolved[a.id]) === norm
  );
}

export function loadStoredKeybindingOverrides(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (VALID_ACTION_IDS.has(k) && typeof v === 'string') {
          clean[k] = v === '' ? '' : normalizeShortcutString(v);
        }
      }
      return clean;
    }
  } catch {
    // Ignore storage errors
  }
  return {};
}

export function loadResolvedKeybindings(): ResolvedKeybindings {
  return resolveKeybindings(loadStoredKeybindingOverrides());
}

export function saveKeybindingOverrides(
  overrides: Record<string, string>,
  emitEvent = true
): ResolvedKeybindings {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (VALID_ACTION_IDS.has(k) && typeof v === 'string') {
      clean[k] = v === '' ? '' : normalizeShortcutString(v);
    }
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore storage errors
  }
  const resolved = resolveKeybindings(clean);
  if (emitEvent && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<ResolvedKeybindings>(CHANGE_EVENT, { detail: resolved })
    );
  }
  return resolved;
}

export function subscribeKeybindings(
  listener: (next: ResolvedKeybindings) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (e: Event) => {
    const custom = e as CustomEvent<ResolvedKeybindings>;
    listener(custom.detail || loadResolvedKeybindings());
  };
  window.addEventListener(CHANGE_EVENT, handler);
  return () => window.removeEventListener(CHANGE_EVENT, handler);
}
