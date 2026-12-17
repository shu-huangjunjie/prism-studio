import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FileTreeNode } from '@/types';
import * as prismApi from '@/api/client';
import * as workspaceUtils from '@/utils/workspaceUtils';
import { QuickOpenModal } from './QuickOpenModal';
import { Sidebar } from './Sidebar';

afterEach(cleanup);

const mockTree: FileTreeNode = {
  name: 'tundish_design',
  path: 'D:\\huangjunjie\\tundish_design',
  slashPath: 'D:/huangjunjie/tundish_design',
  kind: 'folder',
  sizeBytes: 0,
  children: [
    {
      name: 'geometry_models',
      path: 'D:\\huangjunjie\\tundish_design\\geometry_models',
      slashPath: 'D:/huangjunjie/tundish_design/geometry_models',
      kind: 'folder',
      sizeBytes: 0,
      children: [
        {
          name: 'tundish model.x_t',
          path: 'D:\\huangjunjie\\tundish_design\\geometry_models\\tundish model.x_t',
          slashPath: 'D:/huangjunjie/tundish_design/geometry_models/tundish model.x_t',
          kind: 'file',
          language: 'x_t',
          sizeBytes: 37747,
          children: [],
        },
        {
          name: 'tundish model_nx2212stl.stl',
          path: 'D:\\huangjunjie\\tundish_design\\geometry_models\\tundish model_nx2212stl.stl',
          slashPath: 'D:/huangjunjie/tundish_design/geometry_models/tundish model_nx2212stl.stl',
          kind: 'file',
          language: 'stl',
          sizeBytes: 447584,
          children: [],
        },
        {
          name: 'tundish-solidworks.STL',
          path: 'D:\\huangjunjie\\tundish_design\\geometry_models\\tundish-solidworks.STL',
          slashPath: 'D:/huangjunjie/tundish_design/geometry_models/tundish-solidworks.STL',
          kind: 'file',
          language: 'stl',
          sizeBytes: 93184,
          children: [],
        },
      ],
    },
    {
      name: 'contexts.npz',
      path: 'D:\\huangjunjie\\tundish_design\\contexts.npz',
      slashPath: 'D:/huangjunjie/tundish_design/contexts.npz',
      kind: 'file',
      language: 'npz',
      sizeBytes: 1024,
      children: [],
    },
    {
      name: 'fit_mlp.py',
      path: 'D:\\huangjunjie\\tundish_design\\fit_mlp.py',
      slashPath: 'D:/huangjunjie/tundish_design/fit_mlp.py',
      kind: 'code',
      language: 'python',
      sizeBytes: 512,
      children: [],
    },
  ],
};

