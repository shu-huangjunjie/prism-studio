import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NotebookPane } from './NotebookPane';
import type { NotebookKernelEvent } from '@/types';

let mockIsTauri = true;
let notebookEventHandler: ((evt: NotebookKernelEvent) => void) | null = null;

const mockReadMarkdownDocument = vi.fn();
const mockSaveTextDocument = vi.fn();
const mockPickSaveDocument = vi.fn();
const mockNotebookStartKernel = vi.fn();
const mockNotebookExecuteCell = vi.fn();
const mockNotebookInterruptKernel = vi.fn();
const mockNotebookRestartKernel = vi.fn();
const mockNotebookStopKernel = vi.fn();
const mockNotebookInspectVariables = vi.fn();

vi.mock('@/api/client', () => ({
  isTauriRuntime: () => mockIsTauri,
  inspectPath: vi.fn().mockResolvedValue(null),
  readMarkdownDocument: (...args: unknown[]) => mockReadMarkdownDocument(...args),
  saveTextDocument: (...args: unknown[]) => mockSaveTextDocument(...args),
  pickSaveDocument: (...args: unknown[]) => mockPickSaveDocument(...args),
  notebookStartKernel: (...args: unknown[]) => mockNotebookStartKernel(...args),
  notebookExecuteCell: (...args: unknown[]) => mockNotebookExecuteCell(...args),
  notebookInterruptKernel: (...args: unknown[]) =>
    mockNotebookInterruptKernel(...args),
  notebookRestartKernel: (...args: unknown[]) => mockNotebookRestartKernel(...args),
  notebookStopKernel: (...args: unknown[]) => mockNotebookStopKernel(...args),
  notebookInspectVariables: (...args: unknown[]) =>
    mockNotebookInspectVariables(...args),
  subscribeNotebookEvents: async (handler: (evt: NotebookKernelEvent) => void) => {
    notebookEventHandler = handler;
    return () => {
      notebookEventHandler = null;
    };
  },
}));

vi.mock('@/components/NotebookCellEditor', () => {
  const MockCellEditor: React.FC<{
    value: string;
    cellType: string;
    onChange: (v: string) => void;
    onRunAndAdvance: () => void;
    onSaveShortcut: () => void;
  }> = ({ value, cellType, onChange, onRunAndAdvance, onSaveShortcut }) => (
    <textarea
      data-testid={`mock-nb-editor-${cellType}`}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.shiftKey && e.key === 'Enter') {
          e.preventDefault();
          onRunAndAdvance();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          onSaveShortcut();
        }
      }}
    />
  );
  return { default: MockCellEditor };
});

