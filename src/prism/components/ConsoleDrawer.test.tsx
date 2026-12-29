import React, { forwardRef, useEffect, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ConsoleDrawer,
  type TerminalLaunchRequest,
} from './ConsoleDrawer';
import type { XtermTerminalHandle } from './XtermTerminalView';
import type {
  TerminalExitEvent,
  TerminalOutputEvent,
  TerminalProfile,
} from '@/types';

let outputListener: ((evt: TerminalOutputEvent) => void) | null = null;
let exitListener: ((evt: TerminalExitEvent) => void) | null = null;
let sessionSeq = 0;

const mockListTerminalProfiles = vi.fn();
const mockStartInteractiveTerminal = vi.fn();
const mockWriteTerminalInput = vi.fn();
const mockResizeTerminal = vi.fn();
const mockStopInteractiveTerminal = vi.fn();

const mockTerminalWrites = new Map<string, string[]>();
const mockTerminalClears = vi.fn();
const mockTerminalFinds = vi.fn();
const mockTerminalFocuses = vi.fn();

const SAMPLE_PROFILES: TerminalProfile[] = [
  {
    id: 'powershell',
    name: 'PowerShell',
    shellKind: 'powershell',
    executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoLogo'],
    description: 'Windows PowerShell（默认系统 Shell · UTF-8）',
    isDefault: true,
    envPrependPaths: [],
    virtualEnv: null,
  },
  {
    id: 'cmd',
    name: 'Command Prompt',
    shellKind: 'cmd',
    executable: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/K', 'chcp 65001 >nul'],
    description: 'Windows 命令提示符 (CMD · UTF-8)',
    isDefault: false,
    envPrependPaths: [],
    virtualEnv: null,
  },
  {
    id: 'git-bash',
    name: 'Git Bash',
    shellKind: 'bash',
    executable: 'C:\\Program Files\\Git\\bin\\bash.exe',
    args: ['--login', '-i'],
    description: 'Git for Windows Bash 环境',
    isDefault: false,
    envPrependPaths: [],
    virtualEnv: null,
  },
];

vi.mock('@/api/client', () => ({
  isTauriRuntime: () => true,
  listTerminalProfiles: (...args: unknown[]) =>
    mockListTerminalProfiles(...args),
  startInteractiveTerminal: (...args: unknown[]) =>
    mockStartInteractiveTerminal(...args),
  writeTerminalInput: (...args: unknown[]) => mockWriteTerminalInput(...args),
  resizeTerminal: (...args: unknown[]) => mockResizeTerminal(...args),
  stopInteractiveTerminal: (...args: unknown[]) =>
    mockStopInteractiveTerminal(...args),
  subscribeTerminalOutput: async (
    handler: (evt: TerminalOutputEvent) => void
  ) => {
    outputListener = handler;
    return () => {
      outputListener = null;
    };
  },
  subscribeTerminalExit: async (handler: (evt: TerminalExitEvent) => void) => {
    exitListener = handler;
    return () => {
      exitListener = null;
    };
  },
}));