describe('Sidebar Shift/Ctrl multi-select and path copying', () => {
  it('supports Shift-click range selection and copies absolute & relative paths via toolbar and context menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const onOpenNode = vi.fn();

    render(
      <Sidebar
        workspaceTrees={[mockTree]}
        activeRootPath={mockTree.path}
        activePath={null}
        mode="explorer"
        onChangeMode={vi.fn()}
        onOpenNode={onOpenNode}
        onOpenSearchHit={vi.fn()}
        onOpenAiSessionNote={vi.fn()}
        onItemCreated={vi.fn()}
        onItemRenamedOrDeleted={vi.fn()}
        onRefreshWorkspace={vi.fn()}
        onSwitchWorkspace={vi.fn()}
        onAddParallelFolder={vi.fn()}
        onAppendWorkspacePath={vi.fn()}
        onOpenWorkspaceInNewSession={vi.fn()}
        onOpenNewWorkspaceDialog={vi.fn()}
        onRemoveRootFolder={vi.fn()}
        onOpenRecentFile={vi.fn()}
        bookmarks={[]}
        onToggleBookmark={vi.fn()}
        recentWorkspaces={[]}
        recentFiles={[]}
      />
    );

    const firstFile = screen.getByText('tundish model.x_t');
    const lastFile = screen.getByText('contexts.npz');

    // Click first file normally (sets anchor and opens it)
    fireEvent.click(firstFile);
    expect(onOpenNode).toHaveBeenCalledTimes(1);

    // Shift+Click fourth visible item (contexts.npz) -> selects 4 files without opening extra tabs
    fireEvent.click(lastFile, { shiftKey: true });
    expect(onOpenNode).toHaveBeenCalledTimes(1);
    expect(screen.getByText('已多选 4 项')).toBeTruthy();

    // Copy absolute paths from multi-select bar
    fireEvent.click(screen.getByRole('button', { name: '复制绝对路径' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenLastCalledWith(
      [
        'D:\\huangjunjie\\tundish_design\\geometry_models\\tundish model.x_t',
        'D:\\huangjunjie\\tundish_design\\geometry_models\\tundish model_nx2212stl.stl',
        'D:\\huangjunjie\\tundish_design\\geometry_models\\tundish-solidworks.STL',
        'D:\\huangjunjie\\tundish_design\\contexts.npz',
      ].join('\n')
    );

    // Right-click on one of the selected items preserves selection and shows multi-select copy options
    fireEvent.contextMenu(lastFile);
    fireEvent.click(screen.getByText('复制相对路径（4 项）'));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText).toHaveBeenLastCalledWith(
      [
        'geometry_models\\tundish model.x_t',
        'geometry_models\\tundish model_nx2212stl.stl',
        'geometry_models\\tundish-solidworks.STL',
        'contexts.npz',
      ].join('\n')
    );
  });

  it('supports keyboard shortcuts for create file/folder, rename, copy paths, reveal in explorer, and delete', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const revealSpy = vi.spyOn(prismApi, 'revealInExplorer').mockResolvedValue(undefined);

    render(
      <Sidebar
        workspaceTrees={[mockTree]}
        activeRootPath={mockTree.path}
        activePath={null}
        mode="explorer"
        onChangeMode={vi.fn()}
        onOpenNode={vi.fn()}
        onOpenSearchHit={vi.fn()}
        onOpenAiSessionNote={vi.fn()}
        onItemCreated={vi.fn()}
        onItemRenamedOrDeleted={vi.fn()}
        onRefreshWorkspace={vi.fn()}
        onSwitchWorkspace={vi.fn()}
        onAddParallelFolder={vi.fn()}
        onAppendWorkspacePath={vi.fn()}
        onOpenWorkspaceInNewSession={vi.fn()}
        onOpenNewWorkspaceDialog={vi.fn()}
        onRemoveRootFolder={vi.fn()}
        onOpenRecentFile={vi.fn()}
        bookmarks={[]}
        onToggleBookmark={vi.fn()}
        recentWorkspaces={[]}
        recentFiles={[]}
      />
    );

    const folderRow = screen.getByText('geometry_models');

    // Right-click shows shortcut hints on the context menu
    fireEvent.contextMenu(folderRow);
    expect(screen.getByText('Alt+N')).toBeTruthy();
    expect(screen.getByText('Alt+Shift+N')).toBeTruthy();
    expect(screen.getByText('F2')).toBeTruthy();
    expect(screen.getByText('Ctrl+Shift+C')).toBeTruthy();
    expect(screen.getByText('Ctrl+Alt+C')).toBeTruthy();
    expect(screen.getByText('Shift+Alt+R')).toBeTruthy();

    // Alt+N opens create-file dialog targeting the selected folder
    fireEvent.keyDown(window, { key: 'n', altKey: true });
    expect(await screen.findByText('📄 新建文件')).toBeTruthy();
    expect(screen.getByText('D:\\huangjunjie\\tundish_design\\geometry_models')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /取消/ }));

    // Alt+Shift+N opens create-folder dialog
    fireEvent.keyDown(window, { key: 'N', altKey: true, shiftKey: true });
    expect(await screen.findByText('📁 新建文件夹')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /取消/ }));

    // F2 opens rename dialog
    fireEvent.keyDown(window, { key: 'F2' });
    expect(await screen.findByText('✏️ 重命名')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /取消/ }));

    // Ctrl+Shift+C copies absolute path; Ctrl+Alt+C copies relative path
    fireEvent.keyDown(window, { key: 'C', ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('D:\\huangjunjie\\tundish_design\\geometry_models')
    );

    fireEvent.keyDown(window, { key: 'c', ctrlKey: true, altKey: true });
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('geometry_models'));

    // Shift+Alt+R reveals selected folder in File Explorer
    fireEvent.keyDown(window, { key: 'R', shiftKey: true, altKey: true });
    expect(revealSpy).toHaveBeenCalledWith('D:\\huangjunjie\\tundish_design\\geometry_models');

    revealSpy.mockRestore();
  });

  it('defaults huge workspaces to collapsed on the first frame and lazy-loads truncated folders on expand', async () => {
    const hugeRoot: FileTreeNode = {
      name: 'tools',
      path: 'D:\\huangjunjie\\tools',
      slashPath: 'D:/huangjunjie/tools',
      kind: 'folder',
      sizeBytes: 0,
      children: Array.from({ length: 8 }, (_, dirIdx) => ({
        name: dirIdx === 0 ? 'rustdesk' : `proj_${dirIdx}`,
        path: `D:\\huangjunjie\\tools\\${dirIdx === 0 ? 'rustdesk' : `proj_${dirIdx}`}`,
        slashPath: `D:/huangjunjie/tools/${dirIdx === 0 ? 'rustdesk' : `proj_${dirIdx}`}`,
        kind: 'folder' as const,
        sizeBytes: 0,
        truncated: dirIdx === 0,
        children: Array.from({ length: 45 }, (_, fileIdx) => ({
          name: `file_${dirIdx}_${fileIdx}.ts`,
          path: `D:\\huangjunjie\\tools\\${dirIdx === 0 ? 'rustdesk' : `proj_${dirIdx}`}\\file_${dirIdx}_${fileIdx}.ts`,
          slashPath: `D:/huangjunjie/tools/${dirIdx === 0 ? 'rustdesk' : `proj_${dirIdx}`}/file_${dirIdx}_${fileIdx}.ts`,
          kind: 'code' as const,
          language: 'typescript',
          sizeBytes: 128,
          children: [],
        })),
      })),
    };

    const onLoadFolderChildren = vi.fn().mockResolvedValue(undefined);
    const flattenSpy = vi.spyOn(workspaceUtils, 'flattenMultiRootFiles');

    const { container } = render(
      <>
        <Sidebar
          workspaceTrees={[hugeRoot]}
          activeRootPath={hugeRoot.path}
          activePath={null}
          mode="explorer"
          onChangeMode={vi.fn()}
          onOpenNode={vi.fn()}
          onOpenSearchHit={vi.fn()}
          onOpenAiSessionNote={vi.fn()}
          onItemCreated={vi.fn()}
          onItemRenamedOrDeleted={vi.fn()}
          onRefreshWorkspace={vi.fn()}
          onLoadFolderChildren={onLoadFolderChildren}
          onSwitchWorkspace={vi.fn()}
          onAddParallelFolder={vi.fn()}
          onAppendWorkspacePath={vi.fn()}
          onOpenWorkspaceInNewSession={vi.fn()}
          onOpenNewWorkspaceDialog={vi.fn()}
          onRemoveRootFolder={vi.fn()}
          onOpenRecentFile={vi.fn()}
          bookmarks={[]}
          onToggleBookmark={vi.fn()}
          recentWorkspaces={[]}
          recentFiles={[]}
        />
        <QuickOpenModal
          open={false}
          initialMode="files"
          workspaceTrees={[hugeRoot]}
          recentFiles={[]}
          commands={[]}
          onOpenNode={vi.fn()}
          onOpenRecentPath={vi.fn()}
          onClose={vi.fn()}
        />
      </>
    );

    // Closed QuickOpenModal must NOT flatten or sort the workspace tree
    expect(flattenSpy).not.toHaveBeenCalled();

    // Huge workspace (360 files > 250) must render ONLY the 8 top-level folders on the very first frame
    const renderedRows = container.querySelectorAll('[data-tree-path]');
    expect(renderedRows.length).toBe(8);
    expect(screen.queryByText('file_0_0.ts')).toBeNull();

    // Expanding a truncated folder reveals its loaded children and triggers lazy loading
    fireEvent.click(screen.getByText('rustdesk'));
    await waitFor(() => {
      expect(onLoadFolderChildren).toHaveBeenCalledWith('D:\\huangjunjie\\tools\\rustdesk');
    });
    expect(screen.getByText('file_0_0.ts')).toBeTruthy();

    flattenSpy.mockRestore();
  });

  it('previews adjacent image nodes on ArrowDown/ArrowUp in the focused file tree without breaking Shift+Arrow multi-select', () => {
    const imgTree: FileTreeNode = {
      name: 'figs',
      path: 'D:\\figs',
      slashPath: 'D:/figs',
      kind: 'folder',
      sizeBytes: 0,
      children: [
        {
          name: 'fig1.png',
          path: 'D:\\figs\\fig1.png',
          slashPath: 'D:/figs/fig1.png',
          kind: 'image',
          sizeBytes: 1000,
          children: [],
        },
        {
          name: 'fig2.png',
          path: 'D:\\figs\\fig2.png',
          slashPath: 'D:/figs/fig2.png',
          kind: 'image',
          sizeBytes: 2000,
          children: [],
        },
        {
          name: 'fig3.png',
          path: 'D:\\figs\\fig3.png',
          slashPath: 'D:/figs/fig3.png',
          kind: 'image',
          sizeBytes: 3000,
          children: [],
        },
      ],
    };

    const onOpenNode = vi.fn();
    const onPreviewImageNode = vi.fn();

    const { container } = render(
      <Sidebar
        workspaceTrees={[imgTree]}
        activeRootPath={imgTree.path}
        activePath={'D:\\figs\\fig1.png'}
        mode="explorer"
        onChangeMode={vi.fn()}
        onOpenNode={onOpenNode}
        onPreviewImageNode={onPreviewImageNode}
        onOpenSearchHit={vi.fn()}
        onOpenAiSessionNote={vi.fn()}
        onItemCreated={vi.fn()}
        onItemRenamedOrDeleted={vi.fn()}
        onRefreshWorkspace={vi.fn()}
        onSwitchWorkspace={vi.fn()}
        onAddParallelFolder={vi.fn()}
        onAppendWorkspacePath={vi.fn()}
        onOpenWorkspaceInNewSession={vi.fn()}
        onOpenNewWorkspaceDialog={vi.fn()}
        onRemoveRootFolder={vi.fn()}
        onOpenRecentFile={vi.fn()}
        bookmarks={[]}
        onToggleBookmark={vi.fn()}
        recentWorkspaces={[]}
        recentFiles={[]}
      />
    );

    const tree = container.querySelector('[data-sidebar-tree="true"]') as HTMLElement;
    expect(tree).toBeTruthy();
    tree.focus();

    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    expect(onPreviewImageNode).toHaveBeenCalledTimes(1);
    expect(onPreviewImageNode).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'fig2.png' })
    );

    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    expect(onPreviewImageNode).toHaveBeenCalledTimes(2);
    expect(onPreviewImageNode).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'fig3.png' })
    );

    fireEvent.keyDown(tree, { key: 'ArrowUp' });
    expect(onPreviewImageNode).toHaveBeenCalledTimes(3);
    expect(onPreviewImageNode).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'fig2.png' })
    );

    // Shift+ArrowDown must extend multi-select rather than switching preview
    fireEvent.keyDown(tree, { key: 'ArrowDown', shiftKey: true });
    expect(onPreviewImageNode).toHaveBeenCalledTimes(3);
    expect(screen.getByText('已多选 2 项')).toBeTruthy();
  });
});