describe('NotebookPane interactive Jupyter Notebook workbench', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockIsTauri = true;
    notebookEventHandler = null;

    mockReadMarkdownDocument.mockResolvedValue({
      name: 'demo.ipynb',
      path: 'D:\\project\\demo.ipynb',
      slashPath: 'D:/project/demo.ipynb',
      parentSlashPath: 'D:/project',
      language: 'notebook',
      content: JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            id: 'cell-a',
            cell_type: 'code',
            execution_count: null,
            metadata: {},
            outputs: [],
            source: ['x = 6 * 7\n', 'print("hi")\n', 'x'],
          },
          {
            id: 'cell-md',
            cell_type: 'markdown',
            metadata: {},
            source: ['# 实验说明\n', '用于验证 Notebook 渲染。'],
          },
        ],
      }),
      sizeBytes: 320,
      modifiedMs: 1700000000000,
    });

    mockNotebookStartKernel.mockImplementation(
      async (params: { sessionId: string; pythonExecutable?: string | null }) => ({
        sessionId: params.sessionId,
        pythonExecutable: params.pythonExecutable || 'D:\\env\\python.exe',
        pythonVersion: '3.12.10',
        workingDir: 'D:\\project',
        pid: 4321,
        status: 'idle',
      })
    );

    mockNotebookExecuteCell.mockResolvedValue('exec-1');
    mockNotebookInspectVariables.mockResolvedValue([
      { name: 'x', typeName: 'int', shape: '', preview: '42' },
    ]);
    mockSaveTextDocument.mockImplementation(async (p: string, content: string) => ({
      path: p,
      slashPath: p.replace(/\\/g, '/'),
      name: 'demo.ipynb',
      sizeBytes: content.length,
      modifiedMs: Date.now(),
    }));
  });

  it('loads .ipynb cells, executes Python cell with streaming stdout + HTML/PNG outputs, inspects variables, and saves valid nbformat JSON', async () => {
    const onDirtyChange = vi.fn();
    render(
      <NotebookPane
        tabId="D:\\project\\demo.ipynb"
        filePath="D:\\project\\demo.ipynb"
        assetBaseUrl=""
        theme="light"
        fontSize={15}
        isActive
        runtimes={[
          {
            id: 'py-0',
            language: 'python',
            label: 'Python · train_env',
            executable: 'D:\\env\\python.exe',
          },
        ]}
        preferredPython="D:\\env\\python.exe"
        onChangePreferredPython={vi.fn()}
        onDirtyChange={onDirtyChange}
      />
    );

    // Renders Markdown cell preview and code cell editor
    expect(await screen.findByText('用于验证 Notebook 渲染。')).toBeTruthy();
    const editor = (await screen.findByTestId(
      'mock-nb-editor-code'
    )) as HTMLTextAreaElement;
    expect(editor.value).toContain('x = 6 * 7');

    // Click Run button on code cell
    fireEvent.click(
      document.querySelector('[data-nb-run-cell="cell-a"]') as HTMLElement
    );

    await waitFor(() => {
      expect(mockNotebookStartKernel).toHaveBeenCalledTimes(1);
      expect(mockNotebookExecuteCell).toHaveBeenCalledTimes(1);
    });

    const sessionId = mockNotebookStartKernel.mock.calls[0][0].sessionId as string;

    // Simulate live streaming events from Rust Python kernel
    act(() => {
      notebookEventHandler?.({
        sessionId,
        eventType: 'started',
        execId: 'exec-1',
        cellId: 'cell-a',
        executionCount: 1,
        status: 'busy',
      });
      notebookEventHandler?.({
        sessionId,
        eventType: 'output',
        execId: 'exec-1',
        cellId: 'cell-a',
        output: { output_type: 'stream', name: 'stdout', text: 'hi\n' },
      });
      notebookEventHandler?.({
        sessionId,
        eventType: 'output',
        execId: 'exec-1',
        cellId: 'cell-a',
        output: {
          output_type: 'display_data',
          data: { 'text/html': '<table><tr><th>col</th></tr><tr><td>99</td></tr></table>' },
          metadata: {},
        },
      });
      notebookEventHandler?.({
        sessionId,
        eventType: 'output',
        execId: 'exec-1',
        cellId: 'cell-a',
        output: {
          output_type: 'execute_result',
          execution_count: 1,
          data: { 'text/plain': '42' },
          metadata: {},
        },
      });
      notebookEventHandler?.({
        sessionId,
        eventType: 'done',
        execId: 'exec-1',
        cellId: 'cell-a',
        executionCount: 1,
        status: 'ok',
        durationMs: 85,
      });
    });

    expect(await screen.findByText('hi')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
    expect(screen.getByText('99')).toBeTruthy();
    expect(document.querySelector('[data-nb-dirty-badge="true"]')).toBeTruthy();

    // Open Variable Explorer and verify inspected variable renders
    fireEvent.click(document.querySelector('[data-nb-vars-btn="true"]') as HTMLElement);
    await waitFor(() => {
      expect(mockNotebookInspectVariables).toHaveBeenCalledWith(sessionId);
    });
    expect(await screen.findByText('内存变量查看器（1 项）')).toBeTruthy();

    // Save .ipynb and verify serialized nbformat 4.5 output contains execution result
    fireEvent.click(document.querySelector('[data-nb-save-btn="true"]') as HTMLElement);
    await waitFor(() => {
      expect(mockSaveTextDocument).toHaveBeenCalledTimes(1);
    });
    const savedRaw = mockSaveTextDocument.mock.calls[0][1] as string;
    const savedJson = JSON.parse(savedRaw);
    expect(savedJson.nbformat).toBe(4);
    expect(savedJson.cells[0].execution_count).toBe(1);
    expect(savedJson.cells[0].outputs.length).toBe(3);
  });

  it('adds and deletes cells and exports notebook to Python script', async () => {
    const onOpenExported = vi.fn();
    render(
      <NotebookPane
        tabId="scratchpad-nb"
        filePath="scratchpad-nb"
        initialName="临时实验.ipynb"
        isScratchpad
        assetBaseUrl=""
        theme="light"
        fontSize={15}
        isActive
        runtimes={[]}
        preferredPython={null}
        onChangePreferredPython={vi.fn()}
        onOpenExportedContent={onOpenExported}
      />
    );

    expect(document.querySelectorAll('[data-nb-cell-id]').length).toBe(1);

    fireEvent.click(document.querySelector('[data-nb-add-code="true"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-nb-add-md="true"]') as HTMLElement);
    expect(document.querySelectorAll('[data-nb-cell-id]').length).toBe(3);

    fireEvent.click(document.querySelector('[data-nb-export-btn="true"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-nb-export-py="true"]') as HTMLElement);

    expect(onOpenExported).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'code',
        language: 'python',
        name: '临时实验.py',
      })
    );
  });
});
