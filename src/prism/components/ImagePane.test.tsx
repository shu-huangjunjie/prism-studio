import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FileTreeNode } from '@/types';
import { findSiblingImagesInTrees } from '@/utils/workspaceUtils';
import { ImagePane, type ImageGalleryItem } from './ImagePane';

let mockIsTauri = false;
const mockInspectPath = vi.fn();
const tauriListeners = new Map<string, Set<(ev: { payload: unknown }) => void>>();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: unknown }) => void) => {
    let set = tauriListeners.get(eventName);
    if (!set) {
      set = new Set();
      tauriListeners.set(eventName, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }),
}));

vi.mock('@/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/api/client')>('@/api/client');
  return {
    ...actual,
    isTauriRuntime: () => mockIsTauri,
    inspectPath: (...args: unknown[]) => mockInspectPath(...args),
  };
});

beforeEach(() => {
  mockIsTauri = false;
  mockInspectPath.mockReset();
  tauriListeners.clear();
});

afterEach(cleanup);

const SIBLING_IMAGES: ImageGalleryItem[] = [
  {
    path: 'D:\\huangjunjie\\figs\\fig1.png',
    slashPath: 'D:/huangjunjie/figs/fig1.png',
    name: 'fig1.png',
    sizeBytes: 102400,
  },
  {
    path: 'D:\\huangjunjie\\figs\\fig2.png',
    slashPath: 'D:/huangjunjie/figs/fig2.png',
    name: 'fig2.png',
    sizeBytes: 204800,
  },
  {
    path: 'D:\\huangjunjie\\figs\\fig3.png',
    slashPath: 'D:/huangjunjie/figs/fig3.png',
    name: 'fig3.png',
    sizeBytes: 307200,
  },
];

describe('ImagePane zoom behavior', () => {
  it('prevents native page zoom on Ctrl+Wheel and scales the image with shrink-0 dimensions', () => {
    const { container } = render(
      <ImagePane
        filePath={'D:\\huangjunjie\\tundish_design\\plot.svg'}
        slashPath="D:/huangjunjie/tundish_design/plot.svg"
        name="plot.svg"
        sizeBytes={147000}
        assetBaseUrl="http://127.0.0.1:45678"
      />
    );

    const img = screen.getByAltText('plot.svg') as HTMLImageElement;
    Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
    Object.defineProperty(img, 'clientWidth', { value: 1200, configurable: true });
    fireEvent.load(img);

    expect(screen.getByText('1200 × 600')).toBeTruthy();
    expect(screen.getByText('适应')).toBeTruthy();

    const viewport = container.querySelector('.overflow-auto') as HTMLDivElement;
    const wheelEvent = new WheelEvent('wheel', {
      deltaY: -120,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      viewport.dispatchEvent(wheelEvent);
    });

    // Must cancel native WebView2 zoom
    expect(wheelEvent.defaultPrevented).toBe(true);
    // Zoom label updates and explicit pixel width/height grows beyond 100%
    expect(screen.getByText('115%')).toBeTruthy();
    expect(img.style.width).toBe('1380px');
    expect(img.style.height).toBe('690px');
    expect(img.className).toContain('shrink-0');

    // Double click resets back to fit
    fireEvent.doubleClick(img);
    expect(screen.getByText('适应')).toBeTruthy();
  });

  it('uses true 1:1 physical pixels on HiDPI screens (e.g. 175% DPI) and exposes 1:1 and 超清 controls for PNGs', () => {
    const prevDpr = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', {
      value: 1.75,
      configurable: true,
    });

    try {
      render(
        <ImagePane
          filePath={'D:\\huangjunjie\\figs\\pilot_fig2_unseen_700A_visual_pk.png'}
          slashPath="D:/huangjunjie/figs/pilot_fig2_unseen_700A_visual_pk.png"
          name="pilot_fig2_unseen_700A_visual_pk.png"
          sizeBytes={1039000}
          assetBaseUrl="http://127.0.0.1:45678"
        />
      );

      const img = screen.getByAltText(
        'pilot_fig2_unseen_700A_visual_pk.png'
      ) as HTMLImageElement;
      expect(img.getAttribute('crossorigin')).toBe('anonymous');

      Object.defineProperty(img, 'naturalWidth', { value: 5433, configurable: true });
      Object.defineProperty(img, 'naturalHeight', { value: 2914, configurable: true });
      fireEvent.load(img);

      expect(screen.getByText('5433 × 2914')).toBeTruthy();
      expect(document.querySelector('[data-image-sharp-toggle="true"]')).toBeTruthy();

      // Click 1:1 -> renders at 5433 / 1.75 CSS px (true 1:1 physical pixels, avoiding 175% upscaling blur)
      fireEvent.click(screen.getByRole('button', { name: '1:1' }));
      expect(screen.getByText('100%')).toBeTruthy();
      expect(parseFloat(img.style.width)).toBeCloseTo(5433 / 1.75, 1);
      expect(parseFloat(img.style.height)).toBeCloseTo(2914 / 1.75, 1);
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', {
        value: prevDpr,
        configurable: true,
      });
    }
  });
});

