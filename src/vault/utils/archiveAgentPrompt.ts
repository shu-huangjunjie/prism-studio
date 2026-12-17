import type { MachineArchiveConfig } from '../types';

export type AgentSetupMode = 'configure_and_push' | 'configure_only' | 'clone_and_restore';

export interface BuildNewMachineAgentPromptInput {
  remoteUrl: string;
  branch?: string;
  suggestedLocalDir?: string;
  targetMachineName?: string;
  sourceMachineName?: string;
  knownMachines?: string[];
  groupByMachineDir?: boolean;
  format?: 'both' | 'markdown' | 'json';
  syncBeforeExport?: boolean;
  includeArchived?: boolean;
  mode?: AgentSetupMode;
}

/**
 * Detects whether a URL points to the public PrismStudio software repo itself
 * rather than a user's private conversation backup repo.
 */
export function isLikelyPublicPrismStudioRepo(rawUrl: string): boolean {
  const clean = rawUrl.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
  return (
    clean === 'https://github.com/shu-huangjunjie/prism-studio' ||
    clean === 'http://github.com/shu-huangjunjie/prism-studio' ||
    clean === 'git@github.com:shu-huangjunjie/prism-studio'
  );
}

/**
 * Infers a clean folder name (e.g. `ai-conversations-backup`) from either the
 * current archive path or the GitHub remote URL.
 */
export function inferArchiveFolderName(targetDir: string, remoteUrl: string): string {
  const cleanedDir = targetDir.trim().replace(/[\\/]+$/, '');
  if (cleanedDir) {
    const parts = cleanedDir.split(/[\\/]/).filter(Boolean);
    const tail = parts[parts.length - 1];
    if (tail && !/^[a-zA-Z]:$/.test(tail)) {
      return tail;
    }
  }
  const cleanedRemote = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (cleanedRemote) {
    const tail = cleanedRemote.split(/[/:]/).filter(Boolean).pop();
    if (tail) {
      return tail;
    }
  }
  return 'ai-conversations-backup';
}

/**
 * Builds a concise, self-contained setup prompt that can be pasted directly into
 * Antigravity / Codex / Claude Code / T3 Code on another computer to configure
 * PrismStudio's multi-machine archive repository in one pass.
 */
