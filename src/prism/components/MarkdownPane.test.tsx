import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MarkdownPane } from './MarkdownPane';

const mockReadMarkdownDocument = vi.fn();
const mockSaveTextDocument = vi.fn();
const mockPickSaveDocument = vi.fn();

vi.mock('@/api/client', () => ({
  isTauriRuntime: () => false,
  readMarkdownDocument: (...args: unknown[]) => mockReadMarkdownDocument(...args),
  saveTextDocument: (...args: unknown[]) => mockSaveTextDocument(...args),
  pickSaveDocument: (...args: unknown[]) => mockPickSaveDocument(...args),
  openInContextVault: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-shell', () => ({
  open: vi.fn(),
}));

let mockEditorAnchor = { ratio: 0, topLine: 1, cursorLine: 1, totalLines: 10 };
const mockScrollToLineAtTop = vi.fn();
const mockSetScrollRatio = vi.fn();

// Lightweight test double for CodeMirror 6 lazy chunk so jsdom tests stay deterministic and fast
vi.mock('@/components/MarkdownSourceEditor', () => {
  const MockEditor = React.forwardRef(
    (
      props: {
        value: string;
        onChange: (val: string) => void;
        onSaveShortcut?: () => void;
        onEditorReady?: () => void;
      },
      ref: React.Ref<unknown>
    ) => {
      React.useImperativeHandle(ref, () => ({
        focus: vi.fn(),
        undo: vi.fn(),
        redo: vi.fn(),
        openSearch: vi.fn(),
        wrapSelection: vi.fn(),
        toggleLinePrefix: vi.fn(),
        insertSnippet: vi.fn(),
        jumpToLine: vi.fn(),
        scrollToLineAtTop: mockScrollToLineAtTop,
        setScrollRatio: mockSetScrollRatio,
        getScrollAnchor: () => mockEditorAnchor,
      }));
      React.useEffect(() => {
        props.onEditorReady?.();
      }, [props.onEditorReady]);
      return (
        <textarea
          data-testid="mock-md-editor"
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              props.onSaveShortcut?.();
            }
          }}
        />
      );
    }
  );
  MockEditor.displayName = 'MockMarkdownSourceEditor';
  return { default: MockEditor };
});

