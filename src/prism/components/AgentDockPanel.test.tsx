import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AgentDockPanel } from './AgentDockPanel';
import type { AgentStreamEvent } from '@/types';

const mockListProviders = vi.fn();
const mockListSessions = vi.fn();
const mockListModels = vi.fn();
const mockCreateSession = vi.fn();
const mockLoadSession = vi.fn();
const mockSendPrompt = vi.fn();
const mockCancelTurn = vi.fn();
const mockRespondApproval = vi.fn();
const mockStopWatch = vi.fn();
const mockOpenExternal = vi.fn();

let streamHandler: ((event: AgentStreamEvent) => void) | null = null;

vi.mock('@/api/client', () => ({
  isTauriRuntime: () => true,
  agentListProviders: () => mockListProviders(),
  agentListSessions: (...args: unknown[]) => mockListSessions(...args),
  agentListModels: (...args: unknown[]) => mockListModels(...args),
  agentCreateSession: (...args: unknown[]) => mockCreateSession(...args),
  agentLoadSession: (...args: unknown[]) => mockLoadSession(...args),
  agentSendPrompt: (...args: unknown[]) => mockSendPrompt(...args),
  agentCancelTurn: () => mockCancelTurn(),
  agentRespondApproval: (...args: unknown[]) => mockRespondApproval(...args),
  agentStopWatch: () => mockStopWatch(),
  agentOpenInExternalClient: (...args: unknown[]) => mockOpenExternal(...args),
  onAgentStreamEvent: async (cb: (event: AgentStreamEvent) => void) => {
    streamHandler = cb;
    return () => {
      streamHandler = null;
    };
  },
}));

