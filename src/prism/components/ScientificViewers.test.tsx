import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { formatMediaTime, VideoPane } from './VideoPane';
import { CsvPreviewPane, parseDelimitedText } from './CsvPreviewPane';
import { parseObjText, parseStlBuffer } from './Model3DPane';
import { GitPanel } from './GitPanel';

vi.mock('@/api/client', () => ({
  isTauriRuntime: () => true,
  inspectPath: vi.fn().mockResolvedValue(null),
  openFileInSystem: vi.fn(),
  revealInExplorer: vi.fn(),
  pickSaveDocument: vi.fn(),
  saveBinaryFile: vi.fn(),
  saveTextDocument: vi.fn(),
  readMarkdownDocument: vi.fn().mockResolvedValue({
    name: 'loss.csv',
    path: 'D:\\exp\\loss.csv',
    slashPath: 'D:/exp/loss.csv',
    parentSlashPath: 'D:/exp',
    language: 'csv',
    content: 'epoch,train_loss,val_loss\n1,0.52,0.61\n2,0.31,0.38\n3,0.18,0.22\n',
    sizeBytes: 64,
    modifiedMs: 1,
  }),
  getWorkspaceGitStatus: vi.fn().mockResolvedValue({
    isGitRepo: true,
    repoRoot: 'D:\\exp',
    branch: 'main',
    upstream: 'origin/main',
    ahead: 1,
    behind: 0,
    files: [
      {
        path: 'train.py',
        indexStatus: ' ',
        worktreeStatus: 'M',
        staged: false,
        unstaged: true,
        untracked: false,
      },
    ],
  }),
  getGitFileDiff: vi.fn().mockResolvedValue({
    path: 'train.py',
    staged: false,
    diff: '@@ -1,2 +1,2 @@\n-lr = 1e-3\n+lr = 5e-4\n',
    isUntracked: false,
  }),
  gitStageFile: vi.fn().mockResolvedValue(undefined),
  gitUnstageFile: vi.fn().mockResolvedValue(undefined),
  gitCommitChanges: vi.fn().mockResolvedValue('ok'),
  gitSyncRemote: vi.fn().mockResolvedValue('ok'),
}));

describe('VideoPane', () => {
  it('formats media timecodes accurately and renders video controls', () => {
    expect(formatMediaTime(0)).toBe('00:00.0');
    expect(formatMediaTime(65.4)).toBe('01:05.4');

    render(
      <VideoPane
        filePath="D:\vid\cfd_flow.mp4"
        slashPath="D:/vid/cfd_flow.mp4"
        name="cfd_flow.mp4"
        sizeBytes={5 * 1024 * 1024}
        assetBaseUrl="http://127.0.0.1:9999/fs/tok"
      />
    );
    expect(screen.getByText('cfd_flow.mp4')).toBeTruthy();
    expect(screen.getByRole('button', { name: /截取当前帧/ })).toBeTruthy();
    expect(screen.getByLabelText('播放倍速')).toBeTruthy();
  });
});

describe('CsvPreviewPane & parser', () => {
  it('parses quoted CSV fields and renders both table and SVG chart views', async () => {
    const parsed = parseDelimitedText('a,b\n"1,000",2.5\n3,4', ',');
    expect(parsed.headers).toEqual(['a', 'b']);
    expect(parsed.rows[0]).toEqual(['1,000', '2.5']);

    const onSwitch = vi.fn();
    render(
      <CsvPreviewPane
        filePath="D:\exp\loss.csv"
        name="loss.csv"
        onSwitchToCodeEditor={onSwitch}
      />
    );

    expect(await screen.findByText('train_loss')).toBeTruthy();
    expect(screen.getByText('0.52')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /快速绘图/ }));
    expect(await screen.findByRole('button', { name: '折线图' })).toBeTruthy();
    expect(document.querySelector('svg path')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /源码编辑/ }));
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });
});

describe('Model3DPane geometry parsers', () => {
  it('parses ASCII STL and Wavefront OBJ meshes with accurate triangle counts and bounds', () => {
    const asciiStl = `solid tri
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 2 0 0
    vertex 0 4 0
  endloop
endfacet
endsolid tri`;
    const buf = new TextEncoder().encode(asciiStl).buffer;
    const stlMesh = parseStlBuffer(buf);
    expect(stlMesh.triangleCount).toBe(1);
    expect(stlMesh.rawSize).toEqual([2, 4, 0]);

    const obj = `
v 0 0 0
v 1 0 0
v 1 1 0
v 0 1 0
f 1 2 3 4
`;
    const objMesh = parseObjText(obj);
    expect(objMesh.triangleCount).toBe(2);
    expect(objMesh.rawSize).toEqual([1, 1, 0]);
  });
});

describe('GitPanel', () => {
  it('displays branch status, changed files, and opens unified diff modal', async () => {
    render(
      <GitPanel
        rootPaths={['D:\\exp']}
        activeRootPath="D:\\exp"
        onOpenFilePath={vi.fn()}
      />
    );

    expect(await screen.findByText('main')).toBeTruthy();
    const row = await screen.findByText('train.py');
    fireEvent.click(row);

    expect(await screen.findByRole('dialog', { name: 'Git Diff 对比' })).toBeTruthy();
    expect(await screen.findByText(/\+lr = 5e-4/)).toBeTruthy();
  });
});
