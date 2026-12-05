import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { App } from './App';
import { I18nProvider } from '@vault/i18n';
import { inProcessBridge } from './bridge/inProcessBridge';

describe('Unified PrismStudio + Context Vault Shell', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme');
  });

  it('defaults to the Workbench tab and switches to Vault tabs with unified theme sync', async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>
    );

    const nav = screen.getByRole('navigation');
    const workbenchBtn = within(nav).getByRole('button', { name: /^(工作台|Studio)$/i });
    const sessionsBtn = within(nav).getByRole('button', { name: /^(会话|Sessions)$/i });
    expect(workbenchBtn.getAttribute('aria-current')).toBe('page');
    expect(sessionsBtn.getAttribute('aria-current')).toBeNull();

    // Switch to AI Sessions tab
    fireEvent.click(sessionsBtn);
    await waitFor(() => {
      expect(sessionsBtn.getAttribute('aria-current')).toBe('page');
    });

    // Toggle theme from unified nav rail and verify both .dark and data-theme stay synced
    const themeBtn = within(nav).getByRole('button', { name: /深色|Dark|浅色|Light|护眼|Sepia/i });
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    });
  });

  it('opens Quick Launch visibly even while staying on the Workbench tab (via portal)', async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>
    );

    const nav = screen.getByRole('navigation');
    const quickLaunchBtn = within(nav).getByRole('button', { name: /快启|Launch/i });
    fireEvent.click(quickLaunchBtn);

    // QuickLaunchModal must portal onto document.body rather than staying trapped inside the hidden Vault wrapper
    const title = await screen.findByText(/快速启动工作台|Quick Launch/i);
    expect(title.closest('.hidden')).toBeNull();
  });

  it('dispatches in-process bridge actions between Vault and Workbench with 0ms latency', () => {
    const wbHandler = vi.fn();
    const vaultHandler = vi.fn();

    const unsubWb = inProcessBridge.subscribeWorkbench(wbHandler);
    const unsubVault = inProcessBridge.subscribeVault(vaultHandler);

    inProcessBridge.dispatchToWorkbench({
      action: 'open-code-snippet',
      language: 'python',
      code: 'print(42)',
      title: 'Test Snippet',
      autoRun: false,
    });
    expect(wbHandler).toHaveBeenCalledTimes(1);
    expect(wbHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'open-code-snippet',
        language: 'python',
        code: 'print(42)',
      })
    );

    inProcessBridge.dispatchToVault({
      conversationId: 'conv-123',
      sourceKind: 'antigravity',
    });
    expect(vaultHandler).toHaveBeenCalledTimes(1);
    expect(vaultHandler).toHaveBeenCalledWith({
      conversationId: 'conv-123',
      sourceKind: 'antigravity',
    });

    unsubWb();
    unsubVault();
  });

  it('merges toolbar and workspace pills into a single top row and toggles auto-start cleanly', async () => {
    const { container } = render(
      <I18nProvider>
        <App />
      </I18nProvider>
    );

    // Single unified top bar hosts both workspace pills and right-side tools
    const unifiedTopbar = container.querySelector('[data-unified-topbar="true"]');
    expect(unifiedTopbar).toBeTruthy();
    expect(
      unifiedTopbar?.querySelectorAll('[data-workspace-pill]').length
    ).toBeGreaterThanOrEqual(1);
    expect(within(unifiedTopbar as HTMLElement).getByRole('button', { name: '新空间打开' })).toBeTruthy();
    expect(within(unifiedTopbar as HTMLElement).getByRole('button', { name: '快速跳转文件或命令' })).toBeTruthy();

    // Auto-start button toggles cleanly ON -> OFF with status toast
    const nav = screen.getByRole('navigation');
    const autoStartBtn = within(nav).getByRole('button', { name: /开机自启动|Auto-start/i });
    expect(autoStartBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(autoStartBtn);
    await waitFor(() => {
      expect(autoStartBtn.getAttribute('aria-pressed')).toBe('true');
    });
    expect(screen.getByText(/已开启 Windows 开机自启动/)).toBeTruthy();

    fireEvent.click(autoStartBtn);
    await waitFor(() => {
      expect(autoStartBtn.getAttribute('aria-pressed')).toBe('false');
    });
    expect(screen.getByText(/已关闭 Windows 开机自启动/)).toBeTruthy();
  });
});
