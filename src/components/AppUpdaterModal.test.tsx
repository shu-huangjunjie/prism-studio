import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppUpdaterModal } from './AppUpdaterModal';
import { formatUpdateError } from '@app/utils/appUpdater';

afterEach(cleanup);

describe('AppUpdaterModal & updater helpers', () => {
  it('renders available update notes and triggers install on click', () => {
    const onInstallNow = vi.fn();
    const onClose = vi.fn();

    render(
      <AppUpdaterModal
        open={true}
        status="available"
        currentVersion="1.0.0"
        isPortable={true}
        arch="arm64"
        availableUpdate={{
          currentVersion: '1.0.0',
          version: '1.0.1',
          body: '- 新增实时目录监听\n- 支持双架构自动更新',
          isPortable: true,
          arch: 'arm64',
          install: vi.fn(),
        }}
        progress={null}
        errorMessage={null}
        onClose={onClose}
        onCheckNow={vi.fn()}
        onInstallNow={onInstallNow}
      />
    );

    expect(screen.getByText('发现新版本 v1.0.1')).toBeTruthy();
    expect(screen.getByText(/便携版 \(ARM64\)/)).toBeTruthy();
    expect(screen.getByText(/新增实时目录监听/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /立即下载并重启更新/ }));
    expect(onInstallNow).toHaveBeenCalledTimes(1);
  });

  it('displays download progress bar and prevents closing while downloading', () => {
    const onClose = vi.fn();
    render(
      <AppUpdaterModal
        open={true}
        status="downloading"
        currentVersion="1.0.0"
        availableUpdate={{
          currentVersion: '1.0.0',
          version: '1.0.2',
          isPortable: false,
          arch: 'x64',
          install: vi.fn(),
        }}
        progress={{
          downloadedBytes: 5 * 1024 * 1024,
          totalBytes: 10 * 1024 * 1024,
          percent: 50,
        }}
        errorMessage={null}
        onClose={onClose}
        onCheckNow={vi.fn()}
        onInstallNow={vi.fn()}
      />
    );

    expect(screen.getByText(/5\.0 MB \/ 10\.0 MB \(50%\)/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '关闭更新窗口' })).toBeNull();
  });

  it('formats 404 and signature errors with clear user-facing guidance', () => {
    expect(formatUpdateError(new Error('404 Not Found'))).toContain('latest.json');
    expect(formatUpdateError(new Error('invalid signature'))).toContain('签名校验失败');
  });
});
