import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MarkdownPane } from './MarkdownPane';
import {
  formatMarkdownImageInsertion,
  type MarkdownImageSnippetItem,
} from '@/utils/markdownImageUtils';

let mockIsTauri = false;
const mockReadMarkdownDocument = vi.fn();
const mockSaveTextDocument = vi.fn();
const mockPickSaveDocument = vi.fn();
const mockPickSavePdfFile = vi.fn();
const mockExportMarkdownToPdf = vi.fn();
const mockRevealInExplorer = vi.fn();
const mockPickImageFiles = vi.fn();
const mockImportMarkdownImage = vi.fn();
const mockImportClipboardMarkdownImages = vi.fn();
const mockInspectPath = vi.fn();
const mdTauriListeners = new Map<string, Set<(ev: { payload: unknown }) => void>>();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: unknown }) => void) => {
    let set = mdTauriListeners.get(eventName);
    if (!set) {
      set = new Set();
      mdTauriListeners.set(eventName, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }),
}));

vi.mock('@/api/client', () => ({
  isTauriRuntime: () => mockIsTauri,
  readMarkdownDocument: (...args: unknown[]) => mockReadMarkdownDocument(...args),
  saveTextDocument: (...args: unknown[]) => mockSaveTextDocument(...args),
  pickSaveDocument: (...args: unknown[]) => mockPickSaveDocument(...args),
  pickSavePdfFile: (...args: unknown[]) => mockPickSavePdfFile(...args),
  exportMarkdownToPdf: (...args: unknown[]) => mockExportMarkdownToPdf(...args),
  revealInExplorer: (...args: unknown[]) => mockRevealInExplorer(...args),
  pickImageFiles: (...args: unknown[]) => mockPickImageFiles(...args),
  importMarkdownImage: (...args: unknown[]) => mockImportMarkdownImage(...args),
  importClipboardMarkdownImages: (...args: unknown[]) =>
    mockImportClipboardMarkdownImages(...args),
  inspectPath: (...args: unknown[]) => mockInspectPath(...args),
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
        onPasteImageFiles?: (files: File[]) => void;
        onPasteEmptyClipboardFallback?: () => void;
        onDropImageFiles?: (files: File[]) => void;
        onDropSidebarImagePath?: (filePath: string) => void;
      },
      ref: React.Ref<unknown>
    ) => {
      const valueRef = React.useRef(props.value);
      valueRef.current = props.value;
      const onChangeRef = React.useRef(props.onChange);
      onChangeRef.current = props.onChange;

      React.useImperativeHandle(ref, () => ({
        focus: vi.fn(),
        undo: vi.fn(),
        redo: vi.fn(),
        openSearch: vi.fn(),
        wrapSelection: vi.fn(),
        toggleLinePrefix: vi.fn(),
        insertSnippet: vi.fn(),
        insertImages: (items: MarkdownImageSnippetItem[]) => {
          const cur = valueRef.current;
          const formatted = formatMarkdownImageInsertion(
            cur,
            cur.length,
            cur.length,
            items
          );
          onChangeRef.current(`${cur}${formatted.text}`);
        },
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
          onPaste={(e) => {
            const files = Array.from(e.clipboardData?.files ?? []);
            if (files.length > 0 && props.onPasteImageFiles) {
              e.preventDefault();
              props.onPasteImageFiles(files);
            } else if (
              !e.clipboardData?.getData('text/plain') &&
              props.onPasteEmptyClipboardFallback
            ) {
              e.preventDefault();
              props.onPasteEmptyClipboardFallback();
            }
          }}
          onDrop={(e) => {
            const raw = e.dataTransfer?.getData('application/x-prism-file-path');
            if (raw && props.onDropSidebarImagePath) {
              e.preventDefault();
              const parsed = JSON.parse(raw) as { path: string };
              props.onDropSidebarImagePath(parsed.path);
            }
          }}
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
    mockIsTauri = false;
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

  function renderPane(onDirtyChange = vi.fn(), onOpenLocalPath = vi.fn()) {
    return {
      onDirtyChange,
      onOpenLocalPath,
      ...render(
        <MarkdownPane
          tabId={'D:\\thesis\\口播逐字稿.md'}
          filePath={'D:\\thesis\\口播逐字稿.md'}
          assetBaseUrl=""
          theme="light"
          fontSize={16}
          contentWidth="comfortable"
          isActive
          onOpenLocalPath={onOpenLocalPath}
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

  it('supports Word-style proportional Ctrl+Wheel zoom and toolbar zoom controls in preview mode', async () => {
    renderPane();
    expect(await screen.findByText('原始正文内容。')).toBeTruthy();

    const host = document.querySelector('[data-md-preview-zoom-host="true"]') as HTMLDivElement;
    const outer = document.querySelector('[data-md-zoom-outer="true"]') as HTMLDivElement;
    const surface = document.querySelector('[data-md-zoom-surface="true"]') as HTMLDivElement;
    expect(host).toBeTruthy();
    expect(outer).toBeTruthy();
    expect(surface).toBeTruthy();

    // Default comfortable width is 960px at 100% zoom
    expect(surface.getAttribute('data-md-zoom')).toBe('1');
    expect(outer.style.maxWidth).toBe('960px');

    // Plain wheel without Ctrl must NOT alter zoom or prevent default scrolling
    const plainWheel = new WheelEvent('wheel', {
      deltaY: -120,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      host.dispatchEvent(plainWheel);
    });
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(surface.getAttribute('data-md-zoom')).toBe('1');

    // Ctrl + Wheel up zooms from 100% -> 110% -> 120%, widening outer sheet proportionally like Word
    const zoomIn1 = new WheelEvent('wheel', {
      deltaY: -120,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      host.dispatchEvent(zoomIn1);
    });
    expect(zoomIn1.defaultPrevented).toBe(true);
    expect(surface.getAttribute('data-md-zoom')).toBe('1.1');
    expect(outer.style.maxWidth).toBe('1056px');
    expect(screen.getByText('110%')).toBeTruthy();

    act(() => {
      host.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -120,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(surface.getAttribute('data-md-zoom')).toBe('1.2');
    expect(outer.style.maxWidth).toBe('1152px');

    // Toolbar zoom out and reset buttons
    fireEvent.click(screen.getByRole('button', { name: '缩小预览' }));
    expect(surface.getAttribute('data-md-zoom')).toBe('1.1');

    fireEvent.click(screen.getByRole('button', { name: '放大预览' }));
    expect(surface.getAttribute('data-md-zoom')).toBe('1.2');

    fireEvent.click(document.querySelector('[data-md-zoom-reset="true"]') as HTMLElement);
    expect(surface.getAttribute('data-md-zoom')).toBe('1');
    expect(outer.style.maxWidth).toBe('960px');
  });

  it('lets users adjust page width presets and custom width/margin sliders from the preview toolbar', async () => {
    renderPane();
    expect(await screen.findByText('原始正文内容。')).toBeTruthy();

    const host = document.querySelector('[data-md-preview-zoom-host="true"]') as HTMLDivElement;
    const outer = document.querySelector('[data-md-zoom-outer="true"]') as HTMLDivElement;
    expect(host.style.paddingLeft).toBe('28px');
    expect(host.style.paddingRight).toBe('28px');

    // Open layout popover
    fireEvent.click(document.querySelector('[data-md-layout-btn="true"]') as HTMLElement);
    expect(document.querySelector('[data-md-layout-popover="true"]')).toBeTruthy();

    // Switch presets: 宽版 (1280px) -> 铺满 (none) -> 窄版 (760px)
    fireEvent.click(document.querySelector('[data-md-width-preset="wide1280"]') as HTMLElement);
    expect(outer.style.maxWidth).toBe('1280px');

    fireEvent.click(document.querySelector('[data-md-width-preset="full"]') as HTMLElement);
    expect(outer.style.maxWidth).toBe('none');

    fireEvent.click(document.querySelector('[data-md-width-preset="narrow"]') as HTMLElement);
    expect(outer.style.maxWidth).toBe('760px');

    // Adjust custom width & side margin sliders
    const widthSlider = screen.getByLabelText('版心最大宽度') as HTMLInputElement;
    fireEvent.change(widthSlider, { target: { value: '1400' } });
    expect(outer.style.maxWidth).toBe('1400px');

    const marginSlider = screen.getByLabelText('左右安全边距') as HTMLInputElement;
    fireEvent.change(marginSlider, { target: { value: '16' } });
    expect(host.style.paddingLeft).toBe('16px');
    expect(host.style.paddingRight).toBe('16px');

    // Reset restores defaults (comfortable 960px + 28px side margin)
    fireEvent.click(screen.getByRole('button', { name: /恢复默认/ }));
    expect(outer.style.maxWidth).toBe('960px');
    expect(host.style.paddingLeft).toBe('28px');
    expect(host.style.paddingRight).toBe('28px');
  });

  it('supports Word-style Insert Image popover (URL, clipboard paste, storage policy) and Explorer/Sidebar drops', async () => {
    mockIsTauri = true;
    mockPickImageFiles.mockResolvedValueOnce(['D:\\desktop\\picked_fig.png']);
    mockImportClipboardMarkdownImages.mockResolvedValueOnce([
      {
        savedPath: 'D:\\thesis\\images\\shot_01.png',
        slashPath: 'D:/thesis/images/shot_01.png',
        relativePath: 'images/shot_01.png',
        markdownHref: 'images/shot_01.png',
        altText: '图片说明',
        copied: true,
      },
    ]);
    mockImportMarkdownImage.mockImplementation(
      async (opts: { sourcePath?: string; copyMode?: string }) => {
        const isPicked = opts.sourcePath?.includes('picked_fig.png');
        const name = isPicked ? 'picked_fig' : 'fig1';
        return {
          savedPath: `D:\\thesis\\images\\${name}.png`,
          slashPath: `D:/thesis/images/${name}.png`,
          relativePath:
            opts.copyMode === 'relative_only'
              ? `../exports/${name}.png`
              : `images/${name}.png`,
          markdownHref:
            opts.copyMode === 'relative_only'
              ? `../exports/${name}.png`
              : `images/${name}.png`,
          altText: name,
          copied: opts.copyMode !== 'relative_only',
        };
      }
    );

    const { onDirtyChange } = renderPane();
    expect(await screen.findByText('原始正文内容。')).toBeTruthy();

    // Switch to split mode and open Insert Image popover
    fireEvent.click(document.querySelector('[data-md-mode="split"]') as HTMLElement);
    const editor = (await screen.findByTestId('mock-md-editor')) as HTMLTextAreaElement;

    fireEvent.click(document.querySelector('[data-md-insert-image-btn="true"]') as HTMLElement);
    expect(document.querySelector('[data-md-image-popover="true"]')).toBeTruthy();

    // 1. Insert image URL with caption
    fireEvent.change(screen.getByLabelText('图片链接地址'), {
      target: { value: 'https://example.com/fig 1 (final).png' },
    });
    fireEvent.change(screen.getByLabelText('图片说明文字'), {
      target: { value: '图 1 架构图' },
    });
    fireEvent.click(document.querySelector('[data-md-insert-url-submit="true"]') as HTMLElement);

    expect(editor.value).toContain(
      '![图 1 架构图](https://example.com/fig%201%20%28final%29.png)'
    );
    expect(onDirtyChange).toHaveBeenLastCalledWith('D:\\thesis\\口播逐字稿.md', true);

    // 2. Pick local image via native multi-select dialog
    fireEvent.click(document.querySelector('[data-md-insert-image-btn="true"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-md-pick-local-images="true"]') as HTMLElement);

    await waitFor(() => {
      expect(mockPickImageFiles).toHaveBeenCalledWith('D:\\thesis');
      expect(editor.value).toContain('![picked_fig](images/picked_fig.png)');
    });

    // 3. Re-open popover, switch storage mode to relative_only, and trigger clipboard paste
    fireEvent.click(document.querySelector('[data-md-insert-image-btn="true"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-md-image-mode="relative_only"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-md-paste-clipboard-image="true"]') as HTMLElement);

    await waitFor(() => {
      expect(mockImportClipboardMarkdownImages).toHaveBeenCalledWith(
        'D:\\thesis\\口播逐字稿.md',
        'relative_only'
      );
    });
    await waitFor(() => {
      expect(editor.value).toContain('![图片说明](images/shot_01.png)');
    });

    // 4. Simulate Windows Explorer image drop forwarded from PrismWorkbench
    act(() => {
      window.dispatchEvent(
        new CustomEvent('prism://insert-markdown-images', {
          detail: {
            tabId: 'D:\\thesis\\口播逐字稿.md',
            paths: ['D:\\exports\\fig1.png'],
          },
        })
      );
    });

    await waitFor(() => {
      expect(mockImportMarkdownImage).toHaveBeenCalledWith({
        markdownPath: 'D:\\thesis\\口播逐字稿.md',
        sourcePath: 'D:\\exports\\fig1.png',
        copyMode: 'relative_only',
      });
    });
    await waitFor(() => {
      expect(editor.value).toContain('![fig1](../exports/fig1.png)');
    });
  });

  it('exports Markdown directly to PDF via Save-As picker and same-directory quick export with quick-open banner', async () => {
    mockIsTauri = true;
    mockPickSavePdfFile.mockResolvedValueOnce('D:\\exports\\自定义导出.pdf');
    mockExportMarkdownToPdf.mockImplementation(
      async (params: { outputPdfPath: string }) => {
        const clean = params.outputPdfPath.replace(/\\/g, '/');
        return {
          pdfPath: params.outputPdfPath,
          slashPath: clean,
          fileName: clean.split('/').pop() || 'out.pdf',
          sizeBytes: 64200,
          engineName: 'Microsoft Edge',
          elapsedMs: 820,
        };
      }
    );

    const { onOpenLocalPath } = renderPane();
    expect(await screen.findByText('原始正文内容。')).toBeTruthy();

    // Make an unsaved edit in split mode so we verify PDF export captures latest draft content
    fireEvent.click(document.querySelector('[data-md-mode="split"]') as HTMLElement);
    const editor = (await screen.findByTestId('mock-md-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, {
      target: { value: '# 第 1 页\n\n未保存但最新润色的 PDF 正文。' },
    });

    // Open Export PDF popover & customize options
    fireEvent.click(document.querySelector('[data-md-export-pdf-btn="true"]') as HTMLElement);
    expect(document.querySelector('[data-md-export-pdf-popover="true"]')).toBeTruthy();

    fireEvent.click(document.querySelector('[data-md-pdf-size="Letter"]') as HTMLElement);
    fireEvent.click(
      document.querySelector('[data-md-pdf-orientation="landscape"]') as HTMLElement
    );
    fireEvent.click(document.querySelector('[data-md-pdf-theme="sepia"]') as HTMLElement);

    // 1. Export via native Save PDF dialog
    fireEvent.click(document.querySelector('[data-md-export-pdf-pick="true"]') as HTMLElement);

    await waitFor(() => {
      expect(mockPickSavePdfFile).toHaveBeenCalledWith('D:\\thesis', '口播逐字稿.pdf');
      expect(mockExportMarkdownToPdf).toHaveBeenCalledTimes(1);
    });

    const firstCall = mockExportMarkdownToPdf.mock.calls[0][0] as {
      htmlDocument: string;
      outputPdfPath: string;
      markdownPath: string;
    };
    expect(firstCall.outputPdfPath).toBe('D:\\exports\\自定义导出.pdf');
    expect(firstCall.markdownPath).toBe('D:\\thesis\\口播逐字稿.md');
    expect(firstCall.htmlDocument).toContain('未保存但最新润色的 PDF 正文。');
    expect(firstCall.htmlDocument).toContain('size: Letter landscape;');
    expect(firstCall.htmlDocument).toContain('data-theme="sepia"');

    // Success banner appears with Open in Workbench + Reveal in Explorer actions
    await waitFor(() => {
      const banner = document.querySelector('[data-md-exported-pdf-banner="true"]');
      expect(banner?.textContent).toContain('自定义导出.pdf');
    });
    fireEvent.click(document.querySelector('[data-md-exported-pdf-open="true"]') as HTMLElement);
    expect(onOpenLocalPath).toHaveBeenCalledWith('D:\\exports\\自定义导出.pdf');

    fireEvent.click(
      document.querySelector('[data-md-exported-pdf-reveal="true"]') as HTMLElement
    );
    expect(mockRevealInExplorer).toHaveBeenCalledWith('D:\\exports\\自定义导出.pdf');

    // 2. Quick one-click export to sibling directory (no Save dialog needed)
    fireEvent.click(document.querySelector('[data-md-export-pdf-btn="true"]') as HTMLElement);
    fireEvent.click(
      document.querySelector('[data-md-export-pdf-quick="true"]') as HTMLElement
    );

    await waitFor(() => {
      expect(mockExportMarkdownToPdf).toHaveBeenCalledTimes(2);
    });
    expect(mockPickSavePdfFile).toHaveBeenCalledTimes(1);
    const secondCall = mockExportMarkdownToPdf.mock.calls[1][0] as {
      outputPdfPath: string;
    };
    expect(secondCall.outputPdfPath).toBe('D:\\thesis\\口播逐字稿.pdf');
  });

  it('auto-refreshes only the modified embedded image when an external agent overwrites a figure on disk', async () => {
    mockIsTauri = true;
    mdTauriListeners.clear();
    mockReadMarkdownDocument.mockResolvedValue({
      name: 'paper.md',
      path: 'D:\\thesis\\paper.md',
      slashPath: 'D:/thesis/paper.md',
      parentSlashPath: 'D:/thesis',
      content: '# 论文\n\n![图1](images/fig1.png)\n\n![图2](images/fig2.png)',
      sizeBytes: 120,
      modifiedMs: 1700000000000,
    });

    const mtimes: Record<string, number> = {
      'd:/thesis/images/fig1.png': 1700000001000,
      'd:/thesis/images/fig2.png': 1700000001000,
    };
    mockInspectPath.mockImplementation(async (p: string) => {
      const slash = p.replace(/\\/g, '/');
      return {
        name: slash.split('/').pop() || 'img.png',
        path: p,
        slashPath: slash,
        kind: 'image',
        sizeBytes: 51200,
        modifiedMs: mtimes[slash.toLowerCase()] ?? 1700000001000,
      };
    });

    render(
      <MarkdownPane
        tabId="D:\\thesis\\paper.md"
        filePath="D:\\thesis\\paper.md"
        initialName="paper.md"
        assetBaseUrl="http://127.0.0.1:45678/fs/tok"
        theme="light"
        fontSize={16}
        contentWidth="comfortable"
        isActive={true}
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

    const img1 = (await screen.findByAltText('图1')) as HTMLImageElement;
    const img2 = screen.getByAltText('图2') as HTMLImageElement;
    expect(img1.getAttribute('src')).toBe(
      'http://127.0.0.1:45678/fs/tok/D:/thesis/images/fig1.png'
    );
    expect(img2.getAttribute('src')).toBe(
      'http://127.0.0.1:45678/fs/tok/D:/thesis/images/fig2.png'
    );

    // Wait for initial metadata baseline seed
    await waitFor(() => {
      expect(mockInspectPath).toHaveBeenCalledTimes(2);
    });

    // External agent regenerates ONLY fig1.png without editing paper.md
    mtimes['d:/thesis/images/fig1.png'] = 1700000099000;
    await act(async () => {
      const cbs = mdTauriListeners.get('workspace-file-modified');
      cbs?.forEach((cb) =>
        cb({
          payload: {
            rootPath: 'D:\\thesis',
            paths: ['D:\\thesis\\images\\fig1.png'],
          },
        })
      );
      await new Promise((r) => setTimeout(r, 240));
    });

    await waitFor(() => {
      const refreshed1 = screen.getByAltText('图1') as HTMLImageElement;
      expect(refreshed1.getAttribute('src')).toBe(
        'http://127.0.0.1:45678/fs/tok/D:/thesis/images/fig1.png?v=1700000099000'
      );
    });
    // Untouched fig2.png stays cleanly without unnecessary cache-bust
    const untouched2 = screen.getByAltText('图2') as HTMLImageElement;
    expect(untouched2.getAttribute('src')).toBe(
      'http://127.0.0.1:45678/fs/tok/D:/thesis/images/fig2.png'
    );
  });
});