describe('ImagePane keyboard and gallery navigation', () => {
  it('switches to next/previous sibling image via ArrowDown/ArrowUp/ArrowRight/ArrowLeft and toolbar controls', () => {
    const onNavigateImage = vi.fn();

    render(
      <ImagePane
        filePath={SIBLING_IMAGES[0].path}
        slashPath={SIBLING_IMAGES[0].slashPath}
        name={SIBLING_IMAGES[0].name}
        sizeBytes={SIBLING_IMAGES[0].sizeBytes}
        assetBaseUrl="http://127.0.0.1:45678"
        isActive={true}
        siblingImages={SIBLING_IMAGES}
        onNavigateImage={onNavigateImage}
      />
    );

    expect(screen.getByText('1 / 3')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(onNavigateImage).toHaveBeenLastCalledWith(SIBLING_IMAGES[1]);

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNavigateImage).toHaveBeenLastCalledWith(SIBLING_IMAGES[1]);

    // Wraps around cleanly from first image to last image on ArrowUp / ArrowLeft
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(onNavigateImage).toHaveBeenLastCalledWith(SIBLING_IMAGES[2]);

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(onNavigateImage).toHaveBeenLastCalledWith(SIBLING_IMAGES[2]);

    // Toolbar prev/next buttons also navigate
    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }));
    expect(onNavigateImage).toHaveBeenLastCalledWith(SIBLING_IMAGES[1]);

    fireEvent.click(screen.getByRole('button', { name: '上一张图片' }));
    expect(onNavigateImage).toHaveBeenLastCalledWith(SIBLING_IMAGES[2]);
  });

  it('ignores arrow keys when pane is inactive, inside text inputs, or when Sidebar tree handles ArrowDown/ArrowUp', () => {
    const onNavigateImage = vi.fn();

    const { rerender } = render(
      <div>
        <input aria-label="search-box" />
        <div data-sidebar-tree="true" tabIndex={0} data-testid="sidebar-tree" />
        <ImagePane
          filePath={SIBLING_IMAGES[0].path}
          slashPath={SIBLING_IMAGES[0].slashPath}
          name={SIBLING_IMAGES[0].name}
          assetBaseUrl="http://127.0.0.1:45678"
          isActive={true}
          siblingImages={SIBLING_IMAGES}
          onNavigateImage={onNavigateImage}
        />
      </div>
    );

    // Focused text input must not trigger image switch
    const input = screen.getByLabelText('search-box');
    input.focus();
    fireEvent.keyDown(input, { key: 'ArrowDown', bubbles: true });
    expect(onNavigateImage).not.toHaveBeenCalled();

    // Focused sidebar tree handles ArrowDown/ArrowUp itself (prevents double-stepping)
    const tree = screen.getByTestId('sidebar-tree');
    tree.focus();
    fireEvent.keyDown(tree, { key: 'ArrowDown', bubbles: true });
    fireEvent.keyDown(tree, { key: 'ArrowUp', bubbles: true });
    expect(onNavigateImage).not.toHaveBeenCalled();

    // ArrowRight still works even when sidebar tree holds focus
    fireEvent.keyDown(tree, { key: 'ArrowRight', bubbles: true });
    expect(onNavigateImage).toHaveBeenCalledTimes(1);
    expect(onNavigateImage).toHaveBeenLastCalledWith(SIBLING_IMAGES[1]);

    // Inactive pane must ignore all arrow keys
    onNavigateImage.mockClear();
    (document.activeElement as HTMLElement)?.blur();
    rerender(
      <div>
        <ImagePane
          filePath={SIBLING_IMAGES[0].path}
          slashPath={SIBLING_IMAGES[0].slashPath}
          name={SIBLING_IMAGES[0].name}
          assetBaseUrl="http://127.0.0.1:45678"
          isActive={false}
          siblingImages={SIBLING_IMAGES}
          onNavigateImage={onNavigateImage}
        />
      </div>
    );
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(onNavigateImage).not.toHaveBeenCalled();
  });

  it('findSiblingImagesInTrees returns only sibling image files in directory order', () => {
    const root: FileTreeNode = {
      name: 'proj',
      path: 'D:\\proj',
      slashPath: 'D:/proj',
      kind: 'folder',
      sizeBytes: 0,
      children: [
        {
          name: 'png',
          path: 'D:\\proj\\png',
          slashPath: 'D:/proj/png',
          kind: 'folder',
          sizeBytes: 0,
          children: [
            {
              name: 'README.md',
              path: 'D:\\proj\\png\\README.md',
              slashPath: 'D:/proj/png/README.md',
              kind: 'markdown',
              sizeBytes: 100,
              children: [],
            },
            {
              name: 'fig1.png',
              path: 'D:\\proj\\png\\fig1.png',
              slashPath: 'D:/proj/png/fig1.png',
              kind: 'image',
              sizeBytes: 1000,
              children: [],
            },
            {
              name: 'fig2.png',
              path: 'D:\\proj\\png\\fig2.png',
              slashPath: 'D:/proj/png/fig2.png',
              kind: 'image',
              sizeBytes: 2000,
              children: [],
            },
          ],
        },
      ],
    };

    const siblings = findSiblingImagesInTrees([root], 'd:/proj/png/fig1.png');
    expect(siblings.map((n) => n.name)).toEqual(['fig1.png', 'fig2.png']);
  });
});

