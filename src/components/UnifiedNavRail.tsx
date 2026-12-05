import React from 'react';
import {
  Code2,
  DownloadCloud,
  Languages,
  type LucideIcon,
  MessagesSquare,
  Moon,
  Plug,
  Power,
  Puzzle,
  Rocket,
  Sun,
  Sunset,
  UserRound,
} from 'lucide-react';
import { PrismStudioLogo } from '@prism/components/PrismStudioLogo';
import type { ThemeMode } from '@prism/types';
import { useI18n } from '@vault/i18n';

export type UnifiedAppPage = 'workbench' | 'sessions' | 'skills' | 'mcp' | 'accounts';
export const UNIFIED_APP_PAGES: UnifiedAppPage[] = [
  'workbench',
  'sessions',
  'skills',
  'mcp',
  'accounts',
];

const ICONS: Record<UnifiedAppPage, LucideIcon> = {
  workbench: Code2,
  sessions: MessagesSquare,
  skills: Puzzle,
  mcp: Plug,
  accounts: UserRound,
};

interface UnifiedNavRailProps {
  page: UnifiedAppPage;
  onPageChange: (page: UnifiedAppPage) => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onOpenQuickLaunch: () => void;
  hasUpdate?: boolean;
  updateVersion?: string | null;
  onOpenUpdater?: () => void;
  autoStartEnabled?: boolean;
  autoStartBusy?: boolean;
  onToggleAutoStart?: () => void;
}

const itemClass = (active: boolean) =>
  `relative w-[56px] rounded-xl flex flex-col items-center justify-center gap-1 transition-all duration-150 ${
    active
      ? 'bg-gradient-to-b from-blue-500/[0.15] to-indigo-500/[0.09] dark:from-blue-500/[0.24] dark:to-indigo-500/[0.15] text-blue-600 dark:text-sky-300 ring-1 ring-inset ring-blue-500/25 dark:ring-sky-400/30 font-semibold shadow-[0_2px_6px_rgba(37,99,235,0.10)]'
      : 'text-slate-500 dark:text-slate-400 hover:bg-slate-200/65 dark:hover:bg-white/[0.06] hover:text-slate-900 dark:hover:text-white'
  }`;

