import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type DownloadEvent, type Update } from '@tauri-apps/plugin-updater';
import { isTauriRuntime } from '@prism/api/client';

export const GITHUB_REPO_SLUG = 'shu-huangjunjie/prism-studio';
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases`;
export const FALLBACK_APP_VERSION = '1.0.0';

export interface AppRuntimeInfo {
  isPortable: boolean;
  arch: 'x64' | 'arm64' | string;
  exePath: string;
}

export interface UpdateDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface AvailableAppUpdate {
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
  isPortable: boolean;
  arch: string;
  install: (
    onProgress?: (progress: UpdateDownloadProgress) => void
  ) => Promise<void>;
}

export type AppUpdateCheckResult =
  | {
      status: 'available';
      currentVersion: string;
      runtime: AppRuntimeInfo;
      update: AvailableAppUpdate;
    }
  | {
      status: 'up-to-date';
      currentVersion: string;
      runtime: AppRuntimeInfo;
    }
  | {
      status: 'unsupported';
      currentVersion: string;
      runtime: AppRuntimeInfo;
    };

const DEFAULT_RUNTIME: AppRuntimeInfo = {
  isPortable: false,
  arch: 'x64',
  exePath: '',
};

export async function getCurrentAppVersion(): Promise<string> {
  if (!isTauriRuntime()) {
    return FALLBACK_APP_VERSION;
  }
  try {
    return await getVersion();
  } catch {
    return FALLBACK_APP_VERSION;
  }
}

export async function getAppRuntimeInfo(): Promise<AppRuntimeInfo> {
  if (!isTauriRuntime()) {
    return DEFAULT_RUNTIME;
  }
  try {
    return await invoke<AppRuntimeInfo>('get_app_runtime_info');
  } catch {
    return DEFAULT_RUNTIME;
  }
}

export function formatUpdateError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const lower = raw.toLowerCase();
  if (lower.includes('404') || lower.includes('not found')) {
    return '尚未在 GitHub Releases 检测到已发布的更新清单（latest.json）。请先推送首个 v* 标签触发自动发版。';
  }
  if (
    lower.includes('network') ||
    lower.includes('dns') ||
    lower.includes('timed out') ||
    lower.includes('connection') ||
    lower.includes('error sending request')
  ) {
    return `无法连接到 GitHub 更新服务器，请检查网络连接或代理设置。（${raw}）`;
  }
  if (lower.includes('signature') || lower.includes('pubkey')) {
    return `更新包签名校验失败，已中止安装以确保安全。（${raw}）`;
  }
  return raw || '检查更新时发生未知错误';
}

export async function checkForAppUpdate(): Promise<AppUpdateCheckResult> {
  const [currentVersion, runtime] = await Promise.all([
    getCurrentAppVersion(),
    getAppRuntimeInfo(),
  ]);
  if (!isTauriRuntime()) {
    return { status: 'unsupported', currentVersion, runtime };
  }

  const found: Update | null = await check();
  if (!found) {
    return { status: 'up-to-date', currentVersion, runtime };
  }

  return {
    status: 'available',
    currentVersion: found.currentVersion || currentVersion,
    runtime,
    update: {
      currentVersion: found.currentVersion || currentVersion,
      version: found.version,
      date: found.date,
      body: found.body,
      isPortable: runtime.isPortable,
      arch: runtime.arch,
      install: async (onProgress) => {
        if (runtime.isPortable) {
          // Portable edition: download arch-matched portable.zip, verify SHA-256 + PE header,
          // atomically swap PrismStudio.exe in-place while preserving ./data/, and relaunch.
          const unlisten = await listen<UpdateDownloadProgress>(
            'portable-update-progress',
            (ev) => {
              onProgress?.(ev.payload);
            }
          );
          try {
            await invoke('install_portable_update', {
              version: found.version,
              repoSlug: GITHUB_REPO_SLUG,
            });
          } finally {
            unlisten();
          }
          return;
        }

        // Installer edition: official signed NSIS updater + relaunch.
        let totalBytes: number | null = null;
        let downloadedBytes = 0;

        await found.downloadAndInstall((event: DownloadEvent) => {
          if (event.event === 'Started') {
            totalBytes =
              typeof event.data.contentLength === 'number' &&
              event.data.contentLength > 0
                ? event.data.contentLength
                : null;
            downloadedBytes = 0;
            onProgress?.({
              downloadedBytes,
              totalBytes,
              percent: totalBytes ? 0 : null,
            });
          } else if (event.event === 'Progress') {
            downloadedBytes += event.data.chunkLength;
            const percent =
              totalBytes && totalBytes > 0
                ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
                : null;
            onProgress?.({ downloadedBytes, totalBytes, percent });
          } else if (event.event === 'Finished') {
            onProgress?.({
              downloadedBytes: totalBytes ?? downloadedBytes,
              totalBytes,
              percent: 100,
            });
          }
        });

        await relaunch();
      },
    },
  };
}
