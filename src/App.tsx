import React, { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  getContextMenuStatus,
  getGlobalHotkeyStatus,
  isTauriRuntime,
  setCloseToTray,
  setContextMenuEnabled,
  setGlobalHotkeyConfig,
} from '@prism/api/client';
import type { ContentWidth, PrismBridgeAction, ThemeMode } from '@prism/types';
import { PrismWorkbench } from '@prism/PrismWorkbench';
import { VaultWorkspace, type VaultTab } from '@vault/VaultWorkspace';
import { inProcessBridge } from './bridge/inProcessBridge';
import {
  AppUpdaterModal,
  type UpdaterUiStatus,
} from './components/AppUpdaterModal';
import { SettingsModal, type SettingsTabId } from './components/SettingsModal';
import { UnifiedNavRail, type UnifiedAppPage } from './components/UnifiedNavRail';
import {
  getAutoStartStatus,
  setAutoStartEnabled,
} from './utils/autoStart';
import {
  computeKeybindingOverrides,
  formatShortcutLabel,
  loadResolvedKeybindings,
  matchesShortcut,
  saveKeybindingOverrides,
  subscribeKeybindings,
  type ResolvedKeybindings,
} from './utils/keybindings';
import {
  checkForAppUpdate,
  FALLBACK_APP_VERSION,
  formatUpdateError,
  getAppRuntimeInfo,
  getCurrentAppVersion,
  type AppRuntimeInfo,
  type AvailableAppUpdate,
  type UpdateDownloadProgress,
} from './utils/appUpdater';

const VAULT_TABS: VaultTab[] = ['sessions', 'skills', 'mcp', 'accounts'];

function isVaultTab(page: UnifiedAppPage): page is VaultTab {
  return (VAULT_TABS as string[]).includes(page);
}

