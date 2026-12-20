import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { redo, undo } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { indentUnit } from '@codemirror/language';
import { openSearchPanel, search } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import type { EditorCursorStatus } from '@/components/StatusBar';
import type { ThemeMode } from '@/types';
import {
  extractImageFilesFromDataTransfer,
  formatMarkdownImageInsertion,
  isImageFilePath,
  type MarkdownImageSnippetItem,
  parseSidebarDraggedFile,
  PRISM_SIDEBAR_FILE_MIME,
} from '@/utils/markdownImageUtils';

export interface MarkdownEditorScrollAnchor {
  ratio: number;
  topLine: number;
  cursorLine: number;
  totalLines: number;
}

export interface MarkdownEditorHandle {
  focus: () => void;
  undo: () => void;
  redo: () => void;
  openSearch: () => void;
  wrapSelection: (prefix: string, suffix: string, placeholder: string) => void;
  toggleLinePrefix: (prefix: string) => void;
  insertSnippet: (snippet: string, cursorOffset?: number) => void;
  insertImages: (items: MarkdownImageSnippetItem[]) => void;
  jumpToLine: (lineNumber: number) => void;
  scrollToLineAtTop: (lineNumber: number) => void;
  setScrollRatio: (ratio: number) => void;
  getScrollAnchor: () => MarkdownEditorScrollAnchor | null;
}

export interface MarkdownSourceEditorProps {
  value: string;
  onChange: (nextValue: string) => void;
  onSaveShortcut?: () => void;
  theme: ThemeMode;
  fontSize: number;
  wordWrap: boolean;
  onCursorStatusChange?: (status: EditorCursorStatus) => void;
  onScrollRatioChange?: (ratio: number) => void;
  onEditorReady?: () => void;
  onPasteImageFiles?: (files: File[]) => void;
  onPasteEmptyClipboardFallback?: () => void;
  onDropImageFiles?: (files: File[]) => void;
  onDropSidebarImagePath?: (filePath: string) => void;
}

const MarkdownSourceEditor = forwardRef<
  MarkdownEditorHandle,
  MarkdownSourceEditorProps