describe('MarkdownPane native edit, split live preview, and direct save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockEditorAnchor = { ratio: 0, topLine: 1, cursorLine: 1, totalLines: 10 };

    mockReadMarkdownDocument.mockResolvedValue({
      name: '口播逐字稿.md',
      path: 'D:\\thesis\\口播逐字稿.md',
      slashPath: 'D:/thesis/口播逐字稿.md',
      parentSlashPath: 'D:/thesis',
      language: 'markdown',
      content: '# 第 1 页\n\n原始正文内容。',
      sizeBytes: 36,
      modifiedMs: 1700000000000,
    });

    mockSaveTextDocument.mockImplementation(async (p: string, content: string) => ({
      path: p,
      slashPath: p.replace(/\\/g, '/'),
      name: '口播逐字稿.md',
      sizeBytes: new Blob([content]).size,
      modifiedMs: Date.now(),
    }));
  });

  function renderPane(onDirtyChange = vi.fn()) {
    return {
      onDirtyChange,
      ...render(
        <MarkdownPane
          tabId={'D:\\thesis\\口播逐字稿.md'}
          filePath={'D:\\thesis\\口播逐字稿.md'}
          assetBaseUrl=""
          theme="light"
          fontSize={16}
          contentWidth="comfortable"
          isActive
          onOpenLocalPath={vi.fn()}
          runtimes={[]}
          preferredPython={null}
          onChangePreferredPython={vi.fn()}
          isRunning={false}
          onRunCode={vi.fn()}
          onStopRun={vi.fn()}
          onDirtyChange={onDirtyChange}
        />
      ),
    };
  }

  it('keeps sticky toolbar visible, supports live split editing, preserves unsaved edits across mode switches, and saves to native file', async () => {
    const { onDirtyChange } = renderPane();

    // Initially renders preview with sticky mode switcher
    expect(await screen.findByText('原始正文内容。')).toBeTruthy();
    expect(document.querySelector('[data-md-sticky-toolbar="true"]')).toBeTruthy();

    // Switch to Split mode (source + live preview)
    fireEvent.click(document.querySelector('[data-md-mode="split"]') as HTMLElement);
    const editor = (await screen.findByTestId('mock-md-editor')) as HTMLTextAreaElement;
    expect(editor.value).toContain('原始正文内容。');

    // Edit native Markdown content
    const nextContent = '# 第 1 页（已润色）\n\n更新后的口播正文。';
    fireEvent.change(editor, { target: { value: nextContent } });

    // Live preview updates and dirty badge appears
    expect(await screen.findByText('更新后的口播正文。')).toBeTruthy();
    expect(document.querySelector('[data-md-dirty-badge="true"]')).toBeTruthy();
    expect(onDirtyChange).toHaveBeenLastCalledWith('D:\\thesis\\口播逐字稿.md', true);

    // Switch to pure Preview mode WITHOUT saving -> edits must NOT be lost!
    fireEvent.click(document.querySelector('[data-md-mode="preview"]') as HTMLElement);
    expect(screen.getByText('更新后的口播正文。')).toBeTruthy();
    expect(document.querySelector('[data-md-dirty-badge="true"]')).toBeTruthy();

    // Save directly to native file via Save button
    fireEvent.click(document.querySelector('[data-md-save-btn="true"]') as HTMLElement);
    await waitFor(() => {
      expect(mockSaveTextDocument).toHaveBeenCalledWith(
        'D:\\thesis\\口播逐字稿.md',
        nextContent
      );
    });
    expect(await screen.findByText('已保存到原文件')).toBeTruthy();
    expect(document.querySelector('[data-md-dirty-badge="true"]')).toBeNull();
    expect(onDirtyChange).toHaveBeenLastCalledWith('D:\\thesis\\口播逐字稿.md', false);
  });

  it('supports Ctrl+E toggle to split edit and Ctrl+S direct save to native file', async () => {
    renderPane();
    expect(await screen.findByText('原始正文内容。')).toBeTruthy();

    // Press Ctrl+E -> toggles from preview to split mode
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
    const editor = (await screen.findByTestId('mock-md-editor')) as HTMLTextAreaElement;

    const updated = '# 快捷键测试\n\nCtrl+S 保存内容';
    fireEvent.change(editor, { target: { value: updated } });

    // Press Ctrl+S -> saves directly to native disk file
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => {
      expect(mockSaveTextDocument).toHaveBeenCalledWith(
        'D:\\thesis\\口播逐字稿.md',
        updated
      );
    });
  });

  it('auto-opens brand-new empty Markdown files directly in split edit mode', async () => {
    mockReadMarkdownDocument.mockResolvedValueOnce({
      name: '新建笔记.md',
      path: 'D:\\thesis\\新建笔记.md',
      slashPath: 'D:/thesis/新建笔记.md',
      parentSlashPath: 'D:/thesis',
      language: 'markdown',
      content: '',
      sizeBytes: 0,
      modifiedMs: 1700000000000,
    });

    render(
      <MarkdownPane
        tabId={'D:\\thesis\\新建笔记.md'}
        filePath={'D:\\thesis\\新建笔记.md'}
        assetBaseUrl=""
        theme="light"
        fontSize={16}
        contentWidth="comfortable"
        isActive
        onOpenLocalPath={vi.fn()}
        runtimes={[]}
        preferredPython={null}
        onChangePreferredPython={vi.fn()}
        isRunning={false}
        onRunCode={vi.fn()}
        onStopRun={vi.fn()}
      />
    );

    expect(await screen.findByTestId('mock-md-editor')).toBeTruthy();
    expect(screen.getByText('当前 Markdown 文档为空')).toBeTruthy();
  });

  it('preserves reading/editing scroll position when switching from source edit to preview instead of jumping back to page 1', async () => {
    mockReadMarkdownDocument.mockResolvedValueOnce({
      name: '长文档.md',
      path: 'D:\\thesis\\长文档.md',
      slashPath: 'D:/thesis/长文档.md',
      parentSlashPath: 'D:/thesis',
      language: 'markdown',
      content: [
        '# 第 1 页',
        '第一页内容',
        '',
        '## 第 2 页',
        '第二页内容',
        '',
        '## 第 3 页',
        '第三页正在编辑的内容',
        '',
        '## 第 4 页',
        '第四页尾声',
      ].join('\n'),
      sizeBytes: 120,
      modifiedMs: 1700000000000,
    });

    renderPane();
    expect(await screen.findByText('第三页正在编辑的内容')).toBeTruthy();

    // Enter full source edit mode and simulate user scrolled/editing around line 8 (ratio 0.65)
    fireEvent.click(document.querySelector('[data-md-mode="source"]') as HTMLElement);
    await screen.findByTestId('mock-md-editor');
    mockEditorAnchor = { ratio: 0.65, topLine: 8, cursorLine: 8, totalLines: 11 };

    // Switch back to Preview mode -> simulate realistic scrollHeight on jsdom preview container
    fireEvent.click(document.querySelector('[data-md-mode="preview"]') as HTMLElement);
    const scrollEl = document.querySelector('.dp-print-scroll') as HTMLDivElement;
    expect(scrollEl).toBeTruthy();
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 2400, configurable: true });
    Object.defineProperty(scrollEl, 'clientHeight', { value: 600, configurable: true });

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBeGreaterThan(500);
    });
  });

  it('auto-reloads open Markdown document when Agent updates the file on disk, and warns cleanly if local edits are unsaved', async () => {
    const { rerender } = render(
      <MarkdownPane
        tabId={'D:\\thesis\\口播逐字稿.md'}
        filePath={'D:\\thesis\\口播逐字稿.md'}
        assetBaseUrl=""
        theme="light"
        fontSize={16}
        contentWidth="comfortable"
        isActive
        externalCheckTick={0}
        onOpenLocalPath={vi.fn()}
        runtimes={[]}
        preferredPython={null}
        onChangePreferredPython={vi.fn()}
        isRunning={false}
        onRunCode={vi.fn()}
        onStopRun={vi.fn()}
      />
    );

    expect(await screen.findByText('原始正文内容。')).toBeTruthy();

    // Agent modifies the Markdown file on disk and bumps externalCheckTick
    mockReadMarkdownDocument.mockResolvedValueOnce({
      name: '口播逐字稿.md',
      path: 'D:\\thesis\\口播逐字稿.md',
      slashPath: 'D:/thesis/口播逐字稿.md',
      parentSlashPath: 'D:/thesis',
      language: 'markdown',
      content: '# 第 1 页\n\nAgent 刚刚更新的最新内容。',
      sizeBytes: 48,
      modifiedMs: 1700000005000,
    });

    rerender(
      <MarkdownPane
        tabId={'D:\\thesis\\口播逐字稿.md'}
        filePath={'D:\\thesis\\口播逐字稿.md'}
        assetBaseUrl=""
        theme="light"
        fontSize={16}
        contentWidth="comfortable"
        isActive
        externalCheckTick={1}
        onOpenLocalPath={vi.fn()}
        runtimes={[]}
        preferredPython={null}
        onChangePreferredPython={vi.fn()}
        isRunning={false}
        onRunCode={vi.fn()}
        onStopRun={vi.fn()}
      />
    );

    expect(await screen.findByText('Agent 刚刚更新的最新内容。')).toBeTruthy();
    expect(screen.getByText('已同步最新修改')).toBeTruthy();

    // Now make a local unsaved edit, then simulate another Agent edit -> must NOT overwrite unsaved edits silently
    fireEvent.click(document.querySelector('[data-md-mode="split"]') as HTMLElement);
    const editor = (await screen.findByTestId('mock-md-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# 我的未保存草稿' } });

    mockReadMarkdownDocument.mockResolvedValueOnce({
      name: '口播逐字稿.md',
      path: 'D:\\thesis\\口播逐字稿.md',
      slashPath: 'D:/thesis/口播逐字稿.md',
      parentSlashPath: 'D:/thesis',
      language: 'markdown',
      content: '# 第 1 页\n\nAgent 第二次写入。',
      sizeBytes: 44,
      modifiedMs: 1700000009000,
    });

    rerender(
      <MarkdownPane
        tabId={'D:\\thesis\\口播逐字稿.md'}
        filePath={'D:\\thesis\\口播逐字稿.md'}
        assetBaseUrl=""
        theme="light"
        fontSize={16}
        contentWidth="comfortable"
        isActive
        externalCheckTick={2}
        onOpenLocalPath={vi.fn()}
        runtimes={[]}
        preferredPython={null}
        onChangePreferredPython={vi.fn()}
        isRunning={false}
        onRunCode={vi.fn()}
        onStopRun={vi.fn()}
      />
    );

    expect(await screen.findByText(/检测到磁盘上的原 Markdown 文件已被外部程序更新/)).toBeTruthy();
    expect(editor.value).toBe('# 我的未保存草稿');
  });
});
