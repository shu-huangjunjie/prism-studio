import { beforeEach, describe, expect, it } from 'vitest';
import {
  captureShortcutFromEvent,
  computeKeybindingOverrides,
  findShortcutConflicts,
  formatShortcutLabel,
  getDefaultKeybindings,
  loadResolvedKeybindings,
  matchesShortcut,
  normalizeShortcutString,
  resolveKeybindings,
  saveKeybindingOverrides,
  setShortcutCaptureActive,
} from './keybindings';

describe('keybindings utility', () => {
  beforeEach(() => {
    localStorage.clear();
    setShortcutCaptureActive(false);
  });

  it('normalizes and formats shortcuts consistently', () => {
    expect(normalizeShortcutString('ctrl + shift + p')).toBe('Ctrl+Shift+P');
    expect(normalizeShortcutString('Mod+Alt+ArrowLeft')).toBe('Ctrl+Alt+ArrowLeft');
    expect(formatShortcutLabel('Ctrl+Alt+ArrowLeft')).toBe('Ctrl+Alt+←');
    expect(formatShortcutLabel('')).toBe('未绑定');
  });

  it('matches keyboard events and pauses matching while recording', () => {
    const evt = new KeyboardEvent('keydown', {
      key: ',',
      code: 'Comma',
      ctrlKey: true,
    });
    expect(matchesShortcut(evt, 'Ctrl+,')).toBe(true);
    expect(matchesShortcut(evt, 'Ctrl+Shift+,')).toBe(false);

    setShortcutCaptureActive(true);
    expect(matchesShortcut(evt, 'Ctrl+,')).toBe(false);
    setShortcutCaptureActive(false);

    const plusEvt = new KeyboardEvent('keydown', {
      key: '+',
      code: 'Equal',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(matchesShortcut(plusEvt, 'Ctrl+=')).toBe(true);
  });

  it('rejects bare character keys during recording and accepts modifier combos or F-keys', () => {
    const bare = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA' });
    expect(captureShortcutFromEvent(bare).shortcut).toBeNull();
    expect(captureShortcutFromEvent(bare).error).toBeTruthy();

    const combo = new KeyboardEvent('keydown', {
      key: 'j',
      code: 'KeyJ',
      altKey: true,
    });
    expect(captureShortcutFromEvent(combo).shortcut).toBe('Alt+J');

    const fnKey = new KeyboardEvent('keydown', { key: 'F9', code: 'F9' });
    expect(captureShortcutFromEvent(fnKey).shortcut).toBe('F9');
  });

  it('detects conflicts, computes minimal overrides, and persists cleanly', () => {
    const defaults = getDefaultKeybindings();
    const conflicts = findShortcutConflicts(defaults, 'quick-open-files', 'Ctrl+K');
    expect(conflicts.map((c) => c.id)).toEqual(['open-sessions-search']);

    const modified = resolveKeybindings({
      'quick-open-files': 'Alt+F',
      'toggle-console': '',
    });
    const overrides = computeKeybindingOverrides(modified);
    expect(overrides).toEqual({
      'quick-open-files': 'Alt+F',
      'toggle-console': '',
    });

    saveKeybindingOverrides(overrides, false);
    const reloaded = loadResolvedKeybindings();
    expect(reloaded['quick-open-files']).toBe('Alt+F');
    expect(reloaded['toggle-console']).toBe('');
    expect(reloaded['open-settings']).toBe('Ctrl+,');
  });
});
