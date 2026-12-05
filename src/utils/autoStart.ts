import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '@prism/api/client';

export interface AutoStartStatus {
  enabled: boolean;
  supported: boolean;
  executablePath: string;
  registeredCommand: string | null;
  isDevBuild: boolean;
}

const BROWSER_MOCK_STORAGE_KEY = 'ps_autostart_mock';

export async function getAutoStartStatus(): Promise<AutoStartStatus> {
  if (!isTauriRuntime()) {
    let enabled = false;
    try {
      enabled = localStorage.getItem(BROWSER_MOCK_STORAGE_KEY) === '1';
    } catch {
      enabled = false;
    }
    return {
      enabled,
      supported: true,
      executablePath: 'PrismStudio.exe',
      registeredCommand: enabled ? '"PrismStudio.exe"' : null,
      isDevBuild: false,
    };
  }
  return invoke<AutoStartStatus>('get_auto_start_status');
}

export async function setAutoStartEnabled(
  enabled: boolean
): Promise<AutoStartStatus> {
  if (!isTauriRuntime()) {
    try {
      localStorage.setItem(BROWSER_MOCK_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
    return {
      enabled,
      supported: true,
      executablePath: 'PrismStudio.exe',
      registeredCommand: enabled ? '"PrismStudio.exe"' : null,
      isDevBuild: false,
    };
  }
  return invoke<AutoStartStatus>('set_auto_start_enabled', { enabled });
}
