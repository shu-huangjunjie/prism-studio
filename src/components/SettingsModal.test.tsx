import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@vault/i18n';
import { SettingsModal } from './SettingsModal';
import { getDefaultKeybindings, type ResolvedKeybindings } from '../utils/keybindings';

const mockGetEngines = vi.fn();
const mockGetCacheStats = vi.fn();
const mockClearCache = vi.fn();

vi.mock('@prism/api/client', () => ({
  isTauriRuntime: () => true,
  getOfficeEnginesInfo: () => mockGetEngines(),
  getOfficeCacheStats: () => mockGetCacheStats(),
  clearOfficePreviewCache: () => mockClearCache(),
  revealInExplorer: vi.fn(),
}));

describe('SettingsModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEngines.mockResolvedValue({
      hasMsPowerpoint: true,
      hasMsWord: true,
      hasMsExcel: true,
      wpsPptProgId: null,
      wpsWordProgId: null,
      wpsExcelProgId: null,
      libreofficePath: null,
    });
    mockGetCacheStats.mockResolvedValue({
      cacheDir: 'C:\\Users\\demo\\AppData\\Local\\PrismStudio\\data\\office-cache',
      pdfCount: 3,
      totalBytes: 12 * 1024 * 1024,
    });
    mockClearCache.mockResolvedValue({
      cacheDir: 'C:\\Users\\demo\\AppData\\Local\\PrismStudio\\data\\office-cache',
      pdfCount: 0,
      totalBytes: 0,
    });
  });

  function renderModal(
    keybindings: ResolvedKeybindings = getDefaultKeybindings(),
    onChangeKeybindings = vi.fn()
  ) {
    return {
      onChangeKeybindings,
      ...render(
        <I18nProvider>
          <SettingsModal
            open
            onClose={vi.fn()}
            keybindings={keybindings}
            onChangeKeybindings={onChangeKeybindings}
            theme="light"
            onChangeTheme={vi.fn()}
            uiZoom={1}
            onChangeUiZoom={vi.fn()}
            fontSize={16}
            onChangeFontSize={vi.fn()}
            contentWidth="comfortable"
            onChangeContentWidth={vi.fn()}
            autoStartEnabled={true}
            autoStartBusy={false}
            onToggleAutoStart={vi.fn()}
            currentVersion="1.0.2"
            runtimeInfo={{ isPortable: false, arch: 'arm64', exePath: 'C:\\PrismStudio.exe' }}
            hasUpdate={false}
            updateVersion={null}
            onOpenUpdater={vi.fn()}
          />
        </I18nProvider>
      ),
    };
  }

  it('records a custom shortcut and resolves shortcut conflicts cleanly', async () => {
    const onChangeKeybindings = vi.fn();
    renderModal(getDefaultKeybindings(), onChangeKeybindings);

    // Search for quick-open-files row
    const row = document.querySelector('[data-shortcut-row="quick-open-files"]') as HTMLElement;
    expect(row).toBeTruthy();

    // Click "修改" and record Alt+J (no conflict)
    fireEvent.click(within(row).getByRole('button', { name: '修改' }));
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', altKey: true });

    await waitFor(() => {
      expect(onChangeKeybindings).toHaveBeenCalledTimes(1);
    });
    expect(onChangeKeybindings.mock.calls[0][0]['quick-open-files']).toBe('Alt+J');

    // Trigger conflict by recording Ctrl+K on quick-open-files
    fireEvent.click(within(row).getByRole('button', { name: '修改' }));
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });

    const replaceBtn = await screen.findByRole('button', { name: '替换并清空冲突项' });
    expect(replaceBtn).toBeTruthy();
    fireEvent.click(replaceBtn);

    await waitFor(() => {
      expect(onChangeKeybindings).toHaveBeenCalledTimes(2);
    });
    const updated = onChangeKeybindings.mock.calls[1][0] as ResolvedKeybindings;
    expect(updated['quick-open-files']).toBe('Ctrl+K');
    expect(updated['open-sessions-search']).toBe('');
  });

  it('displays Office engine status and clears Office preview cache', async () => {
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /办公与缓存/ }));

    expect(await screen.findByText('Microsoft PowerPoint')).toBeTruthy();
    expect(await screen.findByText('3 份')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /一键清理预览缓存/ }));
    await waitFor(() => {
      expect(mockClearCache).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('0 份')).toBeTruthy();
  });
});
