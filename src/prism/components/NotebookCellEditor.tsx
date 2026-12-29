import React, { useEffect, useMemo, useRef } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { indentUnit } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { Prec } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView, keymap } from '@codemirror/view';
import type { NotebookCellType, ThemeMode } from '@/types';
import { createIntelliSenseExtensions } from '@/utils/codeCompletions';

export interface NotebookCellEditorProps {
  value: string;
  cellType: NotebookCellType;
  theme: ThemeMode;
  fontSize: number;
  autoFocus?: boolean;
  focusSeq?: number;
  onChange: (nextVal: string) => void;
  onFocus?: () => void;
  onRunAndAdvance: () => void;
  onRunInPlace: () => void;
  onRunAndInsertBelow: () => void;
  onSaveShortcut: () => void;
}

const NotebookCellEditor: React.FC<NotebookCellEditorProps> = ({
  value,
  cellType,
  theme,
  fontSize,
  autoFocus = false,
  focusSeq = 0,
  onChange,
  onFocus,
  onRunAndAdvance,
  onRunInPlace,
  onRunAndInsertBelow,
  onSaveShortcut,
}) => {
  const viewRef = useRef<EditorView | null>(null);
  const callbacksRef = useRef({
    onRunAndAdvance,
    onRunInPlace,
    onRunAndInsertBelow,
    onSaveShortcut,
  });
  callbacksRef.current = {
    onRunAndAdvance,
    onRunInPlace,
    onRunAndInsertBelow,
    onSaveShortcut,
  };

  useEffect(() => {
    if (autoFocus && viewRef.current) {
      viewRef.current.focus();
    }
  }, [autoFocus, focusSeq]);

  const extensions = useMemo(() => {
    const isCode = cellType === 'code';
    const langExt = isCode ? python() : markdown();
    const intelli = isCode
      ? createIntelliSenseExtensions('python', () => ({
          siblingModules: [],
          runtimePythonModules: {},
        }))
      : [];

    const shortcutExt = Prec.highest(
      keymap.of([
        {
          key: 'Shift-Enter',
          run: () => {
            callbacksRef.current.onRunAndAdvance();
            return true;
          },
        },
        {
          key: 'Mod-Enter',
          run: () => {
            callbacksRef.current.onRunInPlace();
            return true;
          },
        },
        {
          key: 'Alt-Enter',
          run: () => {
            callbacksRef.current.onRunAndInsertBelow();
            return true;
          },
        },
        {
          key: 'Mod-s',
          run: () => {
            callbacksRef.current.onSaveShortcut();
            return true;
          },
        },
      ])
    );

    const fontTheme = EditorView.theme({
      '&': {
        fontSize: `${Math.max(12, fontSize - 1)}px`,
        backgroundColor: 'transparent',
      },
      '.cm-scroller': {
        fontFamily:
          "'Cascadia Code', 'JetBrains Mono', Consolas, 'Microsoft YaHei', monospace",
        lineHeight: '1.6',
      },
      '.cm-content': {
        padding: '8px 6px',
        minHeight: '42px',
      },
      '.cm-gutters': {
        backgroundColor: 'transparent',
        borderRight: '1px solid var(--dp-border)',
        color: 'var(--dp-text-muted)',
      },
      '&.cm-focused': {
        outline: 'none',
      },
    });

    return [
      shortcutExt,
      indentUnit.of('    '),
      EditorView.lineWrapping,
      langExt,
      ...intelli,
      fontTheme,
    ];
  }, [cellType, fontSize]);

  return (
    <div
      className="dp-cm-host w-full"
      onFocusCapture={() => onFocus?.()}
    >
      <CodeMirror
        value={value}
        theme={theme === 'dark' ? oneDark : 'light'}
        extensions={extensions}
        onChange={onChange}
        onCreateEditor={(view) => {
          viewRef.current = view;
          if (autoFocus) {
            requestAnimationFrame(() => view.focus());
          }
        }}
        placeholder={
          cellType === 'code'
            ? '# 输入 Python 代码 · Shift+Enter 运行并跳到下一单元格 · 支持 matplotlib / pandas / !cmd'
            : '# 输入 Markdown 文档或 LaTeX 公式（$E=mc^2$）· Shift+Enter 渲染预览'
        }
        basicSetup={{
          lineNumbers: cellType === 'code',
          highlightActiveLineGutter: true,
          highlightActiveLine: true,
          foldGutter: false,
          autocompletion: false,
          bracketMatching: true,
          closeBrackets: true,
          indentOnInput: true,
          tabSize: 4,
        }}
      />
    </div>
  );
};

export default NotebookCellEditor;
