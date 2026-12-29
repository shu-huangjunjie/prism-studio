import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import {
  useExternalFileWatch,
  type ExternalFileChangeInfo,
} from './useExternalFileWatch';
import { HtmlPane } from '@/components/HtmlPane';
import { CsvPreviewPane } from '@/components/CsvPreviewPane';

let mockIsTauri = true;
const mockInspectPath = vi.fn();
const mockReadMarkdownDocument = vi.fn();
const listeners = new Map<string, Set<(ev: { payload: unknown }) => void>>();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: unknown }) => void) => {
    let set = listeners.get(eventName);
    if (!set) {
      set = new Set();
      listeners.set(eventName, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }),
}));

vi.mock('@tauri-apps/plugin-shell', () => ({
  open: vi.fn(),
}));

vi.mock('@/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/api/client')>('@/api/client');
  return {
    ...actual,
    isTauriRuntime: () => mockIsTauri,
    inspectPath: (...args: unknown[]) => mockInspectPath(...args),
    readMarkdownDocument: (...args: unknown[]) =>
      mockReadMarkdownDocument(...args),
  };
});

function emitTauriEvent(name: string, payload: unknown) {
  listeners.get(name)?.forEach((cb) => cb({ payload }));
}

beforeEach(() => {
  mockIsTauri = true;
  mockInspectPath.mockReset();
  mockReadMarkdownDocument.mockReset();
  listeners.clear();
});

afterEach(cleanup);

describe('useExternalFileWatch universal real-time reload hook', () => {
  it('fires on exact watcher change, ignores own local save echo, and detects tick mtime diffs', async () => {
    let mtime = 1700000001000;
    let size = 1024;
    mockInspectPath.mockImplementation(async (p: string) => ({
      name: 'train.py',
      path: p,
      slashPath: p.replace(/\\/g, '/'),
      kind: 'code',
      sizeBytes: size,
      modifiedMs: mtime,
    }));

    const changes: ExternalFileChangeInfo[] = [];
    const holder: {
      markSave: ((meta?: { modifiedMs?: number; sizeBytes?: number }) => void) | null;
    } = { markSave: null };

    const Harness: React.FC<{ tick: number }> = ({ tick }) => {
      const { markLocalSave } = useExternalFileWatch({
        filePath: 'D:\\proj\\train.py',
        enabled: true,
        isActive: true,
        externalCheckTick: tick,
        debounceMs: 30,
        allowEmpty: true,
        onExternalChange: (info) => changes.push(info),
      });
      holder.markSave = markLocalSave;
      return <div data-testid="harness" />;
    };

    const { rerender } = render(<Harness tick={0} />);
    await waitFor(() => {
      expect(mockInspectPath).toHaveBeenCalledTimes(1);
    });
    expect(changes).toHaveLength(0);

    // 1. External edit emits workspace-file-modified -> triggers change callback
    mtime = 1700000005000;
    size = 2048;
    await act(async () => {
      emitTauriEvent('workspace-file-modified', {
        rootPath: 'D:\\proj',
        paths: ['D:\\proj\\train.py'],
      });
      await new Promise((r) => setTimeout(r, 70));
    });
    expect(changes).toHaveLength(1);
    expect(changes[0].modifiedMs).toBe(1700000005000);
    expect(changes[0].reason).toBe('watcher');

    // 2. Unchanged tick does NOT trigger false-positive reload
    rerender(<Harness tick={1} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(changes).toHaveLength(1);

    // 3. Modified mtime caught on tick (e.g. window focus / standalone file)
    mtime = 1700000009000;
    rerender(<Harness tick={2} />);
    await waitFor(() => {
      expect(changes).toHaveLength(2);
    });
    expect(changes[1].reason).toBe('tick');

    // 4. Local save echo within ignore window is suppressed cleanly
    mtime = 1700000012000;
    holder.markSave?.({ modifiedMs: mtime, sizeBytes: size });
    await act(async () => {
      emitTauriEvent('workspace-file-modified', {
        rootPath: 'D:\\proj',
        paths: ['D:\\proj\\train.py'],
      });
      await new Promise((r) => setTimeout(r, 70));
    });
    expect(changes).toHaveLength(2);
  });

  it('auto-reloads HtmlPane when either the HTML file or a sibling asset changes', async () => {
    let mtime = 1700000010000;
    mockInspectPath.mockImplementation(async (p: string) => ({
      name: 'demo.html',
      path: p,
      slashPath: p.replace(/\\/g, '/'),
      kind: 'html',
      sizeBytes: 4096,
      modifiedMs: mtime,
    }));

    const { container } = render(
      <HtmlPane
        filePath={'D:\\proj\\web\\demo.html'}
        slashPath="D:/proj/web/demo.html"
        assetBaseUrl="http://127.0.0.1:45678/fs/tok"
        isActive={true}
        externalCheckTick={0}
      />
    );

    await waitFor(() => {
      expect(mockInspectPath).toHaveBeenCalledTimes(1);
    });

    // External agent edits sibling CSS in D:\proj\web\style.css -> HtmlPane reloads iframe with ?v=...
    mtime = 1700000055000;
    await act(async () => {
      emitTauriEvent('workspace-file-modified', {
        rootPath: 'D:\\proj',
        paths: ['D:\\proj\\web\\style.css'],
      });
      await new Promise((r) => setTimeout(r, 260));
    });

    await waitFor(() => {
      const iframe = container.querySelector('iframe') as HTMLIFrameElement | null;
      expect(iframe?.getAttribute('src')).toBe(
        'http://127.0.0.1:45678/fs/tok/D:/proj/web/demo.html?v=1700000055000'
      );
    });
  });

  it('silently reloads CsvPreviewPane table when external script overwrites CSV data', async () => {
    let csvText = 'step,loss\n1,0.85\n';
    let mtime = 1700000001000;
    mockReadMarkdownDocument.mockImplementation(async () => ({
      name: 'metrics.csv',
      path: 'D:\\proj\\metrics.csv',
      slashPath: 'D:/proj/metrics.csv',
      parentSlashPath: 'D:/proj',
      content: csvText,
      sizeBytes: csvText.length,
      modifiedMs: mtime,
    }));
    mockInspectPath.mockImplementation(async (p: string) => ({
      name: 'metrics.csv',
      path: p,
      slashPath: p.replace(/\\/g, '/'),
      kind: 'code',
      sizeBytes: csvText.length,
      modifiedMs: mtime,
    }));

    render(
      <CsvPreviewPane
        filePath={'D:\\proj\\metrics.csv'}
        name="metrics.csv"
        isActive={true}
        externalCheckTick={0}
        onSwitchToCodeEditor={vi.fn()}
      />
    );

    expect(await screen.findByText('0.85')).toBeTruthy();

    // Training script appends epoch 2 to metrics.csv
    csvText = 'step,loss\n1,0.85\n2,0.12\n';
    mtime = 1700000022000;
    await act(async () => {
      emitTauriEvent('workspace-file-modified', {
        rootPath: 'D:\\proj',
        paths: ['D:\\proj\\metrics.csv'],
      });
      await new Promise((r) => setTimeout(r, 230));
    });

    expect(await screen.findByText('0.12')).toBeTruthy();
  });
});
