import { describe, expect, it } from 'vitest';
import {
  buildNewMachineAgentPrompt,
  inferArchiveFolderName,
  isLikelyPublicPrismStudioRepo,
  parseArchiveConfigSnippet,
} from './archiveAgentPrompt';

describe('archiveAgentPrompt utilities', () => {
  it('flags the public PrismStudio software repo to prevent private conversation leaks', () => {
    expect(isLikelyPublicPrismStudioRepo('https://github.com/shu-huangjunjie/prism-studio')).toBe(true);
    expect(isLikelyPublicPrismStudioRepo('https://github.com/shu-huangjunjie/prism-studio.git')).toBe(true);
    expect(isLikelyPublicPrismStudioRepo('git@github.com:shu-huangjunjie/prism-studio.git')).toBe(true);
    expect(isLikelyPublicPrismStudioRepo('https://github.com/shu-huangjunjie/ai-conversations-backup.git')).toBe(false);
  });

  it('generates a complete Agent setup prompt with private repo, collision guard, archive-config.json schema, and CLI sync command', () => {
    const prompt = buildNewMachineAgentPrompt({
      remoteUrl: 'https://github.com/shu-huangjunjie/ai-conversations-backup.git',
      branch: 'main',
      suggestedLocalDir: 'D:\\huangjunjie\\ai-conversations-backup',
      targetMachineName: '4060TI',
      sourceMachineName: 'LEIZUOSHENG-RTX',
      knownMachines: ['LEIZUOSHENG-RTX', 'OFFICE-PC'],
      groupByMachineDir: true,
      format: 'both',
      syncBeforeExport: true,
      includeArchived: true,
      mode: 'configure_and_push',
    });

    expect(prompt).toContain('https://github.com/shu-huangjunjie/ai-conversations-backup.git');
    expect(prompt).toContain('`4060TI`');
    expect(prompt).toContain('`LEIZUOSHENG-RTX`');
    expect(prompt).toContain('`OFFICE-PC`');
    expect(prompt).toContain('archive-config.json');
    expect(prompt).toContain('--archive-sync');
    expect(prompt).toContain('PrismContextBridge\\prism-studio.json');
  });

  it('parses raw JSON, snake_case JSON, fenced prompt JSON, and bare repo URLs cleanly', () => {
    expect(
      parseArchiveConfigSnippet(
        JSON.stringify({
          target_dir: 'D:\\ai-conversations-backup',
          remote_url: 'https://github.com/shu-huangjunjie/ai-conversations-backup.git',
          machine_name: '4060TI',
          group_by_machine_dir: true,
          format: 'both',
        })
      )
    ).toEqual({
      targetDir: 'D:\\ai-conversations-backup',
      remoteUrl: 'https://github.com/shu-huangjunjie/ai-conversations-backup.git',
      machineName: '4060TI',
      groupByMachineDir: true,
      format: 'both',
    });

    // Fenced prompt containing placeholder machineName ignores placeholder '<...>'
    const prompt = buildNewMachineAgentPrompt({
      remoteUrl: 'https://github.com/shu-huangjunjie/ai-conversations-backup.git',
      suggestedLocalDir: 'D:\\ai-conversations-backup',
    });
    const parsedFromPrompt = parseArchiveConfigSnippet(prompt);
    expect(parsedFromPrompt?.remoteUrl).toBe(
      'https://github.com/shu-huangjunjie/ai-conversations-backup.git'
    );
    expect(parsedFromPrompt?.targetDir).toBe('D:\\ai-conversations-backup');
    expect(parsedFromPrompt?.machineName).toBeUndefined();

    // Bare GitHub URL
    expect(
      parseArchiveConfigSnippet('https://github.com/demo/my-private-vault.git')
    ).toEqual({
      remoteUrl: 'https://github.com/demo/my-private-vault.git',
    });

    expect(
      inferArchiveFolderName('', 'https://github.com/shu-huangjunjie/ai-conversations-backup.git')
    ).toBe('ai-conversations-backup');
  });
});