export function buildNewMachineAgentPrompt(input: BuildNewMachineAgentPromptInput): string {
  const remoteUrl =
    input.remoteUrl.trim() || 'https://github.com/<你的GitHub用户名>/ai-conversations-backup.git';
  const branch = input.branch?.trim() || 'main';
  const folderName = inferArchiveFolderName(input.suggestedLocalDir || '', remoteUrl);
  const suggestedDir = input.suggestedLocalDir?.trim() || `D:\\${folderName}`;
  const targetMachineName = input.targetMachineName?.trim() || '';
  const groupByMachineDir = input.groupByMachineDir ?? true;
  const format = input.format ?? 'both';
  const syncBeforeExport = input.syncBeforeExport ?? true;
  const includeArchived = input.includeArchived ?? true;
  const mode: AgentSetupMode = input.mode ?? 'configure_and_push';

  const existingSet = new Set<string>();
  for (const m of input.knownMachines ?? []) {
    const t = m.trim();
    if (t) existingSet.add(t);
  }
  if (input.sourceMachineName?.trim()) {
    existingSet.add(input.sourceMachineName.trim());
  }
  const existingMachines = Array.from(existingSet);

  const configTemplate = {
    targetDir: suggestedDir,
    remoteUrl,
    branch,
    machineName: targetMachineName || '<请替换为本机自定义标识名>',
    groupByMachineDir,
    format,
    syncBeforeExport,
    includeArchived,
  };

  const modeTitle =
    mode === 'configure_and_push'
      ? '配置新电脑的 PrismStudio 会话归档，并立即完成首次全量备份推送'
      : mode === 'configure_only'
        ? '仅帮我配好新电脑的 PrismStudio 会话归档环境（随后我自己点一键推送）'
        : '克隆我的多机对话归档仓库并配置好 PrismStudio，方便换机还原或接力历史对话';

  const lines: string[] = [
    `请帮我在这台电脑上完成：${modeTitle}。`,
    '',
    '## 一、我的私有归档仓库信息（请严格使用此私有仓库，严禁推到公开仓库）',
    `- **GitHub 私有仓库地址**：\`${remoteUrl}\``,
    `- **目标分支**：\`${branch}\``,
    `- **建议本地保存目录**：\`${suggestedDir}\`（若本机无该盘符或空间不足，请自动改选空间充裕的非系统盘目录，如 \`E:\\${folderName}\` 或 \`%USERPROFILE%\\${folderName}\`）`,
    `- **按机器名隔离目录**：\`${groupByMachineDir ? 'true（写入 machines/<machineName>/）' : 'false'}\``,
    `- **导出格式 / 选项**：\`format=${format}\`，\`syncBeforeExport=${syncBeforeExport}\`，\`includeArchived=${includeArchived}\``,
    targetMachineName
      ? `- **本机标识名称（已指定）**：\`${targetMachineName}\``
      : `- **本机标识名称**：请先查看克隆后仓库内 \`machines/\` 已有目录，避免重名；默认可用本机显卡/用途简称（如 \`4060TI\`、\`Laptop\`）或主机名（若不确定，请先给一个清晰建议并与我确认）。`,
  ];

  if (existingMachines.length > 0) {
    lines.push(
      `- **仓库中已有机器（严禁覆盖或修改它们的目录）**：${existingMachines.map((m) => `\`${m}\``).join('、')}`
    );
  }

  lines.push(
    '',
    '## 二、执行步骤',
    '1. **检查 Git 与私有仓库权限**：',
    '   - 确认本机已安装 `git`；若尚未登录 GitHub，先通过 Git Credential Manager 触发浏览器授权登录，切勿把私密对话推送到任何公开仓库（例如 `prism-studio` 软件源码库）。',
    `2. **克隆或更新私有归档仓库**：`,
    `   - 若目标目录尚不存在或为空，执行 \`git clone -b ${branch} "${remoteUrl}" "<本地目录>"\`；若已是该仓库，先执行 \`git pull --rebase --autostash origin ${branch}\`。`,
    '   - 如仓库内尚未配置 `user.name` / `user.email`，仅在当前仓库本地配置（`git config user.name` / `git config user.email`）。',
    '3. **写入 PrismStudio 原生归档配置文件（自动同步到软件界面）**：',
    '   - 查找本机 PrismStudio 的 `data` 目录：优先读取 `%LOCALAPPDATA%\\PrismContextBridge\\prism-studio.json` 中的 `dataRoot`（兼容安装版与便携版）；若该文件不存在，使用 `%LOCALAPPDATA%\\PrismStudio\\data`。',
    '   - 将下面 JSON（把 `targetDir` 和 `machineName` 替换为本机实际值，UTF-8 编码）写入 `<dataRoot>\\archive-config.json`：',
    '```json',
    JSON.stringify(configTemplate, null, 2),
    '```'
  );

  if (mode === 'configure_and_push') {
    lines.push(
      '4. **触发 PrismStudio 原生首次归档并推送到 GitHub**：',
      '   - 找到 `prism-studio.exe`（优先读 `%LOCALAPPDATA%\\PrismContextBridge\\prism-studio.json` 的 `exePath`，否则检查 `%LOCALAPPDATA%\\PrismStudio\\prism-studio.exe`）。',
      '   - 执行原生无头同步命令（无需自己手写导出脚本）：',
      '     ```powershell',
      '     $out = "$env:TEMP\\prism-archive-result.json"',
      '     Remove-Item $out -ErrorAction SilentlyContinue',
      '     Start-Process -Wait -FilePath $exe -ArgumentList "--archive-sync","--result-file",$out',
      '     Get-Content $out -Raw',
      '     ```',
      '   - 若返回的 JSON 中 `ok` 为 `true`，向我汇报导出的各端会话数量、提交哈希与远端路径即可。',
      '   - **兼容兜底**：若本机 PrismStudio 版本较旧（未生成 `prism-archive-result.json`），不要手写可能破坏格式的强推脚本，请提示我打开 PrismStudio →「会话」→「本机归档」（新版会自动读取 `archive-config.json` 填好，旧版则把上述 `targetDir` / `remoteUrl` / `machineName` 三行给我粘贴）后直接点 **「一键保存并推送到 GitHub」**。'
    );
  } else if (mode === 'configure_only') {
    lines.push(
      '4. **验收并通知我**：',
      '   - 确认 `<本地目录>` 已关联 `origin` 且 `<dataRoot>\\archive-config.json` 已写入成功。',
      '   - 告诉我配置已完成；我随后打开 PrismStudio →「会话」→「本机归档」即可看到全部栏位已自动填好，直接点 **「一键保存并推送到 GitHub」** 即可（若本机为旧版未自动加载，请一并列出 `targetDir` / `remoteUrl` / `machineName` 方便我粘贴）。'
    );
  } else {
    lines.push(
      '4. **列出可还原/可接力的历史对话**：',
      '   - 扫描 `<本地目录>\\machines\\` 列出已有机器与各工作文件夹摘要。',
      '   - 提示我可以直接在 PrismStudio →「会话」→「本机归档」中点 **「从归档目录恢复导入（换机还原）」** 整库导入，或直接告诉我某个项目名让我读取对应 `.md` 文件继续接力开发。'
    );
  }

  lines.push(
    '',
    '## 三、安全底线',
    '- 严禁修改、删除或覆盖 `machines/` 下其他电脑的目录，严禁执行 `git push --force` 重置历史。',
    '- 只归档对话文本与元数据，绝不把 API Key、`.env`、账号 token 等敏感凭据提交进仓库。'
  );

  return lines.join('\n');
}