vi.mock('@/components/XtermTerminalView', () => {
  interface MockXtermProps {
    sessionId: string;
    isVisible: boolean;
    exitedCode: number | null;
    onData: (data: string) => void;
    onResize: (cols: number, rows: number) => void;
    onRegisterWriter: (
      sessionId: string,
      writer: ((data: string) => void) | null
    ) => string;
    onFocusPane?: () => void;
  }

  const MockXtermTerminalView = forwardRef<XtermTerminalHandle, MockXtermProps>(
    (
      { sessionId, exitedCode, onData, onRegisterWriter, onFocusPane },
      ref
    ) => {
      useEffect(() => {
        const record = (text: string) => {
          const arr = mockTerminalWrites.get(sessionId) || [];
          arr.push(text);
          mockTerminalWrites.set(sessionId, arr);
        };
        const initial = onRegisterWriter(sessionId, record);
        if (initial) record(initial);
        return () => {
          onRegisterWriter(sessionId, null);
        };
      }, [onRegisterWriter, sessionId]);

      useImperativeHandle(ref, () => ({
        focus: () => mockTerminalFocuses(sessionId),
        fit: () => ({ cols: 110, rows: 24 }),
        write: (data: string) => {
          const arr = mockTerminalWrites.get(sessionId) || [];
          arr.push(data);
          mockTerminalWrites.set(sessionId, arr);
        },
        clear: () => mockTerminalClears(sessionId),
        selectAll: () => {},
        copySelection: async () => false,
        pasteClipboard: async () => {},
        openFind: () => mockTerminalFinds(sessionId),
      }));

      return (
        <div
          data-testid={`mock-xterm-${sessionId}`}
          data-exited={exitedCode === null ? '' : String(exitedCode)}
          onMouseDown={() => onFocusPane?.()}
        >
          <button
            type="button"
            data-testid={`mock-xterm-type-${sessionId}`}
            onClick={() => onData('ls\r')}
          >
            type
          </button>
          {exitedCode !== null && <span>exited:{exitedCode}</span>}
        </div>
      );
    }
  );
  MockXtermTerminalView.displayName = 'MockXtermTerminalView';

  return {
    __esModule: true,
    default: MockXtermTerminalView,
    XtermTerminalView: MockXtermTerminalView,
  };
});

function createDefaultProps(
  overrides: Partial<React.ComponentProps<typeof ConsoleDrawer>> = {}
): React.ComponentProps<typeof ConsoleDrawer> {
  return {
    open: true,
    onClose: vi.fn(),
    isRunning: false,
    runLabel: '',
    chunks: [],
    lastDone: null,
    onStopRun: vi.fn(),
    onClear: vi.fn(),
    workspaceDir: 'D:\\workspace\\demo',
    runtimes: [],
    preferredPython: null,
    onChangePreferredPython: vi.fn(),
    theme: 'light',
    launchRequest: null,
    ...overrides,
  };
}

