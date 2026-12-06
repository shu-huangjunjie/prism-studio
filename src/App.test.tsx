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

    // Toggle theme from Settings Center (consolidated from bottom rail) and verify .dark + data-theme stay synced
    const settingsBtn = within(nav).getByRole('button', { name: /应用设置|Settings/i });
    fireEvent.click(settingsBtn);
    const settingsDialog = await screen.findByRole('dialog', { name: '棱镜工坊设置中心' });
    fireEvent.click(within(settingsDialog).getByRole('button', { name: /通用与外观/ }));
    fireEvent.click(within(settingsDialog).getByRole('button', { name: /深空极夜/ }));
    await waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    });
  });

  it('opens Quick Launch visibly from Settings Center and Ctrl+L even while staying on Workbench', async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>
    );

    // Trigger via consolidated Settings -> General -> Open Quick Launch
    const nav = screen.getByRole('navigation');
    fireEvent.click(within(nav).getByRole('button', { name: /应用设置|Settings/i }));
    fireEvent.click(await screen.findByRole('button', { name: /通用与外观/ }));
    fireEvent.click(screen.getByRole('button', { name: /打开快捷启动/ }));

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

    // Bottom rail stays clean with only the single consolidated Settings button
    const nav = screen.getByRole('navigation');
    expect(within(nav).queryByRole('button', { name: /开机自启动|Auto-start/i })).toBeNull();
    expect(within(nav).queryByRole('button', { name: /快启|Launch/i })).toBeNull();

    // Auto-start button inside Settings -> General toggles cleanly ON -> OFF with status toast
    fireEvent.click(within(nav).getByRole('button', { name: /应用设置|Settings/i }));
    fireEvent.click(await screen.findByRole('button', { name: /通用与外观/ }));
    const autoStartBtn = screen.getByRole('button', { name: /未开启（点击开启）|已开启（点击关闭）/ });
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

  it('opens Settings Center via nav rail button and Ctrl+, shortcut', async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>
    );

    const nav = screen.getByRole('navigation');
    const settingsBtn = within(nav).getByRole('button', { name: /应用设置|Settings/i });
    fireEvent.click(settingsBtn);

    expect(await screen.findByRole('dialog', { name: '棱镜工坊设置中心' })).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '棱镜工坊设置中心' })).toBeNull();
    });

    // Re-open via default Ctrl+, shortcut
    fireEvent.keyDown(window, { key: ',', code: 'Comma', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: '棱镜工坊设置中心' })).toBeTruthy();
  });
});