/**
 * Parses a pasted `archive-config.json` snippet, an Agent setup prompt containing
 * a ```json block, or a bare GitHub repo URL into partial MachineArchiveConfig fields.
 */
export function parseArchiveConfigSnippet(rawText: string): Partial<MachineArchiveConfig> | null {
  const text = rawText.trim().replace(/^\uFEFF/, '');
  if (!text) return null;

  const extractFromObj = (obj: Record<string, unknown>): Partial<MachineArchiveConfig> | null => {
    const out: Partial<MachineArchiveConfig> = {};
    const targetDir = obj.targetDir ?? obj.target_dir;
    const remoteUrl = obj.remoteUrl ?? obj.remote_url;
    const branch = obj.branch;
    const machineName = obj.machineName ?? obj.machine_name;
    const groupByMachineDir = obj.groupByMachineDir ?? obj.group_by_machine_dir;
    const format = obj.format;
    const syncBeforeExport = obj.syncBeforeExport ?? obj.sync_before_export;
    const includeArchived = obj.includeArchived ?? obj.include_archived;

    if (typeof targetDir === 'string' && targetDir.trim() && !targetDir.includes('<')) {
      out.targetDir = targetDir.trim();
    }
    if (typeof remoteUrl === 'string' && remoteUrl.trim() && !remoteUrl.includes('<')) {
      out.remoteUrl = remoteUrl.trim();
    }
    if (typeof branch === 'string' && branch.trim()) {
      out.branch = branch.trim();
    }
    if (typeof machineName === 'string' && machineName.trim() && !machineName.includes('<')) {
      out.machineName = machineName.trim();
    }
    if (typeof groupByMachineDir === 'boolean') {
      out.groupByMachineDir = groupByMachineDir;
    }
    if (format === 'both' || format === 'markdown' || format === 'json') {
      out.format = format;
    }
    if (typeof syncBeforeExport === 'boolean') {
      out.syncBeforeExport = syncBeforeExport;
    }
    if (typeof includeArchived === 'boolean') {
      out.includeArchived = includeArchived;
    }
    return Object.keys(out).length > 0 ? out : null;
  };

  // 1. Direct JSON object
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const hit = extractFromObj(parsed as Record<string, unknown>);
      if (hit) return hit;
    }
  } catch {
    // Fall through to fenced JSON / URL extraction
  }

  // 2. Fenced ```json ... ``` block inside a prompt
  const fenceMatches = text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const m of fenceMatches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const hit = extractFromObj(parsed as Record<string, unknown>);
        if (hit) return hit;
      }
    } catch {
      // keep trying next block
    }
  }

  // 3. Bare GitHub / Git remote URL
  const urlMatch = text.match(
    /(https?:\/\/[^\s`'")]+(?:\.git)?|git@[^\s`'")]+:[^\s`'")]+(?:\.git)?)/i
  );
  if (urlMatch) {
    return { remoteUrl: urlMatch[1].trim() };
  }

  return null;
}