describe('ConsoleDrawer VS Code integrated terminal clone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    outputListener = null;
    exitListener = null;
    sessionSeq = 0;
    mockTerminalWrites.clear();

    mockListTerminalProfiles.mockResolvedValue(SAMPLE_PROFILES);
    mockStartInteractiveTerminal.mockImplementation(
      async (params: {
        cwd?: string | null;
        profileId?: string | null;
        cols?: number;
        rows?: number;
      }) => {
        sessionSeq += 1;
        const prof =
          SAMPLE_PROFILES.find((p) => p.id === params.profileId) ||
          SAMPLE_PROFILES[0];
        return {
          sessionId: `term-${sessionSeq}`,
          profileId: prof.id,
          profileName: prof.name,
          shellKind: prof.shellKind,
          cwd: params.cwd || 'D:\\workspace\\demo',
          pid: 1000 + sessionSeq,
          cols: params.cols || 110,
          rows: params.rows || 22,
        };
      }
    );
    mockWriteTerminalInput.mockResolvedValue(undefined);
    mockResizeTerminal.mockResolvedValue(undefined);
    mockStopInteractiveTerminal.mockResolvedValue(undefined);
  });

  it('auto-spawns a single ConPTY terminal on open, routes I/O, and keeps alive when hidden', async () => {
    const props = createDefaultProps();
    const { rerender, container } = render(<ConsoleDrawer {...props} />);

    await waitFor(() => {
      expect(mockStartInteractiveTerminal).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByTestId('mock-xterm-term-1')).toBeTruthy();

    // Streaming output from ConPTY routes directly to xterm writer
    act(() => {
      outputListener?.({
        sessionId: 'term-1',
        stream: 'pty',
        text: 'PS D:\\workspace\\demo> ',
      });
    });
    expect(mockTerminalWrites.get('term-1')).toContain(
      'PS D:\\workspace\\demo> '
    );

    // Typing inside xterm forwards raw bytes to writeTerminalInput
    fireEvent.click(screen.getByTestId('mock-xterm-type-term-1'));
    expect(mockWriteTerminalInput).toHaveBeenCalledWith('term-1', 'ls\r');

    // Hiding the drawer preserves the running terminal instead of killing it
    rerender(<ConsoleDrawer {...props} open={false} />);
    const panel = container.querySelector(
      '[data-vscode-terminal-panel="true"]'
    ) as HTMLElement | null;
    expect(panel?.style.display).toBe('none');
    expect(mockStopInteractiveTerminal).not.toHaveBeenCalled();

    // Process exit event marks pane exited
    act(() => {
      exitListener?.({ sessionId: 'term-1', exitCode: 0 });
    });
    rerender(<ConsoleDrawer {...props} open={true} />);
    expect(
      screen.getByTestId('mock-xterm-term-1').getAttribute('data-exited')
    ).toBe('0');
  });

  it('supports profile dropdown launch, side-by-side split, find/clear, inline rename, and VS Code kill-last-closes-panel', async () => {
    const onClose = vi.fn();
    render(<ConsoleDrawer {...createDefaultProps({ onClose })} />);

    await waitFor(() => {
      expect(screen.getByTestId('mock-xterm-term-1')).toBeTruthy();
    });

    // Open profile dropdown and launch Command Prompt
    fireEvent.click(screen.getByLabelText('选择终端配置文件'));
    const cmdLaunchBtn = await screen.findByText('Command Prompt');
    fireEvent.click(cmdLaunchBtn);

    await waitFor(() => {
      expect(mockStartInteractiveTerminal).toHaveBeenCalledTimes(2);
    });
    expect(mockStartInteractiveTerminal).toHaveBeenLastCalledWith(
      expect.objectContaining({ profileId: 'cmd' })
    );
    expect(await screen.findByTestId('mock-xterm-term-2')).toBeTruthy();

    // Split the active CMD group side-by-side (creates term-3 inside the same group)
    fireEvent.click(screen.getByLabelText('拆分终端'));
    await waitFor(() => {
      expect(mockStartInteractiveTerminal).toHaveBeenCalledTimes(3);
    });
    expect(await screen.findByTestId('mock-xterm-term-2')).toBeTruthy();
    expect(await screen.findByTestId('mock-xterm-term-3')).toBeTruthy();

    // Find & Clear toolbar buttons invoke the active xterm handle (term-3)
    fireEvent.click(screen.getByLabelText('查找终端内容'));
    expect(mockTerminalFinds).toHaveBeenCalledWith('term-3');
    fireEvent.click(screen.getByLabelText('清空终端'));
    expect(mockTerminalClears).toHaveBeenCalledWith('term-3');

    // Kill term-3, term-2, then term-1 -> killing the LAST terminal closes the panel
    fireEvent.click(screen.getByLabelText('终止终端'));
    expect(mockStopInteractiveTerminal).toHaveBeenCalledWith('term-3');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('终止终端'));
    expect(mockStopInteractiveTerminal).toHaveBeenCalledWith('term-2');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('终止终端'));
    expect(mockStopInteractiveTerminal).toHaveBeenCalledWith('term-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('spawns only the requested folder terminal when opened via external launchRequest (no duplicate auto-spawn)', async () => {
    const launchRequest: TerminalLaunchRequest = {
      seq: 1,
      cwd: 'D:\\workspace\\demo\\subfolder',
      profileId: null,
      split: false,
    };

    render(
      <ConsoleDrawer
        {...createDefaultProps({ open: true, launchRequest })}
      />
    );

    await waitFor(() => {
      expect(mockStartInteractiveTerminal).toHaveBeenCalledTimes(1);
    });
    expect(mockStartInteractiveTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: 'D:\\workspace\\demo\\subfolder' })
    );
  });
});
