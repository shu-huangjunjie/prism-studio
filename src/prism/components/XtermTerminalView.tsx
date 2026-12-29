import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import {
  ArrowDown,
  ArrowUp,
  CaseSensitive,
  Clipboard,
  Columns2,
  Copy,
  Eraser,
  Regex,
  Search,
  Trash2,
  WholeWord,
  X,
} from 'lucide-react';
import { open as shellOpen } from '@tauri-apps/plugin-shell';
import { isTauriRuntime } from '@/api/client';

export const VSCODE_DARK_TERMINAL_THEME: ITheme = {
  background: '#181c24',
  foreground: '#d4d4d4',
  cursor: '#aeafad',
  cursorAccent: '#181c24',
  selectionBackground: 'rgba(38, 79, 120, 0.72)',
  selectionInactiveBackground: 'rgba(58, 61, 65, 0.5)',
  black: '#1e1e1e',
  red: '#f14c4c',
  green: '#23d18b',
  yellow: '#f5f543',
  blue: '#3b8eea',
  magenta: '#d670d6',
  cyan: '#29b8db',
  white: '#e5e5e5',
  brightBlack: '#666666',
  brightRed: '#f14c4c',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#ffffff',
};

export const VSCODE_LIGHT_TERMINAL_THEME: ITheme = {
  background: '#ffffff',
  foreground: '#1e293b',
  cursor: '#1e293b',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(173, 214, 255, 0.78)',
  selectionInactiveBackground: 'rgba(229, 235, 241, 0.7)',
  black: '#1e293b',
  red: '#cd3131',
  green: '#008000',
  yellow: '#949800',
  blue: '#0451a5',
  magenta: '#bc05bc',
  cyan: '#0598bc',
  white: '#64748b',
  brightBlack: '#475569',
  brightRed: '#cd3131',
  brightGreen: '#14ce14',
  brightYellow: '#b5ba00',
  brightBlue: '#0451a5',
  brightMagenta: '#bc05bc',
  brightCyan: '#0598bc',
  brightWhite: '#0f172a',
};

export interface XtermTerminalHandle {
  focus: () => void;
  fit: () => { cols: number; rows: number } | null;
  write: (data: string) => void;
  clear: () => void;
  selectAll: () => void;
  copySelection: () => Promise<boolean>;
  pasteClipboard: () => Promise<void>;
  openFind: () => void;
}

export interface XtermTerminalViewProps {
  sessionId: string;
  isActivePane: boolean;
  isVisible: boolean;
  colorMode: 'dark' | 'light';
  fontSize: number;
  exitedCode?: number | null;
  onData: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onFocusPane: () => void;
  onRegisterWriter: (
    sessionId: string,
    writer: ((data: string) => void) | null
  ) => string;
  onRequestNewTerminal?: () => void;
  onRequestSplit?: () => void;
  onRequestKill?: () => void;
  onRequestRestart?: () => void;
  onChangeTermFontSize?: (delta: number) => void;
}

export const XtermTerminalView = forwardRef<
  XtermTerminalHandle,
  XtermTerminalViewProps