>(
  (
    {
      value,
      onChange,
      onSaveShortcut,
      theme,
      fontSize,
      wordWrap,
      onCursorStatusChange,
      onScrollRatioChange,
      onEditorReady,
      onPasteImageFiles,
      onPasteEmptyClipboardFallback,
      onDropImageFiles,
      onDropSidebarImagePath,
    },
    ref
  ) => {
    const viewRef = useRef<EditorView | null>(null);
    const onSaveRef = useRef(onSaveShortcut);
    onSaveRef.current = onSaveShortcut;
    const onCursorRef = useRef(onCursorStatusChange);
    onCursorRef.current = onCursorStatusChange;
    const onScrollRatioRef = useRef(onScrollRatioChange);
    onScrollRatioRef.current = onScrollRatioChange;
    const onEditorReadyRef = useRef(onEditorReady);
    onEditorReadyRef.current = onEditorReady;
    const onPasteImageFilesRef = useRef(onPasteImageFiles);
    onPasteImageFilesRef.current = onPasteImageFiles;
    const onPasteEmptyFallbackRef = useRef(onPasteEmptyClipboardFallback);
    onPasteEmptyFallbackRef.current = onPasteEmptyClipboardFallback;
    const onDropImageFilesRef = useRef(onDropImageFiles);
    onDropImageFilesRef.current = onDropImageFiles;
    const onDropSidebarImageRef = useRef(onDropSidebarImagePath);
    onDropSidebarImageRef.current = onDropSidebarImagePath;

    const suppressScrollEventUntilRef = useRef<number>(0);
    const scrollListenerCleanupRef = useRef<(() => void) | null>(null);

    const attachScrollListener = (view: EditorView) => {
      scrollListenerCleanupRef.current?.();
      const scroller = view.scrollDOM;
      let rafId: number | null = null;
      const handleScroll = () => {
        if (performance.now() < suppressScrollEventUntilRef.current) return;
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          const maxScroll = scroller.scrollHeight - scroller.clientHeight;
          if (maxScroll > 16) {
            const ratio = Math.min(1, Math.max(0, scroller.scrollTop / maxScroll));
            onScrollRatioRef.current?.(ratio);
          }
        });
      };
      scroller.addEventListener('scroll', handleScroll, { passive: true });
      scrollListenerCleanupRef.current = () => {
        scroller.removeEventListener('scroll', handleScroll);
        if (rafId !== null) window.cancelAnimationFrame(rafId);
      };
    };

    useEffect(() => {
      return () => {
        scrollListenerCleanupRef.current?.();
      };
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          viewRef.current?.focus();
        },
        undo: () => {
          if (viewRef.current) {
            undo(viewRef.current);
            viewRef.current.focus();
          }
        },
        redo: () => {
          if (viewRef.current) {
            redo(viewRef.current);
            viewRef.current.focus();
          }
        },
        openSearch: () => {
          if (viewRef.current) {
            openSearchPanel(viewRef.current);
          }
        },
        wrapSelection: (prefix: string, suffix: string, placeholder: string) => {
          const view = viewRef.current;
          if (!view) return;
          const { from, to } = view.state.selection.main;
          const selected = view.state.sliceDoc(from, to);

          // Toggle off if already wrapped with identical markers
          if (
            selected.length >= prefix.length + suffix.length &&
            selected.startsWith(prefix) &&
            selected.endsWith(suffix)
          ) {
            const inner = selected.slice(
              prefix.length,
              selected.length - suffix.length
            );
            view.dispatch({
              changes: { from, to, insert: inner },
              selection: { anchor: from, head: from + inner.length },
            });
            view.focus();
            return;
          }

          const body = selected || placeholder;
          const inserted = `${prefix}${body}${suffix}`;
          view.dispatch({
            changes: { from, to, insert: inserted },
            selection: {
              anchor: from + prefix.length,
              head: from + prefix.length + body.length,
            },
          });
          view.focus();
        },
        toggleLinePrefix: (prefix: string) => {
          const view = viewRef.current;
          if (!view) return;
          const { from, to } = view.state.selection.main;
          const startLine = view.state.doc.lineAt(from);
          const endLine = view.state.doc.lineAt(to);
          const changes: Array<{ from: number; to: number; insert: string }> = [];

          const isHeading = /^#{1,6}\s$/.test(prefix);
          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            const line = view.state.doc.line(ln);
            const text = line.text;
            if (isHeading) {
              const existingHeading = text.match(/^#{1,6}\s+/);
              if (existingHeading && existingHeading[0] === prefix) {
                changes.push({
                  from: line.from,
                  to: line.from + existingHeading[0].length,
                  insert: '',
                });
              } else if (existingHeading) {
                changes.push({
                  from: line.from,
                  to: line.from + existingHeading[0].length,
                  insert: prefix,
                });
              } else {
                changes.push({ from: line.from, to: line.from, insert: prefix });
              }
            } else if (text.startsWith(prefix)) {
              changes.push({
                from: line.from,
                to: line.from + prefix.length,
                insert: '',
              });
            } else {
              changes.push({ from: line.from, to: line.from, insert: prefix });
            }
          }

          if (changes.length > 0) {
            view.dispatch({ changes });
          }
          view.focus();
        },
        insertSnippet: (snippet: string, cursorOffset?: number) => {
          const view = viewRef.current;
          if (!view) return;
          const { from, to } = view.state.selection.main;
          const nextCursor =
            cursorOffset !== undefined
              ? from + cursorOffset
              : from + snippet.length;
          view.dispatch({
            changes: { from, to, insert: snippet },
            selection: { anchor: nextCursor },
            scrollIntoView: true,
          });
          view.focus();
        },
        insertImages: (items: MarkdownImageSnippetItem[]) => {
          const view = viewRef.current;
          if (!view || items.length === 0) return;
          const { from, to } = view.state.selection.main;
          const formatted = formatMarkdownImageInsertion(
            view.state.doc.toString(),
            from,
            to,
            items
          );
          if (!formatted.text) return;
          view.dispatch({
            changes: { from, to, insert: formatted.text },
            selection: {
              anchor: from + formatted.selectionStart,
              head: from + formatted.selectionEnd,
            },
            scrollIntoView: true,
          });
          view.focus();
        },
        jumpToLine: (lineNumber: number) => {
          const view = viewRef.current;
          if (!view) return;
          const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
          const lineObj = view.state.doc.line(clamped);
          suppressScrollEventUntilRef.current = performance.now() + 260;
          view.dispatch({
            selection: { anchor: lineObj.from },
            effects: EditorView.scrollIntoView(lineObj.from, { y: 'start', yMargin: 32 }),
          });
        },
        scrollToLineAtTop: (lineNumber: number) => {
          const view = viewRef.current;
          if (!view) return;
          const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
          const lineObj = view.state.doc.line(clamped);
          suppressScrollEventUntilRef.current = performance.now() + 260;
          view.dispatch({
            effects: EditorView.scrollIntoView(lineObj.from, { y: 'start', yMargin: 16 }),
          });
        },
        setScrollRatio: (ratio: number) => {
          const view = viewRef.current;
          if (!view) return;
          const scroller = view.scrollDOM;
          const maxScroll = scroller.scrollHeight - scroller.clientHeight;
          if (maxScroll <= 16) return;
          suppressScrollEventUntilRef.current = performance.now() + 220;
          scroller.scrollTop = Math.round(
            Math.min(1, Math.max(0, ratio)) * maxScroll
          );
        },
        getScrollAnchor: () => {
          const view = viewRef.current;
          if (!view) return null;
          const scroller = view.scrollDOM;
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const ratio =
            maxScroll > 16
              ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll))
              : 0;
          const totalLines = Math.max(1, view.state.doc.lines);
          const cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
          let topLine = 1;
          try {
            const block = view.lineBlockAtHeight(scroller.scrollTop);
            topLine = view.state.doc.lineAt(block.from).number;
          } catch {
            topLine = Math.max(1, Math.round(ratio * totalLines));
          }
          return { ratio, topLine, cursorLine, totalLines };
        },
      }),
      []
    );

    const extensions = useMemo(() => {
      const saveKeymap = keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            onSaveRef.current?.();
            return true;
          },
        },
      ]);

      const cursorListener = EditorView.updateListener.of((update: ViewUpdate) => {
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          const lineObj = update.state.doc.lineAt(head);
          onCursorRef.current?.({
            line: lineObj.number,
            col: head - lineObj.from + 1,
            indentSize: 2,
            wordWrap,
          });
        }
      });

      const mediaDomHandlers = EditorView.domEventHandlers({
        paste: (event) => {
          const dt = event.clipboardData;
          if (!dt) return false;
          const imageFiles = extractImageFilesFromDataTransfer(dt);
          if (imageFiles.length > 0 && onPasteImageFilesRef.current) {
            event.preventDefault();
            onPasteImageFilesRef.current(imageFiles);
            return true;
          }
          const hasText = Boolean(
            dt.getData('text/plain') || dt.getData('text/html')
          );
          if (!hasText && onPasteEmptyFallbackRef.current) {
            event.preventDefault();
            onPasteEmptyFallbackRef.current();
            return true;
          }
          return false;
        },
        dragover: (event) => {
          const types = Array.from(event.dataTransfer?.types ?? []);
          if (
            types.includes(PRISM_SIDEBAR_FILE_MIME) ||
            types.includes('Files')
          ) {
            event.preventDefault();
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = 'copy';
            }
            return true;
          }
          return false;
        },
        drop: (event, view) => {
          const dt = event.dataTransfer;
          if (!dt) return false;

          const moveCursorToDropPoint = () => {
            const pos = view.posAtCoords({
              x: event.clientX,
              y: event.clientY,
            });
            if (typeof pos === 'number') {
              view.dispatch({ selection: { anchor: pos } });
            }
          };

          const sidebarItem = parseSidebarDraggedFile(dt);
          if (
            sidebarItem &&
            (sidebarItem.kind === 'image' || isImageFilePath(sidebarItem.path)) &&
            onDropSidebarImageRef.current
          ) {
            event.preventDefault();
            moveCursorToDropPoint();
            onDropSidebarImageRef.current(sidebarItem.path);
            return true;
          }

          const imageFiles = extractImageFilesFromDataTransfer(dt);
          if (imageFiles.length > 0 && onDropImageFilesRef.current) {
            event.preventDefault();
            moveCursorToDropPoint();
            onDropImageFilesRef.current(imageFiles);
            return true;
          }

          return false;
        },
      });

      const exts = [
        saveKeymap,
        EditorState.tabSize.of(2),
        indentUnit.of('  '),
        search({ top: true }),
        cursorListener,
        mediaDomHandlers,
        markdown(),
      ];

      if (wordWrap) {
        exts.push(EditorView.lineWrapping);
      }

      return exts;
    }, [wordWrap]);

    return (
      <div
        data-md-source-editor="true"
        className="dp-cm-host h-full w-full overflow-hidden"
        style={{ fontSize: `${Math.max(11, fontSize - 1)}px` }}
      >
        <CodeMirror
          value={value}
          height="100%"
          className="h-full"
          placeholder="# 在此直接编辑原生 Markdown 文件（Ctrl+S 保存 · 支持实时分屏预览）"
          indentWithTab={true}
          theme={theme === 'dark' ? oneDark : 'light'}
          extensions={extensions}
          onCreateEditor={(view) => {
            viewRef.current = view;
            attachScrollListener(view);
            onEditorReadyRef.current?.();
          }}
          onChange={onChange}
          basicSetup={{
            lineNumbers: true,
            highlightActiveLineGutter: true,
            highlightActiveLine: true,
            foldGutter: true,
            searchKeymap: true,
            autocompletion: false,
            bracketMatching: true,
            closeBrackets: true,
            indentOnInput: true,
            tabSize: 2,
          }}
        />
      </div>
    );
  }
);

MarkdownSourceEditor.displayName = 'MarkdownSourceEditor';

export default MarkdownSourceEditor;
