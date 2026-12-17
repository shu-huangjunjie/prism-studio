import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { I18nProvider } from '../i18n';
import { CodexRecoveryModal } from './CodexRecoveryModal';
import { CodexSnapshotsModal } from './CodexSnapshotsModal';
import { MachineArchiveModal } from './MachineArchiveModal';
import { SessionsHeader } from './SessionsHeader';
import type { CodexRecoveryReport } from '../types';

afterEach(() => {
  cleanup();
});

describe('Codex crash-resilience UI', () => {
  it('CodexRecoveryModal shows diagnostics banner, state source, auto-expands all-hidden list, and links to snapshots', () => {
    const onOpenSnapshots = vi.fn();
    const report: CodexRecoveryReport = {
      candidates: [
        {
          thread_id: 't-1',
          title: 'Newest Tundish Thread',
          rollout_path: 'C:\\Users\\demo\\.codex\\sessions\\rollout-1.jsonl',
          project_path: 'D:\\work\\tundish_design',
          exists_locally: false,
          has_updates: false,
          observed_providers: ['openai'],
          updated_at: '2026-11-28T12:00:00Z',
          archived: false,
          source_indexes: ['当前 Codex'],
          codex_scope: 'hidden',
          codex_project_id: null,
        },
      ],
      index_count: 2,
      missing_rollouts: 1,
      excluded_count: 0,
      warnings: ['读取 .codex-global-state.sqlite 失败，已回退'],
      sidebar_projects: [
        { project_id: 'p1', name: 'Demo', root_paths: ['D:\\demo'] },
      ],
      sidebar_state_source: '.codex-global-state.json',
    };

    render(
      <I18nProvider>
        <CodexRecoveryModal
          isOpen={true}
          onClose={vi.fn()}
          report={report}
          onConfirmRecovery={vi.fn(async () => {})}
          isRecovering={false}
          onOpenSnapshots={onOpenSnapshots}
        />
      </I18nProvider>
    );

    expect(screen.getByText(/\.codex-global-state\.json/)).toBeTruthy();
    expect(screen.getByText(/读取 \.codex-global-state\.sqlite 失败/)).toBeTruthy();
    // Auto-expanded hidden section should make the candidate title visible immediately.
    expect(screen.getByText('Newest Tundish Thread')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /打开 Codex 索引快照|Open Codex Snapshots/i }));
    expect(onOpenSnapshots).toHaveBeenCalledTimes(1);
  });

  it('CodexSnapshotsModal loads mock snapshots, creates a snapshot, and confirms restore', async () => {
    const onRestored = vi.fn();
    const onToast = vi.fn();

    render(
      <I18nProvider>
        <CodexSnapshotsModal
          isOpen={true}
          onClose={vi.fn()}
          onOpenFolder={vi.fn()}
          onRestored={onRestored}
          onToast={onToast}
        />
      </I18nProvider>
    );

    // Initial mock snapshot loads
    await waitFor(() => {
      expect(screen.getByText('state_5.sqlite')).toBeTruthy();
    });

    // Click restore -> opens inline confirmation banner -> confirm restore
    fireEvent.click(screen.getByRole('button', { name: /还原此快照|Restore/i }));
    const confirmBtn = await screen.findByRole('button', { name: /确认还原|Confirm Restore/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });
    expect(onToast).toHaveBeenCalled();
  });

  it('SessionsHeader exposes background auto-sync toggles for Codex, Antigravity, Claude Code, and T3 Code', () => {
    const onToggleAutoSync = vi.fn();

    render(
      <I18nProvider>
        <SessionsHeader
          activeSource="antigravity"
          onSourceChange={vi.fn()}
          codexCount={21}
          codexVisibleCount={21}
          antigravityCount={3}
          claudeCount={4}
          t3codeCount={2}
          selectionCount={0}
          onScan={vi.fn()}
          isScanning={false}
          onPublish={vi.fn()}
          onOpenClient={vi.fn()}
          isOpeningClient={false}
          onClearDatabase={vi.fn()}
          isClearingDatabase={false}
          onOpenImport={vi.fn()}
          onBackup={vi.fn()}
          autoSyncClients={{ codex: true, antigravity: true, claude: false, t3code: true }}
          onToggleAutoSync={onToggleAutoSync}
          onOpenCodexSnapshots={vi.fn()}
          archivedCount={11}
          archivedFolderPath="C:\\Users\\demo\\AppData\\Local\\PrismStudio\\archived-conversations"
          onOpenArchivedFolder={vi.fn()}
        />
      </I18nProvider>
    );

    // Dedicated archived folder button is shown with count; archived sessions stay out of the app UI
    expect(screen.getByRole('button', { name: /已归档目录 \(11\)|Archived Folder \(11\)/i })).toBeTruthy();

    // Open the "..." dropdown menu
    fireEvent.click(screen.getByRole('button', { name: /更多操作|More/i }));

    const codexItem = screen.getByRole('menuitemcheckbox', { name: /Codex/i });
    const agyItem = screen.getByRole('menuitemcheckbox', { name: /Antigravity/i });
    const claudeItem = screen.getByRole('menuitemcheckbox', { name: /Claude Code/i });
    const t3Item = screen.getByRole('menuitemcheckbox', { name: /T3 Code/i });

    expect(codexItem.getAttribute('aria-checked')).toBe('true');
    expect(agyItem.getAttribute('aria-checked')).toBe('true');
    expect(claudeItem.getAttribute('aria-checked')).toBe('false');
    expect(t3Item.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(claudeItem);
    expect(onToggleAutoSync).toHaveBeenCalledWith('claude');
  });

  it('MachineArchiveModal exports a GitHub-ready archive, supports one-click GitHub push, workspace MD handoff copy, and DB restore', async () => {
    const onCompleted = vi.fn(async () => {});
    const onToast = vi.fn();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <I18nProvider>
        <MachineArchiveModal
          isOpen={true}
          onClose={vi.fn()}
          onSyncAndArchiveCompleted={onCompleted}
          onToast={onToast}
        />
      </I18nProvider>
    );

    const dirInput = screen.getByPlaceholderText(/my-ai-conversations/i);
    fireEvent.change(dirInput, { target: { value: 'D:\\huangjunjie\\ai-conversations-backup' } });

    fireEvent.click(screen.getByRole('button', { name: /立即保存本机全部对话/i }));
    await waitFor(() => {
      expect(screen.getByText(/已导出 4 个会话、28 条消息/)).toBeTruthy();
      expect(
        (screen.getByRole('button', { name: /一键保存并推送到 GitHub/i }) as HTMLButtonElement)
          .disabled
      ).toBe(false);
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);

    // Fill GitHub remote URL and trigger one-click push
    const remoteInput = screen.getByPlaceholderText(/ai-conversations-backup\.git/i);
    fireEvent.change(remoteInput, {
      target: { value: 'https://github.com/shu-huangjunjie/ai-conversations-backup.git' },
    });
    fireEvent.click(screen.getByRole('button', { name: /一键保存并推送到 GitHub/i }));
    await waitFor(() => {
      expect(screen.getByText(/已提交 10 个变更文件并推送到 main/)).toBeTruthy();
      expect(
        (screen.getByRole('button', { name: /清空旧数据并全新重推/i }) as HTMLButtonElement)
          .disabled
      ).toBe(false);
    });

    // Clean reset button shows confirmation banner and pushes clean history
    fireEvent.click(screen.getByRole('button', { name: /清空旧数据并全新重推/i }));
    expect(screen.getByText(/确认清空 GitHub 旧数据并全新重推/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /确认清空并重新推送/i }));
    await waitFor(() => {
      expect(screen.getByText(/已清空旧提交历史，全新推送 10 个文件到 main/)).toBeTruthy();
    });

    // Switch to workspace MD browser and copy a single Markdown conversation for harness handoff
    fireEvent.click(screen.getByRole('button', { name: /工作文件夹 MD/i }));
    await waitFor(() => {
      expect(screen.getByText('codex-tundish design-v1')).toBeTruthy();
    });
    const copyBtns = screen.getAllByRole('button', { name: /复制 MD 接力/i });
    fireEvent.click(copyBtns[0]);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('对话接力包'));
    });

    // Switch to restore tab and trigger full DB import
    fireEvent.click(screen.getByRole('button', { name: /从归档目录恢复导入/i }));
    const restoreInput = screen.getByPlaceholderText(/选择包含 workspaces/i);
    fireEvent.change(restoreInput, { target: { value: 'D:\\huangjunjie\\ai-conversations-backup' } });
    fireEvent.click(screen.getByRole('button', { name: /^从归档目录恢复导入$/i }));
    await waitFor(() => {
      expect(screen.getByText(/扫描 4 个 JSON 文件，新增 2 个会话/)).toBeTruthy();
    });

    // Switch to New-Machine Agent Setup tab, customize target machine name, and copy prompt
    fireEvent.click(screen.getByRole('button', { name: /新电脑 Agent 配置/i }));
    const targetMachineInput = screen.getByPlaceholderText(/留空由 Agent 自动避重命名/i);
    fireEvent.change(targetMachineInput, { target: { value: '4060TI' } });
    fireEvent.click(screen.getByRole('button', { name: /一键复制 Agent 配置提示词/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenLastCalledWith(
        expect.stringContaining('https://github.com/shu-huangjunjie/ai-conversations-backup.git')
      );
      expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('archive-config.json'));
      expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('4060TI'));
    });
  });

  it('MachineArchiveModal blocks pushing to the public prism-studio software repo and supports pasting config snippets', async () => {
    localStorage.clear();
    const onToast = vi.fn();
    render(
      <I18nProvider>
        <MachineArchiveModal
          isOpen={true}
          onClose={vi.fn()}
          onSyncAndArchiveCompleted={vi.fn(async () => {})}
          onToast={onToast}
        />
      </I18nProvider>
    );

    const dirInput = screen.getByPlaceholderText(/my-ai-conversations/i);
    fireEvent.change(dirInput, { target: { value: 'D:\\huangjunjie\\ai-conversations-backup' } });
    const remoteInput = screen.getByPlaceholderText(/ai-conversations-backup\.git/i);
    fireEvent.change(remoteInput, {
      target: { value: 'https://github.com/shu-huangjunjie/prism-studio' },
    });

    expect(screen.getByText(/PrismStudio 软件本身的公开仓库/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /一键保存并推送到 GitHub/i }));
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('PrismStudio 软件公开仓库')
    );

    // Quick-import JSON snippet in Agent Setup tab fills fields and switches back to Export tab
    fireEvent.click(screen.getByRole('button', { name: /新电脑 Agent 配置/i }));
    fireEvent.click(screen.getByText(/粘贴 JSON \/ 提示词直接填入本机配置/i));
    const pasteBox = screen.getByPlaceholderText(/粘贴另一台电脑复制的提示词/i);
    fireEvent.change(pasteBox, {
      target: {
        value: JSON.stringify({
          targetDir: 'E:\\backup\\ai-conversations-backup',
          remoteUrl: 'https://github.com/shu-huangjunjie/ai-conversations-backup.git',
          machineName: '4060TI',
        }),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: /识别并自动填入/i }));
    await waitFor(() => {
      expect(
        (screen.getByPlaceholderText(/my-ai-conversations/i) as HTMLInputElement).value
      ).toBe('E:\\backup\\ai-conversations-backup');
      expect(
        (screen.getByPlaceholderText(/LEIZUOSHENG-RTX/i) as HTMLInputElement).value
      ).toBe('4060TI');
    });
  });
});