>(
  (
    {
      sessionId,
      isActivePane,
      isVisible,
      colorMode,
      fontSize,
      exitedCode,
      onData,
      onResize,
      onFocusPane,
      onRegisterWriter,
      onRequestNewTerminal,
      onRequestSplit,
      onRequestKill,
      onRequestRestart,
      onChangeTermFontSize,
    },
    ref
  ) => {
    const hostRef = useRef<HTMLDivElement>(null);
    const termRef = useRef<Terminal | null>(null);
    const fitAddonRef = useRef<FitAddon | null>(null);
    const searchAddonRef = useRef<SearchAddon | null>(null);
    const findInputRef = useRef<HTMLInputElement>(null);

    const [findOpen, setFindOpen] = useState(false);
    const [findQuery, setFindQuery] = useState('');
    const [caseSensitive, setCaseSensitive] = useState(false);
    const [wholeWord, setWholeWord] = useState(false);
    const [useRegex, setUseRegex] = useState(false);
    const [ctxMenu, setCtxMenu] = useState<{
      x: number;
      y: number;
      hasSelection: boolean;
    } | null>(null);

    const callbacksRef = useRef({
      onData,
      onResize,
      onFocusPane,
      onRequestNewTerminal,
      onRequestSplit,
      onChangeTermFontSize,
    });
    callbacksRef.current = {
      onData,
      onResize,
      onFocusPane,
      onRequestNewTerminal,
      onRequestSplit,
      onChangeTermFontSize,
    };

    const doFit = useCallback((): { cols: number; rows: number } | null => {
      const fitAddon = fitAddonRef.current;
      const term = termRef.current;
      const host = hostRef.current;
      if (!fitAddon || !term || !host) return null;
      if (host.clientWidth < 32 || host.clientHeight < 24) return null;
      try {
        fitAddon.fit();
        const cols = term.cols;
        const rows = term.rows;
        if (cols >= 20 && rows >= 5) {
          callbacksRef.current.onResize(cols, rows);
          return { cols, rows };
        }
      } catch {
        // ignore transient fit error during collapse animation
      }
      return null;
    }, []);

    const copySelection = useCallback(async (): Promise<boolean> => {
      const term = termRef.current;
      if (!term || !term.hasSelection()) return false;
      const sel = term.getSelection();
      if (!sel) return false;
      try {
        await navigator.clipboard.writeText(sel);
        term.clearSelection();
        return true;
      } catch {
        return false;
      }
    }, []);

    const pasteClipboard = useCallback(async (): Promise<void> => {
      const term = termRef.current;
      if (!term) return;
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          term.paste(text);
        }
      } catch {
        // ignore clipboard permission errors
      }
    }, []);

    const openFind = useCallback(() => {
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => termRef.current?.focus(),
        fit: doFit,
        write: (data: string) => termRef.current?.write(data),
        clear: () => {
          termRef.current?.clear();
        },
        selectAll: () => termRef.current?.selectAll(),
        copySelection,
        pasteClipboard,
        openFind,
      }),
      [copySelection, doFit, openFind, pasteClipboard]
    );

    // Mount xterm.js instance once per terminal sessionId
    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      const term = new Terminal({
        allowProposedApi: true,
        cursorBlink: true,
        cursorStyle: 'bar',
        cursorWidth: 2,
        scrollback: 5000,
        tabStopWidth: 4,
        fontSize,
        lineHeight: 1.24,
        fontFamily:
          "'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', Consolas, 'Microsoft YaHei', monospace",
        theme:
          colorMode === 'light'
            ? VSCODE_LIGHT_TERMINAL_THEME
            : VSCODE_DARK_TERMINAL_THEME,
        windowsPty: {
          backend: 'conpty',
        },
      });

      const fitAddon = new FitAddon();
      const searchAddon = new SearchAddon();
      const webLinksAddon = new WebLinksAddon((event, uri) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        if (isTauriRuntime()) {
          void shellOpen(uri).catch(() => window.open(uri, '_blank'));
        } else {
          window.open(uri, '_blank');
        }
      });

      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.loadAddon(webLinksAddon);
      term.open(host);

      termRef.current = term;
      fitAddonRef.current = fitAddon;
      searchAddonRef.current = searchAddon;

      // VS Code-authentic keyboard handling inside xterm
      term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        if (ev.type !== 'keydown') return true;
        const mod = ev.ctrlKey || ev.metaKey;
        const key = ev.key.toLowerCase();

        // Let global Workbench shortcuts bubble out instead of typing into shell
        if (
          mod &&
          !ev.altKey &&
          (ev.code === 'Backquote' || key === '`' || key === '~')
        ) {
          if (ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            callbacksRef.current.onRequestNewTerminal?.();
          }
          return false;
        }
        if (
          mod &&
          ev.shiftKey &&
          !ev.altKey &&
          (ev.code === 'Digit5' || key === '%' || key === '5')
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          callbacksRef.current.onRequestSplit?.();
          return false;
        }
        if (mod && !ev.altKey && (key === 'p' || key === 'b')) {
          return false;
        }

        // Ctrl+F -> Terminal Find Bar
        if (mod && !ev.shiftKey && !ev.altKey && key === 'f') {
          ev.preventDefault();
          openFind();
          return false;
        }

        // Ctrl+K -> Clear Terminal (classic VS Code Windows terminal shortcut)
        if (mod && !ev.shiftKey && !ev.altKey && key === 'k') {
          ev.preventDefault();
          term.clear();
          return false;
        }

        // Smart Ctrl+C: copy if selection exists, otherwise send real SIGINT (\x03) to ConPTY!
        if (mod && !ev.altKey && key === 'c') {
          if (ev.shiftKey || term.hasSelection()) {
            ev.preventDefault();
            void copySelection();
            return false;
          }
          return true;
        }

        // Ctrl+V / Ctrl+Shift+V -> Bracketed paste into ConPTY
        if (mod && !ev.altKey && key === 'v') {
          ev.preventDefault();
          void pasteClipboard();
          return false;
        }

        return true;
      });

      const dataDisp = term.onData((data) => {
        callbacksRef.current.onData(data);
      });

      // Flush any early ConPTY chunks received before mount and register live writer
      const buffered = onRegisterWriter(sessionId, (chunk) => {
        term.write(chunk);
      });
      if (buffered) {
        term.write(buffered);
      }

      let fitRaf: number | null = null;
      const scheduleFit = () => {
        if (fitRaf !== null) window.cancelAnimationFrame(fitRaf);
        fitRaf = window.requestAnimationFrame(() => {
          fitRaf = null;
          doFit();
        });
      };

      scheduleFit();

      let observer: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => scheduleFit());
        observer.observe(host);
      }

      return () => {
        if (fitRaf !== null) window.cancelAnimationFrame(fitRaf);
        observer?.disconnect();
        onRegisterWriter(sessionId, null);
        dataDisp.dispose();
        term.dispose();
        termRef.current = null;
        fitAddonRef.current = null;
        searchAddonRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionId]);

    // Sync theme and fontSize dynamically without recreating PTY or losing scrollback
    useEffect(() => {
      const term = termRef.current;
      if (!term) return;
      term.options.theme =
        colorMode === 'light'
          ? VSCODE_LIGHT_TERMINAL_THEME
          : VSCODE_DARK_TERMINAL_THEME;
    }, [colorMode]);

    useEffect(() => {
      const term = termRef.current;
      if (!term) return;
      if (term.options.fontSize !== fontSize) {
        term.options.fontSize = fontSize;
        requestAnimationFrame(() => doFit());
      }
    }, [doFit, fontSize]);

    // Refit and focus when becoming visible or active
    useEffect(() => {
      if (!isVisible) return;
      const raf = window.requestAnimationFrame(() => {
        doFit();
        if (isActivePane) {
          termRef.current?.focus();
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }, [doFit, isActivePane, isVisible]);

    // Close context menu on outside click / Escape
    useEffect(() => {
      if (!ctxMenu) return;
      const close = () => setCtxMenu(null);
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setCtxMenu(null);
      };
      window.addEventListener('click', close);
      window.addEventListener('keydown', onKey);
      return () => {
        window.removeEventListener('click', close);
        window.removeEventListener('keydown', onKey);
      };
    }, [ctxMenu]);

    // Live incremental search inside terminal scrollback
    const runSearch = useCallback(
      (direction: 'next' | 'prev', queryOverride?: string) => {
        const addon = searchAddonRef.current;
        const q = queryOverride ?? findQuery;
        if (!addon || !q) return;
        const opts = {
          caseSensitive,
          wholeWord,
          regex: useRegex,
          incremental: direction === 'next',
        };
        if (direction === 'next') {
          addon.findNext(q, opts);
        } else {
          addon.findPrevious(q, opts);
        }
      },
      [caseSensitive, findQuery, useRegex, wholeWord]
    );

    const isLight = colorMode === 'light';

    return (
      <div
        data-xterm-pane={sessionId}
        onMouseDown={() => callbacksRef.current.onFocusPane()}
        onWheel={(e) => {
          if (e.ctrlKey && callbacksRef.current.onChangeTermFontSize) {
            e.preventDefault();
            callbacksRef.current.onChangeTermFontSize(e.deltaY < 0 ? 1 : -1);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          callbacksRef.current.onFocusPane();
          setCtxMenu({
            x: e.clientX,
            y: e.clientY,
            hasSelection: Boolean(termRef.current?.hasSelection()),
          });
        }}
        className="relative flex-1 min-w-0 min-h-0 h-full overflow-hidden flex flex-col"
        style={{
          backgroundColor: isLight ? '#ffffff' : '#181c24',
        }}
      >
        {/* Active Split Indicator Line */}
        <div
          className="h-[2px] w-full shrink-0 transition-colors"
          style={{
            backgroundColor: isActivePane
              ? isLight
                ? '#2563eb'
                : '#38bdf8'
              : 'transparent',
          }}
        />

        {/* xterm.js Canvas Host */}
        <div
          ref={hostRef}
          className="flex-1 min-h-0 w-full px-2.5 py-1.5 overflow-hidden"
        />

        {/* Exited Shell Footer Banner */}
        {exitedCode !== undefined && exitedCode !== null && (
          <div
            data-term-exited-banner="true"
            className={`px-3 py-1 border-t text-[11px] flex items-center justify-between gap-2 shrink-0 ${
              isLight
                ? 'bg-slate-100 border-slate-200 text-slate-700'
                : 'bg-[#1f2430] border-slate-700/80 text-slate-300'
            }`}
          >
            <span>
              终端进程已退出（退出码 {exitedCode}）
            </span>
            <div className="flex items-center gap-1.5">
              {onRequestRestart && (
                <button
                  type="button"
                  onClick={onRequestRestart}
                  className="px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-700 text-white font-semibold"
                >
                  重新启动
                </button>
              )}
              {onRequestKill && (
                <button
                  type="button"
                  onClick={onRequestKill}
                  className="px-2 py-0.5 rounded border border-slate-500/40 hover:bg-black/10 dark:hover:bg-white/10"
                >
                  关闭面板
                </button>
              )}
            </div>
          </div>
        )}

        {/* VS Code Floating Find Bar (Ctrl+F) */}
        {findOpen && (
          <div
            data-term-find-bar="true"
            className={`absolute top-2 right-3 z-30 flex items-center gap-1 px-2 py-1 rounded-lg border shadow-xl text-xs ${
              isLight
                ? 'bg-white border-slate-300 text-slate-800'
                : 'bg-[#252526] border-slate-600 text-slate-100'
            }`}
          >
            <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
            <input
              ref={findInputRef}
              type="text"
              aria-label="在终端中查找"
              value={findQuery}
              onChange={(e) => {
                const next = e.target.value;
                setFindQuery(next);
                if (next) runSearch('next', next);
                else searchAddonRef.current?.clearDecorations();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  runSearch(e.shiftKey ? 'prev' : 'next');
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  searchAddonRef.current?.clearDecorations();
                  setFindOpen(false);
                  termRef.current?.focus();
                }
              }}
              placeholder="查找终端输出..."
              className="w-40 bg-transparent outline-none text-xs"
            />
            <button
              type="button"
              onClick={() => setCaseSensitive((v) => !v)}
              title="区分大小写"
              className={`p-1 rounded transition ${
                caseSensitive
                  ? 'bg-blue-600 text-white'
                  : 'opacity-70 hover:opacity-100'
              }`}
            >
              <CaseSensitive className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setWholeWord((v) => !v)}
              title="全字匹配"
              className={`p-1 rounded transition ${
                wholeWord
                  ? 'bg-blue-600 text-white'
                  : 'opacity-70 hover:opacity-100'
              }`}
            >
              <WholeWord className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setUseRegex((v) => !v)}
              title="使用正则表达式"
              className={`p-1 rounded transition ${
                useRegex
                  ? 'bg-blue-600 text-white'
                  : 'opacity-70 hover:opacity-100'
              }`}
            >
              <Regex className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => runSearch('prev')}
              title="上一个匹配 (Shift+Enter)"
              className="p-1 rounded opacity-80 hover:opacity-100"
            >
              <ArrowUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => runSearch('next')}
              title="下一个匹配 (Enter)"
              className="p-1 rounded opacity-80 hover:opacity-100"
            >
              <ArrowDown className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                searchAddonRef.current?.clearDecorations();
                setFindOpen(false);
                termRef.current?.focus();
              }}
              title="关闭查找 (Esc)"
              aria-label="关闭终端查找"
              className="p-1 rounded opacity-75 hover:opacity-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* VS Code Right-Click Context Menu */}
        {ctxMenu && (
          <div
            style={{
              position: 'fixed',
              left: Math.min(ctxMenu.x, window.innerWidth - 190),
              top: Math.min(ctxMenu.y, window.innerHeight - 220),
            }}
            className={`z-[120] w-44 rounded-lg border shadow-2xl p-1 text-xs space-y-0.5 select-none ${
              isLight
                ? 'bg-white border-slate-200 text-slate-800'
                : 'bg-[#252526] border-slate-700 text-slate-100'
            }`}
          >
            {ctxMenu.hasSelection && (
              <button
                type="button"
                onClick={() => {
                  setCtxMenu(null);
                  void copySelection();
                }}
                className="w-full px-2.5 py-1.5 rounded flex items-center justify-between hover:bg-blue-600 hover:text-white transition"
              >
                <span className="flex items-center gap-2">
                  <Copy className="w-3.5 h-3.5" />
                  <span>复制</span>
                </span>
                <span className="text-[10px] opacity-70">Ctrl+C</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                void pasteClipboard();
              }}
              className="w-full px-2.5 py-1.5 rounded flex items-center justify-between hover:bg-blue-600 hover:text-white transition"
            >
              <span className="flex items-center gap-2">
                <Clipboard className="w-3.5 h-3.5" />
                <span>粘贴</span>
              </span>
              <span className="text-[10px] opacity-70">Ctrl+V</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                termRef.current?.selectAll();
              }}
              className="w-full px-2.5 py-1.5 rounded flex items-center gap-2 hover:bg-blue-600 hover:text-white transition"
            >
              <span className="w-3.5" />
              <span>全选终端内容</span>
            </button>
            <div className="my-0.5 border-t border-slate-500/25" />
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                openFind();
              }}
              className="w-full px-2.5 py-1.5 rounded flex items-center justify-between hover:bg-blue-600 hover:text-white transition"
            >
              <span className="flex items-center gap-2">
                <Search className="w-3.5 h-3.5" />
                <span>查找</span>
              </span>
              <span className="text-[10px] opacity-70">Ctrl+F</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                termRef.current?.clear();
              }}
              className="w-full px-2.5 py-1.5 rounded flex items-center justify-between hover:bg-blue-600 hover:text-white transition"
            >
              <span className="flex items-center gap-2">
                <Eraser className="w-3.5 h-3.5" />
                <span>清空终端</span>
              </span>
              <span className="text-[10px] opacity-70">Ctrl+K</span>
            </button>
            {onRequestSplit && (
              <button
                type="button"
                onClick={() => {
                  setCtxMenu(null);
                  onRequestSplit();
                }}
                className="w-full px-2.5 py-1.5 rounded flex items-center justify-between hover:bg-blue-600 hover:text-white transition"
              >
                <span className="flex items-center gap-2">
                  <Columns2 className="w-3.5 h-3.5" />
                  <span>拆分终端</span>
                </span>
                <span className="text-[10px] opacity-70">Ctrl+Shift+5</span>
              </button>
            )}
            {onRequestKill && (
              <>
                <div className="my-0.5 border-t border-slate-500/25" />
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    onRequestKill();
                  }}
                  className="w-full px-2.5 py-1.5 rounded flex items-center gap-2 text-rose-500 hover:bg-rose-600 hover:text-white transition"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>终止终端</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>
    );
  }
);

XtermTerminalView.displayName = 'XtermTerminalView';
export default XtermTerminalView;