export const UnifiedNavRail: React.FC<UnifiedNavRailProps> = ({
  page,
  onPageChange,
  theme,
  onToggleTheme,
  onOpenQuickLaunch,
  hasUpdate = false,
  updateVersion = null,
  onOpenUpdater,
  autoStartEnabled = false,
  autoStartBusy = false,
  onToggleAutoStart,
}) => {
  const { locale, toggleLocale, t } = useI18n();

  const labels: Record<UnifiedAppPage, string> = {
    workbench: locale === 'zh' ? '工作台' : 'Studio',
    sessions: t.nav.sessions,
    skills: t.nav.skills,
    mcp: t.nav.mcp,
    accounts: t.nav.accounts,
  };

  const tooltips: Record<UnifiedAppPage, string> = {
    workbench:
      locale === 'zh'
        ? '棱镜工坊：代码开发、Markdown 与 PDF 科研工作台'
        : 'PrismStudio: Code, Markdown & PDF Workbench',
    sessions:
      locale === 'zh'
        ? 'AI 会话库：管理与检索 Codex / Claude / Antigravity / T3 Code 会话 (Ctrl+K)'
        : 'AI Sessions: Manage & Search Codex / Claude / Antigravity / T3 Code (Ctrl+K)',
    skills: locale === 'zh' ? '技能库管理 (Skills)' : 'Skills Manager',
    mcp: locale === 'zh' ? 'MCP 服务器统一管理' : 'MCP Servers Manager',
    accounts: locale === 'zh' ? '多账号与额度监控' : 'Accounts & Quota',
  };

  const themeTitle =
    theme === 'dark'
      ? t.header.switchToLight
      : theme === 'sepia'
        ? locale === 'zh'
          ? '切换深色模式（当前为护眼羊皮纸）'
          : 'Switch to Dark (Sepia active)'
        : t.header.switchToDark;

  const themeLabel =
    theme === 'dark'
      ? t.header.lightMode
      : theme === 'sepia'
        ? locale === 'zh'
          ? '护眼'
          : 'Sepia'
        : t.header.darkMode;

  return (
    <nav
      aria-label={t.nav.label}
      className="w-[68px] flex-shrink-0 flex flex-col items-center gap-1.5 pt-2.5 pb-2.5 border-r select-none z-50 transition-colors dp-no-print"
      style={{
        backgroundColor: 'var(--dp-sidebar)',
        borderColor: 'var(--dp-border)',
      }}
    >
      <button
        type="button"
        onClick={() => onPageChange('workbench')}
        title="棱镜工坊 PrismStudio · 一体化工作台"
        className="w-10 h-10 rounded-[13px] bg-gradient-to-br from-white via-slate-50 to-blue-50/70 dark:from-[#1d2842] dark:via-[#151e32] dark:to-[#111829] border border-slate-200/90 dark:border-slate-700/80 shadow-[0_3px_10px_rgba(15,23,42,0.08)] dark:shadow-[0_4px_12px_rgba(0,0,0,0.4)] flex items-center justify-center mb-1.5 flex-shrink-0 hover:scale-[1.03] transition-transform"
      >
        <PrismStudioLogo className="w-7 h-7" />
      </button>

      {UNIFIED_APP_PAGES.map((key, idx) => {
        const Icon = ICONS[key];
        const active = page === key;
        return (
          <React.Fragment key={key}>
            {idx === 1 && (
              <div
                className="w-8 my-0.5 border-t"
                style={{ borderColor: 'var(--dp-border-strong)', opacity: 0.6 }}
              />
            )}
            <button
              type="button"
              aria-current={active ? 'page' : undefined}
              title={tooltips[key]}
              onClick={() => onPageChange(key)}
              className={`${itemClass(active)} h-[50px] text-[11px]`}
            >
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-5 rounded-r-full bg-gradient-to-b from-blue-500 to-indigo-600 dark:from-sky-400 dark:to-blue-500 shadow-[0_0_8px_rgba(59,130,246,0.5)]"
                />
              )}
              <Icon size={18} strokeWidth={active ? 2.15 : 1.85} />
              <span className="leading-none">{labels[key]}</span>
            </button>
          </React.Fragment>
        );
      })}

      <div className="flex-1 min-h-[8px]" />

      <button
        type="button"
        onClick={onOpenQuickLaunch}
        title={t.nav.quickLaunchTooltip}
        aria-label={t.nav.quickLaunch}
        className="w-[54px] py-2 mb-1 rounded-xl flex flex-col items-center justify-center gap-1 text-[10.5px] font-medium text-slate-600 dark:text-slate-300 hover:bg-blue-50/90 dark:hover:bg-blue-500/12 hover:text-blue-600 dark:hover:text-sky-300 transition-all duration-150 select-none active:scale-[0.97]"
      >
        <Rocket size={16} />
        <span className="truncate max-w-full px-0.5 leading-none">{t.nav.quickLaunch}</span>
      </button>

      <div
        className="w-full px-1.5 pt-2 border-t flex flex-col items-center gap-1.5 flex-shrink-0"
        style={{ borderColor: 'var(--dp-border)' }}
      >
        {onToggleAutoStart && (
          <button
            type="button"
            disabled={autoStartBusy}
            aria-pressed={autoStartEnabled}
            onClick={onToggleAutoStart}
            title={
              autoStartEnabled
                ? locale === 'zh'
                  ? '开机自启动：已开启（每天登录 Windows 自动启动 PrismStudio · 点击关闭）'
                  : 'Launch at Windows login: Enabled (click to disable)'
                : locale === 'zh'
                  ? '开机自启动：已关闭（点击开启，开机自动启动 PrismStudio）'
                  : 'Launch at Windows login: Disabled (click to enable)'
            }
            aria-label={locale === 'zh' ? '开机自启动' : 'Auto-start at login'}
            className={`relative w-[54px] h-[36px] rounded-xl flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-all duration-150 disabled:opacity-60 ${
              autoStartEnabled
                ? 'bg-emerald-500/12 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 ring-1 ring-inset ring-emerald-500/30 font-semibold'
                : 'text-slate-500 dark:text-slate-400 hover:bg-slate-200/65 dark:hover:bg-white/[0.06] hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            {autoStartEnabled && (
              <span
                aria-hidden="true"
                className="absolute top-1 right-1.5 w-1.5 h-1.5 rounded-full bg-emerald-500"
              />
            )}
            <Power size={13} strokeWidth={autoStartEnabled ? 2.2 : 1.9} />
            <span className="leading-none">
              {autoStartEnabled
                ? locale === 'zh'
                  ? '已自启'
                  : 'Auto On'
                : locale === 'zh'
                  ? '自启'
                  : 'Auto'}
            </span>
          </button>
        )}
        {onOpenUpdater && (
          <button
            type="button"
            onClick={onOpenUpdater}
            title={
              hasUpdate && updateVersion
                ? locale === 'zh'
                  ? `发现新版本 v${updateVersion}，点击应用内一键更新`
                  : `New version v${updateVersion} available — click to update`
                : locale === 'zh'
                  ? '检查应用更新（GitHub Releases）'
                  : 'Check for updates (GitHub Releases)'
            }
            aria-label={locale === 'zh' ? '检查更新' : 'Check for updates'}
            className={`${itemClass(hasUpdate)} h-[36px] w-[54px] text-[10px]`}
          >
            {hasUpdate && (
              <span
                aria-hidden="true"
                className="absolute top-1 right-1.5 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#121826] animate-pulse"
              />
            )}
            <DownloadCloud size={14} strokeWidth={1.9} />
            <span className="leading-none">
              {hasUpdate
                ? locale === 'zh'
                  ? '有新版'
                  : 'Update'
                : locale === 'zh'
                  ? '更新'
                  : 'Update'}
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={toggleLocale}
          title={locale === 'zh' ? t.header.switchToEnglish : t.header.switchToChinese}
          className={`${itemClass(false)} h-[36px] w-[54px] text-[10px]`}
        >
          <Languages size={14} strokeWidth={1.9} />
          <span className="leading-none">{locale === 'zh' ? 'EN' : '中文'}</span>
        </button>
        <button
          type="button"
          onClick={onToggleTheme}
          title={themeTitle}
          className="w-[54px] h-[40px] rounded-xl flex flex-col items-center justify-center gap-1 text-[10px] font-medium bg-white/95 dark:bg-[#192338] border border-slate-200/90 dark:border-slate-700/75 text-slate-600 dark:text-slate-300 hover:border-blue-300 dark:hover:border-blue-400/40 hover:text-blue-600 dark:hover:text-sky-300 shadow-[0_1px_3px_rgba(15,23,42,0.05)] transition-all active:scale-[0.97]"
        >
          {theme === 'dark' ? (
            <Sun size={14} strokeWidth={2} className="text-amber-400" />
          ) : theme === 'sepia' ? (
            <Sunset size={14} strokeWidth={2} className="text-amber-600" />
          ) : (
            <Moon size={14} strokeWidth={2} className="text-indigo-500" />
          )}
          <span className="leading-none">{themeLabel}</span>
        </button>
      </div>
    </nav>
  );
};