export const App: React.FC = () => {
  const [page, setPage] = useState<UnifiedAppPage>('workbench');
  const [lastVaultTab, setLastVaultTab] = useState<VaultTab>('sessions');
  const [vaultMounted, setVaultMounted] = useState<boolean>(false);
  const [quickLaunchOpen, setQuickLaunchOpen] = useState<boolean>(false);

  // Settings Center & customizable keyboard shortcuts state
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('shortcuts');
  const [keybindings, setKeybindings] = useState<ResolvedKeybindings>(() =>
    loadResolvedKeybindings()
  );
  const [docFontSize, setDocFontSize] = useState<number>(16);
  const [docContentWidth, setDocContentWidth] = useState<ContentWidth>('comfortable');
  const [restoreTabsOnStartup, setRestoreTabsOnStartup] = useState<boolean>(true);
  const [closeToTray, setCloseToTrayState] = useState<boolean>(true);
  const [globalHotkeyEnabled, setGlobalHotkeyEnabled] = useState<boolean>(true);
  const [globalHotkey, setGlobalHotkey] = useState<string>('Ctrl+Alt+Space');
  const [globalHotkeyError, setGlobalHotkeyError] = useState<string | null>(null);
  const [contextMenuEnabled, setContextMenuEnabledState] = useState<boolean>(false);
  const [contextMenuBusy, setContextMenuBusy] = useState<boolean>(false);

  // In-app GitHub Releases auto-updater state
  const [updaterOpen, setUpdaterOpen] = useState<boolean>(false);
  const [updaterStatus, setUpdaterStatus] = useState<UpdaterUiStatus>('idle');
  const [currentVersion, setCurrentVersion] = useState<string>(FALLBACK_APP_VERSION);
  const [runtimeInfo, setRuntimeInfo] = useState<AppRuntimeInfo>({
    isPortable: false,
    arch: 'x64',
    exePath: '',
  });
  const [availableUpdate, setAvailableUpdate] = useState<AvailableAppUpdate | null>(
    null
  );
  const [updateProgress, setUpdateProgress] =
    useState<UpdateDownloadProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] =
    useState<boolean>(false);

  // Windows auto-start state
  const [autoStartEnabled, setAutoStartEnabledState] = useState<boolean>(false);
  const [autoStartBusy, setAutoStartBusy] = useState<boolean>(false);
  const [shellToast, setShellToast] = useState<{
    kind: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);
  const shellToastTimerRef = useRef<number | null>(null);

  const showShellToast = useCallback(
    (kind: 'success' | 'error' | 'info', text: string) => {
      setShellToast({ kind, text });
      if (shellToastTimerRef.current !== null) {
        window.clearTimeout(shellToastTimerRef.current);
      }
      shellToastTimerRef.current = window.setTimeout(() => {
        setShellToast(null);
      }, 3200);
    },
    []
  );

  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved =
      localStorage.getItem('ps_theme_cache') || localStorage.getItem('cv_theme_v2');
    if (saved === 'dark' || saved === 'sepia' || saved === 'light') {
      return saved;
    }
    return 'light';
  });

  const [uiZoom, setUiZoom] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem('ps_ui_zoom'));
      if (Number.isFinite(raw) && raw >= 0.7 && raw <= 1.8) {
        return Number(raw.toFixed(2));
      }
    } catch {
      // Ignore storage errors
    }
    return 1;
  });
  const [uiZoomHud, setUiZoomHud] = useState<number | null>(null);
  const uiZoomHudTimerRef = useRef<number | null>(null);
  const uiWheelAccumRef = useRef<number>(0);

  const showUiZoomHud = useCallback((nextZoom: number) => {
    setUiZoomHud(nextZoom);
    if (uiZoomHudTimerRef.current !== null) {
      window.clearTimeout(uiZoomHudTimerRef.current);
    }
    uiZoomHudTimerRef.current = window.setTimeout(() => {
      setUiZoomHud(null);
    }, 1400);
  }, []);

  const applyUiZoom = useCallback(
    (updater: (prev: number) => number) => {
      setUiZoom((prev) => {
        const next = Math.min(1.8, Math.max(0.7, Number(updater(prev).toFixed(2))));
        showUiZoomHud(next);
        return next;
      });
    },
    [showUiZoomHud]
  );

  // Sync Tauri WebView zoom factor & persist across restarts
  useEffect(() => {
    try {
      localStorage.setItem('ps_ui_zoom', String(uiZoom));
    } catch {
      // Ignore storage errors
    }
    if (isTauriRuntime()) {
      void getCurrentWebview()
        .setZoom(uiZoom)
        .catch(() => {});
    }
  }, [uiZoom]);

  useEffect(() => {
    return () => {
      if (uiZoomHudTimerRef.current !== null) {
        window.clearTimeout(uiZoomHudTimerRef.current);
      }
      if (shellToastTimerRef.current !== null) {
        window.clearTimeout(shellToastTimerRef.current);
      }
    };
  }, []);

  // Context-aware UI zoom via Ctrl + Wheel:
  // - Inside ImagePane / PdfPane / Lightbox: zoom ONLY the image or PDF
  // - Inside Markdown / Code editor: zoom ONLY document/code font size
  // - Anywhere else on the app UI (sidebar, topbar, nav rail, welcome, file info, Vault): zoom the entire UI
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) {
        uiWheelAccumRef.current = 0;
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          '[data-lightbox-modal="true"], [data-pdf-zoom-host="true"], [data-image-zoom-host="true"], [data-doc-zoom-host="true"]'
        )
      ) {
        // Prevent browser default zoom; let the specific pane handle its own zoom
        e.preventDefault();
        return;
      }

      e.preventDefault();
      if (e.deltaY === 0) return;

      const stepDelta = 0.05;
      if (Math.abs(e.deltaY) >= 40) {
        uiWheelAccumRef.current = 0;
        applyUiZoom((z) => z + (e.deltaY < 0 ? stepDelta : -stepDelta));
      } else {
        uiWheelAccumRef.current += e.deltaY;
        if (Math.abs(uiWheelAccumRef.current) >= 32) {
          const dir = uiWheelAccumRef.current < 0 ? 1 : -1;
          uiWheelAccumRef.current = 0;
          applyUiZoom((z) => z + dir * stepDelta);
        }
      }
    };

    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => {
      window.removeEventListener('wheel', onWheel, { capture: true });
    };
  }, [applyUiZoom]);

  // Allow resetting UI zoom via customizable reset-ui-zoom shortcut (or Ctrl+0/+/- on Vault pages)
  useEffect(() => {
    const onResetKey = (e: KeyboardEvent) => {
      if (matchesShortcut(e, keybindings['reset-ui-zoom'])) {
        e.preventDefault();
        applyUiZoom(() => 1);
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || page === 'workbench') return;
      if (e.key === '0') {
        e.preventDefault();
        applyUiZoom(() => 1);
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        applyUiZoom((z) => z + 0.05);
      } else if (e.key === '-') {
        e.preventDefault();
        applyUiZoom((z) => z - 0.05);
      }
    };
    const onExternalReset = () => applyUiZoom(() => 1);
    window.addEventListener('keydown', onResetKey);
    window.addEventListener('prism://reset-ui-zoom', onExternalReset);
    return () => {
      window.removeEventListener('keydown', onResetKey);
      window.removeEventListener('prism://reset-ui-zoom', onExternalReset);
    };
  }, [applyUiZoom, keybindings, page]);

  // Synchronize both PrismStudio (`data-theme`) and Context Vault (`.dark` class)
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('ps_theme_cache', theme);
      localStorage.setItem('cv_theme_v2', theme === 'dark' ? 'dark' : 'light');
    } catch {
      // Ignore storage errors in restricted environments
    }
  }, [theme]);

  const handleChangeTheme = useCallback((next: ThemeMode) => {
    setTheme(next);
  }, []);

  const handleToggleRailTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const handlePageChange = useCallback((next: UnifiedAppPage) => {
    setPage(next);
    if (isVaultTab(next)) {
      setLastVaultTab(next);
      setVaultMounted(true);
    }
  }, []);

  const handleActivateWorkbench = useCallback(() => {
    setPage('workbench');
  }, []);

  const handleOpenInWorkbench = useCallback((action: PrismBridgeAction) => {
    setPage('workbench');
    inProcessBridge.dispatchToWorkbench(action);
  }, []);

  const handleOpenInVault = useCallback(
    (conversationId?: string | null, projectPath?: string | null) => {
      setVaultMounted(true);
      setLastVaultTab('sessions');
      setPage('sessions');
      inProcessBridge.dispatchToVault({
        conversationId: conversationId ?? undefined,
        projectPath: projectPath ?? undefined,
      });
    },
    []
  );

  const handleOpenQuickLaunch = useCallback(() => {
    setVaultMounted(true);
    setQuickLaunchOpen(true);
  }, []);

  const runUpdateCheck = useCallback(async (silent: boolean) => {
    if (!silent) {
      setUpdaterStatus('checking');
      setUpdateError(null);
      setUpdateProgress(null);
    }
    try {
      const result = await checkForAppUpdate();
      setCurrentVersion(result.currentVersion);
      setRuntimeInfo(result.runtime);
      if (result.status === 'available') {
        setAvailableUpdate(result.update);
        setUpdaterStatus('available');
        setUpdateBannerDismissed(false);
      } else if (result.status === 'up-to-date') {
        setAvailableUpdate(null);
        if (!silent) {
          setUpdaterStatus('up-to-date');
        }
      } else {
        setAvailableUpdate(null);
        if (!silent) {
          setUpdaterStatus('unsupported');
        }
      }
    } catch (err) {
      if (!silent) {
        setUpdateError(formatUpdateError(err));
        setUpdaterStatus('error');
      }
    }
  }, []);

  const handleOpenUpdater = useCallback(() => {
    setUpdaterOpen(true);
    if (
      updaterStatus === 'idle' ||
      updaterStatus === 'error' ||
      updaterStatus === 'up-to-date'
    ) {
      void runUpdateCheck(false);
    }
  }, [runUpdateCheck, updaterStatus]);

  const handleInstallUpdate = useCallback(async () => {
    if (!availableUpdate) return;
    setUpdateError(null);
    setUpdateProgress({ downloadedBytes: 0, totalBytes: null, percent: 0 });
    setUpdaterStatus('downloading');
    try {
      await availableUpdate.install((progress) => {
        setUpdateProgress(progress);
        if (progress.percent === 100) {
          setUpdaterStatus('installing');
        }
      });
    } catch (err) {
      setUpdateError(formatUpdateError(err));
      setUpdaterStatus('error');
    }
  }, [availableUpdate]);

  const handleToggleAutoStart = useCallback(async () => {
    if (autoStartBusy) return;
    setAutoStartBusy(true);
    try {
      const nextDesired = !autoStartEnabled;
      const status = await setAutoStartEnabled(nextDesired);
      setAutoStartEnabledState(status.enabled);
      if (status.enabled) {
        showShellToast(
          'success',
          status.isDevBuild
            ? '已开启开机自启动（当前为开发版，建议安装正式版后开启）'
            : '已开启 Windows 开机自启动，以后开机将自动启动 PrismStudio'
        );
      } else {
        showShellToast('info', '已关闭 Windows 开机自启动');
      }
    } catch (err) {
      showShellToast('error', `设置开机自启动失败：${String(err)}`);
    } finally {
      setAutoStartBusy(false);
    }
  }, [autoStartBusy, autoStartEnabled, showShellToast]);

  const handleToggleAutoStartRef = useRef(handleToggleAutoStart);
  handleToggleAutoStartRef.current = handleToggleAutoStart;

  // Load initial Windows auto-start state & listen for Command Palette toggle
  useEffect(() => {
    let active = true;
    void getAutoStartStatus()
      .then((status) => {
        if (active) setAutoStartEnabledState(status.enabled);
      })
      .catch(() => {});

    const onCommandToggle = () => {
      void handleToggleAutoStartRef.current();
    };
    window.addEventListener('prism://toggle-autostart', onCommandToggle);
    return () => {
      active = false;
      window.removeEventListener('prism://toggle-autostart', onCommandToggle);
    };
  }, []);

  // Load local version/runtime info and run a quiet startup update check in desktop builds
  useEffect(() => {
    let active = true;
    void Promise.all([getCurrentAppVersion(), getAppRuntimeInfo()]).then(
      ([ver, rt]) => {
        if (active) {
          setCurrentVersion(ver);
          setRuntimeInfo(rt);
        }
      }
    );
    if (!isTauriRuntime()) return () => { active = false; };
    const timer = window.setTimeout(() => {
      if (active) {
        void runUpdateCheck(true);
      }
    }, 4500);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [runUpdateCheck]);

  const handleOpenSettings = useCallback((tab: SettingsTabId = 'shortcuts') => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const handleChangeKeybindings = useCallback((next: ResolvedKeybindings) => {
    const overrides = computeKeybindingOverrides(next);
    const resolved = saveKeybindingOverrides(overrides, true);
    setKeybindings(resolved);
  }, []);

  const handleChangeDocFontSize = useCallback((nextSize: number) => {
    const clamped = Math.min(26, Math.max(12, Math.round(nextSize)));
    setDocFontSize(clamped);
    window.dispatchEvent(
      new CustomEvent('prism://set-reading-prefs', { detail: { fontSize: clamped } })
    );
  }, []);

  const handleChangeDocContentWidth = useCallback((nextWidth: ContentWidth) => {
    setDocContentWidth(nextWidth);
    window.dispatchEvent(
      new CustomEvent('prism://set-reading-prefs', { detail: { contentWidth: nextWidth } })
    );
  }, []);

  const handleToggleRestoreTabs = useCallback(() => {
    setRestoreTabsOnStartup((prev) => {
      const next = !prev;
      window.dispatchEvent(
        new CustomEvent('prism://set-reading-prefs', {
          detail: { restoreTabsOnStartup: next },
        })
      );
      showShellToast(
        'info',
        next ? '已开启重启自动恢复打开的标签页' : '已关闭重启自动恢复标签页'
      );
      return next;
    });
  }, [showShellToast]);

  const handleToggleCloseToTray = useCallback(async () => {
    const next = !closeToTray;
    try {
      await setCloseToTray(next);
      setCloseToTrayState(next);
      showShellToast(
        'info',
        next ? '关闭窗口时将最小化到右下角系统托盘' : '关闭窗口时将直接退出程序'
      );
    } catch (err) {
      showShellToast('error', `更新托盘设置失败：${String(err)}`);
    }
  }, [closeToTray, showShellToast]);

  const handleUpdateGlobalHotkey = useCallback(
    async (enabled: boolean, shortcut: string) => {
      try {
        const res = await setGlobalHotkeyConfig(enabled, shortcut);
        setGlobalHotkeyEnabled(res.enabled);
        setGlobalHotkey(res.shortcut);
        setGlobalHotkeyError(res.error ?? null);
        if (res.error) {
          showShellToast('error', res.error);
        } else if (res.enabled) {
          showShellToast('success', `系统全局唤起热键已生效：${res.shortcut}`);
        } else {
          showShellToast('info', '已关闭系统全局唤起热键');
        }
      } catch (err) {
        setGlobalHotkeyError(String(err));
      }
    },
    [showShellToast]
  );

  const handleToggleContextMenu = useCallback(async () => {
    if (contextMenuBusy) return;
    setContextMenuBusy(true);
    try {
      const res = await setContextMenuEnabled(!contextMenuEnabled);
      setContextMenuEnabledState(res.enabled);
      showShellToast(
        res.enabled ? 'success' : 'info',
        res.enabled
          ? '已添加 Windows 右键菜单「用 PrismStudio 打开」'
          : '已移除 Windows 右键菜单集成'
      );
    } catch (err) {
      showShellToast('error', `设置右键菜单失败：${String(err)}`);
    } finally {
      setContextMenuBusy(false);
    }
  }, [contextMenuBusy, contextMenuEnabled, showShellToast]);

  // Load desktop integration statuses (global hotkey, context menu) & tray menu open-settings event
  useEffect(() => {
    let active = true;
    void getGlobalHotkeyStatus()
      .then((st) => {
        if (!active) return;
        setGlobalHotkeyEnabled(st.enabled);
        if (st.shortcut) setGlobalHotkey(st.shortcut);
        setGlobalHotkeyError(st.error ?? null);
      })
      .catch(() => {});
    void getContextMenuStatus()
      .then((st) => {
        if (active) setContextMenuEnabledState(st.enabled);
      })
      .catch(() => {});

    let unlistenTray: (() => void) | null = null;
    if (isTauriRuntime()) {
      void listen<string>('prism-open-settings', (evt) => {
        if (!active) return;
        const tab = (evt.payload as SettingsTabId) || 'shortcuts';
        handleOpenSettings(tab);
      }).then((fn) => {
        if (active) unlistenTray = fn;
        else fn();
      });
    }
    return () => {
      active = false;
      unlistenTray?.();
    };
  }, [handleOpenSettings]);

  // Keep keybindings & reading prefs synchronized with PrismWorkbench events
  useEffect(() => {
    const unsubKb = subscribeKeybindings((next) => setKeybindings(next));
    const onOpenSettingsEvt = (e: Event) => {
      const tab = (e as CustomEvent<{ tab?: SettingsTabId }>).detail?.tab;
      handleOpenSettings(tab || 'shortcuts');
    };
    const onReadingSync = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          fontSize?: number;
          contentWidth?: ContentWidth;
          restoreTabsOnStartup?: boolean;
          closeToTray?: boolean;
        }>
      ).detail;
      if (typeof detail?.fontSize === 'number') setDocFontSize(detail.fontSize);
      if (detail?.contentWidth) setDocContentWidth(detail.contentWidth);
      if (typeof detail?.restoreTabsOnStartup === 'boolean') {
        setRestoreTabsOnStartup(detail.restoreTabsOnStartup);
      }
      if (typeof detail?.closeToTray === 'boolean') {
        setCloseToTrayState(detail.closeToTray);
      }
    };
    window.addEventListener('prism://open-settings', onOpenSettingsEvt);
    window.addEventListener('prism://reading-prefs-synced', onReadingSync);
    return () => {
      unsubKb();
      window.removeEventListener('prism://open-settings', onOpenSettingsEvt);
      window.removeEventListener('prism://reading-prefs-synced', onReadingSync);
    };
  }, [handleOpenSettings]);

  // Global cross-module customizable shortcuts: Settings, AI Sessions search, Quick Launch
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (matchesShortcut(e, keybindings['open-settings'])) {
        e.preventDefault();
        setSettingsOpen((prev) => !prev);
      } else if (matchesShortcut(e, keybindings['open-sessions-search'])) {
        e.preventDefault();
        setVaultMounted(true);
        setLastVaultTab('sessions');
        setPage('sessions');
        window.setTimeout(() => {
          const input = document.getElementById(
            'sidebar-search'
          ) as HTMLInputElement | null;
          input?.focus();
          input?.select();
        }, 40);
      } else if (matchesShortcut(e, keybindings['toggle-quick-launch'])) {
        e.preventDefault();
        setVaultMounted(true);
        setQuickLaunchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [keybindings]);

  // Sync window title when on Vault pages (Workbench manages its own title when visible)
  useEffect(() => {
    if (page === 'workbench') return;
    const labelMap: Record<VaultTab, string> = {
      sessions: 'AI 会话库',
      skills: '技能管理',
      mcp: 'MCP 管理',
      accounts: '账号与额度',
    };
    const nextTitle = `${labelMap[page]} — 棱镜工坊 PrismStudio`;
    document.title = nextTitle;
    if (isTauriRuntime()) {
      void getCurrentWindow()
        .setTitle(nextTitle)
        .catch(() => {});
    }
  }, [page]);

  return (
    <div className="h-screen w-screen flex overflow-hidden">
      <UnifiedNavRail
        page={page}
        onPageChange={handlePageChange}
        hasUpdate={Boolean(availableUpdate)}
        updateVersion={availableUpdate?.version ?? null}
        onOpenSettings={() => handleOpenSettings('shortcuts')}
        settingsShortcut={
          keybindings['open-settings']
            ? formatShortcutLabel(keybindings['open-settings'])
            : ''
        }
        sessionsShortcut={
          keybindings['open-sessions-search']
            ? formatShortcutLabel(keybindings['open-sessions-search'])
            : ''
        }
      />

      <div className="flex-1 min-w-0 h-full relative overflow-hidden">
        {/* Keep-Alive PrismStudio Workbench (default landing view) */}
        <div
          className={
            page === 'workbench' ? 'h-full w-full flex flex-col' : 'hidden'
          }
        >
          <PrismWorkbench
            isVisible={page === 'workbench'}
            theme={theme}
            onChangeTheme={handleChangeTheme}
            onSyncBootTheme={handleChangeTheme}
            onOpenInVault={handleOpenInVault}
            onActivateWorkbench={handleActivateWorkbench}
          />
        </div>

        {/* Keep-Alive Context Vault Suite (lazy mounted on first visit / jump) */}
        {vaultMounted && (
          <div
            className={
              page !== 'workbench' ? 'h-full w-full flex flex-col' : 'hidden'
            }
          >
            <VaultWorkspace
              activePage={isVaultTab(page) ? page : lastVaultTab}
              isVisible={page !== 'workbench'}
              onNavigatePage={(tab) => handlePageChange(tab)}
              onOpenInWorkbench={handleOpenInWorkbench}
              quickLaunchOpen={quickLaunchOpen}
              onSetQuickLaunchOpen={setQuickLaunchOpen}
            />
          </div>
        )}
      </div>

      {/* Subtle floating banner when a newer GitHub Release is detected */}
      {availableUpdate && !updaterOpen && !updateBannerDismissed && (
        <div
          role="status"
          className="fixed bottom-10 right-6 z-[115] flex items-center gap-2.5 px-3.5 py-2 rounded-xl border shadow-xl text-xs"
          style={{
            backgroundColor: 'var(--dp-elevated)',
            borderColor: 'var(--dp-border-strong)',
            color: 'var(--dp-text)',
          }}
        >
          <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          <span className="font-semibold">
            发现新版本 v{availableUpdate.version}
          </span>
          <button
            type="button"
            onClick={() => setUpdaterOpen(true)}
            className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold transition"
          >
            立即更新
          </button>
          <button
            type="button"
            onClick={() => setUpdateBannerDismissed(true)}
            aria-label="稍后提醒"
            className="px-1.5 py-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10 opacity-70 hover:opacity-100"
          >
            ×
          </button>
        </div>
      )}

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        onClose={() => setSettingsOpen(false)}
        keybindings={keybindings}
        onChangeKeybindings={handleChangeKeybindings}
        theme={theme}
        onChangeTheme={handleChangeTheme}
        uiZoom={uiZoom}
        onChangeUiZoom={(next) => applyUiZoom(() => next)}
        fontSize={docFontSize}
        onChangeFontSize={handleChangeDocFontSize}
        contentWidth={docContentWidth}
        onChangeContentWidth={handleChangeDocContentWidth}
        autoStartEnabled={autoStartEnabled}
        autoStartBusy={autoStartBusy}
        onToggleAutoStart={() => void handleToggleAutoStart()}
        onOpenQuickLaunch={handleOpenQuickLaunch}
        restoreTabsOnStartup={restoreTabsOnStartup}
        onToggleRestoreTabs={handleToggleRestoreTabs}
        closeToTray={closeToTray}
        onToggleCloseToTray={() => void handleToggleCloseToTray()}
        globalHotkeyEnabled={globalHotkeyEnabled}
        globalHotkey={globalHotkey}
        globalHotkeyError={globalHotkeyError}
        onUpdateGlobalHotkey={(en, sc) => void handleUpdateGlobalHotkey(en, sc)}
        contextMenuEnabled={contextMenuEnabled}
        contextMenuBusy={contextMenuBusy}
        onToggleContextMenu={() => void handleToggleContextMenu()}
        currentVersion={currentVersion}
        runtimeInfo={runtimeInfo}
        hasUpdate={Boolean(availableUpdate)}
        updateVersion={availableUpdate?.version ?? null}
        onOpenUpdater={handleOpenUpdater}
      />

      <AppUpdaterModal
        open={updaterOpen}
        status={updaterStatus}
        currentVersion={currentVersion}
        isPortable={runtimeInfo.isPortable}
        arch={runtimeInfo.arch}
        availableUpdate={availableUpdate}
        progress={updateProgress}
        errorMessage={updateError}
        onClose={() => setUpdaterOpen(false)}
        onCheckNow={() => void runUpdateCheck(false)}
        onInstallNow={() => void handleInstallUpdate()}
      />

      {/* Floating Auto-Start / Shell Status Toast */}
      {shellToast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-10 left-1/2 -translate-x-1/2 z-[125] flex items-center gap-2 px-4 py-2 rounded-full border shadow-xl text-xs font-semibold select-none ${
            shellToast.kind === 'error'
              ? 'bg-rose-950/95 border-rose-500/50 text-rose-100'
              : shellToast.kind === 'success'
                ? 'bg-emerald-950/92 border-emerald-500/45 text-emerald-100'
                : 'bg-slate-900/92 border-slate-700 text-slate-100'
          }`}
        >
          <span>{shellToast.text}</span>
        </div>
      )}

      {/* Floating UI Zoom HUD */}
      {uiZoomHud !== null && (
        <div
          className="fixed bottom-9 left-1/2 -translate-x-1/2 z-[120] flex items-center gap-2 px-3.5 py-1.5 rounded-full border shadow-xl text-xs font-semibold select-none"
          style={{
            backgroundColor: 'var(--dp-elevated)',
            borderColor: 'var(--dp-border-strong)',
            color: 'var(--dp-text)',
          }}
        >
          <span>界面缩放 {Math.round(uiZoomHud * 100)}%</span>
          {Math.round(uiZoomHud * 100) !== 100 && (
            <button
              type="button"
              onClick={() => applyUiZoom(() => 1)}
              className="px-1.5 py-0.5 rounded bg-blue-600 hover:bg-blue-700 text-white text-[10.5px] font-semibold transition"
            >
              重置 100%
            </button>
          )}
        </div>
      )}
    </div>
  );
};