describe('AgentDockPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    streamHandler = null;
    Element.prototype.scrollIntoView = vi.fn();

    mockListProviders.mockResolvedValue([
      {
        provider: 'antigravity',
        label: 'Antigravity',
        available: true,
        executablePath: 'C:\\Antigravity\\bin\\agy.exe',
        desktopRunning: true,
        syncNote: '直连本地 Antigravity Desktop 会话库',
      },
      {
        provider: 'codex',
        label: 'Codex',
        available: true,
        executablePath: 'C:\\Codex\\codex.exe',
        desktopRunning: true,
        syncNote: '直连本地 Codex Desktop 会话库',
      },
      {
        provider: 'claude',
        label: 'Claude Code',
        available: true,
        executablePath: 'C:\\Claude\\claude.exe',
        desktopRunning: false,
        syncNote: '直连本地 Claude Code JSONL 会话',
      },
    ]);

    mockListSessions.mockImplementation(async (provider: string) => {
      if (provider === 'codex') {
        return [
          {
            provider: 'codex',
            id: 'cdx-thread-1',
            title: '修复粒子仿真脚本',
            cwd: 'D:\\work\\demo',
            model: 'gpt-5.4',
            updatedAt: new Date().toISOString(),
            filePath: 'C:\\Users\\demo\\.codex\\sessions\\rollout-1.jsonl',
          },
        ];
      }
      return [
        {
          provider: 'antigravity',
          id: 'agy-conv-1',
          title: '优化 PrismStudio 侧栏',
          cwd: 'D:\\work\\demo',
          model: 'gemini-3-pro',
          updatedAt: new Date().toISOString(),
          filePath: 'C:\\Users\\demo\\.gemini\\antigravity\\conversations\\agy-conv-1.pb',
        },
      ];
    });

    mockListModels.mockResolvedValue([
      { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
    ]);

    mockCreateSession.mockResolvedValue({
      provider: 'antigravity',
      sessionId: 'agy-new-99',
      title: '新 Antigravity 对话',
      cwd: 'D:\\work\\demo',
      models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
      currentModel: 'gemini-3-pro',
      messages: [],
      filePath: null,
    });

    mockLoadSession.mockResolvedValue({
      provider: 'codex',
      sessionId: 'cdx-thread-1',
      title: '修复粒子仿真脚本',
      cwd: 'D:\\work\\demo',
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
      currentModel: 'gpt-5.4',
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: '帮我检查一下物理步长',
          thinking: null,
          toolCalls: [],
          timestamp: new Date().toISOString(),
        },
        {
          id: 'm2',
          role: 'assistant',
          content: '已定位到时间步长 dt 过大导致数值发散。',
          thinking: null,
          toolCalls: [],
          timestamp: new Date().toISOString(),
        },
      ],
      filePath: 'C:\\Users\\demo\\.codex\\sessions\\rollout-1.jsonl',
    });

    mockSendPrompt.mockResolvedValue(undefined);
    mockCancelTurn.mockResolvedValue(undefined);
    mockRespondApproval.mockResolvedValue(undefined);
    mockStopWatch.mockResolvedValue(undefined);
  });

  it('attaches active file, creates session, streams deltas/tools, and refreshes workspace on edit', async () => {
    const onAgentFilesMaybeChanged = vi.fn();
    render(
      <AgentDockPanel
        open
        width={440}
        onResizeWidth={vi.fn()}
        onClose={vi.fn()}
        workspaceDir={'D:\\work\\demo'}
        activeFilePath={'D:\\work\\demo\\solver.py'}
        activeFileName="solver.py"
        assetBaseUrl=""
        onAgentFilesMaybeChanged={onAgentFilesMaybeChanged}
      />
    );

    // Wait for provider & recent session list
    expect(await screen.findByText('优化 PrismStudio 侧栏')).toBeTruthy();

    // Attach current active file
    fireEvent.click(screen.getByRole('button', { name: /引用 solver\.py/ }));
    expect(screen.getByRole('button', { name: '移除引用 solver.py' })).toBeTruthy();

    // Type prompt and send
    const textarea = screen.getByPlaceholderText(/向本地 Antigravity 提问/);
    fireEvent.change(textarea, { target: { value: '请把 dt 改成 0.001' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockCreateSession).toHaveBeenCalledTimes(1);
      expect(mockSendPrompt).toHaveBeenCalledTimes(1);
    });
    expect(mockSendPrompt.mock.calls[0][0].prompt).toContain('D:\\work\\demo\\solver.py');
    expect(mockSendPrompt.mock.calls[0][0].prompt).toContain('请把 dt 改成 0.001');

    // Emit streaming events: thought -> edit tool -> text -> turn completed
    act(() => {
      streamHandler?.({
        kind: 'thought_delta',
        provider: 'antigravity',
        sessionId: 'agy-new-99',
        delta: '先检查 solver.py 中的步长定义',
      });
      streamHandler?.({
        kind: 'tool_start',
        provider: 'antigravity',
        sessionId: 'agy-new-99',
        tool: {
          id: 'tc-1',
          name: 'edit_file',
          kind: 'edit',
          status: 'running',
          summary: 'solver.py',
          output: null,
        },
      });
      streamHandler?.({
        kind: 'tool_update',
        provider: 'antigravity',
        sessionId: 'agy-new-99',
        toolId: 'tc-1',
        status: 'completed',
        output: 'Updated dt = 0.001',
      });
      streamHandler?.({
        kind: 'text_delta',
        provider: 'antigravity',
        sessionId: 'agy-new-99',
        delta:
          '已经把 `dt` 修改为 `0.001`，详见 [report.md](file:///D:/work/demo/report.md)。',
      });
      streamHandler?.({
        kind: 'turn_completed',
        provider: 'antigravity',
        sessionId: 'agy-new-99',
        status: 'completed',
        error: null,
      });
    });

    expect(await screen.findByText(/已经把/)).toBeTruthy();
    // Collapsed activity summary pill groups thinking + tool steps cleanly
    const activityToggle = screen.getByRole('button', {
      name: /思考.*执行了 1 项操作/,
    });
    fireEvent.click(activityToggle);
    expect(screen.getByText('编辑')).toBeTruthy();
    expect(screen.getByText(/edit_file/)).toBeTruthy();
    expect(onAgentFilesMaybeChanged).toHaveBeenCalledTimes(1);
  });

  it('switches to Codex, loads shared thread, receives live bidirectional sync & handles approval', async () => {
    render(
      <AgentDockPanel
        open
        width={440}
        onResizeWidth={vi.fn()}
        onClose={vi.fn()}
        workspaceDir={'D:\\work\\demo'}
        activeFilePath={null}
        activeFileName={null}
        assetBaseUrl=""
      />
    );

    await screen.findByText('优化 PrismStudio 侧栏');

    // Switch provider pill to Codex
    const codexBtn = document.querySelector('[data-agent-provider="codex"]') as HTMLButtonElement;
    fireEvent.click(codexBtn);

    // Click recent Codex thread to load history
    const threadBtn = await screen.findByText('修复粒子仿真脚本');
    fireEvent.click(threadBtn);

    expect(
      await screen.findByText('已定位到时间步长 dt 过大导致数值发散。')
    ).toBeTruthy();

    // Simulate external Codex Desktop adding a new reply -> live SessionSynced event!
    act(() => {
      streamHandler?.({
        kind: 'session_synced',
        provider: 'codex',
        sessionId: 'cdx-thread-1',
        source: 'Codex 本地客户端',
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: '帮我检查一下物理步长',
            thinking: null,
            toolCalls: [],
          },
          {
            id: 'm2',
            role: 'assistant',
            content: '已定位到时间步长 dt 过大导致数值发散。',
            thinking: null,
            toolCalls: [],
          },
          {
            id: 'm3',
            role: 'assistant',
            content: '这是在 Codex Desktop 里刚刚追加的最新同步消息！',
            thinking: null,
            toolCalls: [],
          },
        ],
      });
    });

    expect(
      await screen.findByText('这是在 Codex Desktop 里刚刚追加的最新同步消息！')
    ).toBeTruthy();
    expect(
      screen.getByText(/已从 Codex 本地客户端 实时同步最新对话/)
    ).toBeTruthy();

    // Simulate interactive approval request and approve it
    act(() => {
      streamHandler?.({
        kind: 'approval_required',
        approval: {
          requestId: 'apr-42',
          provider: 'codex',
          sessionId: 'cdx-thread-1',
          title: 'Codex 请求执行命令',
          detail: 'pytest tests/test_solver.py',
          kind: 'command',
        },
      });
    });

    expect(await screen.findByText('Codex 请求执行命令')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /允许执行/ }));

    await waitFor(() => {
      expect(mockRespondApproval).toHaveBeenCalledWith('apr-42', true);
    });
  });
});