describe('ImagePane real-time external image reload', () => {
  it('auto-reloads image URL and file size when workspace-file-modified or externalCheckTick detects disk changes', async () => {
    mockIsTauri = true;
    let currentMtime = 1700000001000;
    let currentSize = 102400;
    mockInspectPath.mockImplementation(async (p: string) => ({
      name: 'fig1.png',
      path: p,
      slashPath: p.replace(/\\/g, '/'),
      kind: 'image',
      sizeBytes: currentSize,
      modifiedMs: currentMtime,
    }));

    const { rerender } = render(
      <ImagePane
        filePath={SIBLING_IMAGES[0].path}
        slashPath={SIBLING_IMAGES[0].slashPath}
        name={SIBLING_IMAGES[0].name}
        sizeBytes={102400}
        assetBaseUrl="http://127.0.0.1:45678/fs/tok"
        isActive={true}
        externalCheckTick={0}
      />
    );

    await waitFor(() => {
      expect(mockInspectPath).toHaveBeenCalledTimes(1);
    });
    const imgBefore = screen.getByAltText('fig1.png') as HTMLImageElement;
    expect(imgBefore.getAttribute('src')).toBe(
      'http://127.0.0.1:45678/fs/tok/D:/huangjunjie/figs/fig1.png?v=0'
    );

    // 1. Simulate external Agent overwriting fig1.png -> kernel watcher emits workspace-file-modified
    currentMtime = 1700000005000;
    currentSize = 204800;
    await act(async () => {
      const cbs = tauriListeners.get('workspace-file-modified');
      cbs?.forEach((cb) =>
        cb({
          payload: {
            rootPath: 'D:\\huangjunjie',
            paths: ['D:\\huangjunjie\\figs\\fig1.png'],
          },
        })
      );
      await new Promise((r) => setTimeout(r, 200));
    });

    await waitFor(() => {
      const imgAfter = screen.getByAltText('fig1.png') as HTMLImageElement;
      expect(imgAfter.getAttribute('src')).toContain('?v=1700000005000');
    });
    expect(screen.getByText('200.0 KB')).toBeTruthy();

    // 2. Simulate another external overwrite caught via window focus / externalCheckTick
    currentMtime = 1700000009000;
    currentSize = 307200;
    rerender(
      <ImagePane
        filePath={SIBLING_IMAGES[0].path}
        slashPath={SIBLING_IMAGES[0].slashPath}
        name={SIBLING_IMAGES[0].name}
        sizeBytes={102400}
        assetBaseUrl="http://127.0.0.1:45678/fs/tok"
        isActive={true}
        externalCheckTick={1}
      />
    );

    await waitFor(() => {
      const imgFocus = screen.getByAltText('fig1.png') as HTMLImageElement;
      expect(imgFocus.getAttribute('src')).toContain('?v=1700000009000');
    });
    expect(screen.getByText('300.0 KB')).toBeTruthy();
  });
});
