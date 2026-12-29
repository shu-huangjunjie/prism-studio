import { useCallback, useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { inspectPath, isTauriRuntime } from '@/api/client';
import {
  getParentDirPath,
  isPathInsideRoot,
  normalizePathKey,
  pathsEqual,
} from '@/utils/workspaceUtils';

export interface ExternalFileChangeInfo {
  modifiedMs: number;
  sizeBytes: number;
  reason: 'watcher' | 'sibling' | 'fs' | 'tick' | 'focus';
}

export interface UseExternalFileWatchOptions {
  filePath: string | null | undefined;
  /** Set false for unsaved scratchpads or synthetic paths. Defaults to true. */
  enabled?: boolean;
  /** Whether this tab/pane is currently active; becoming active triggers a silent metadata diff. */
  isActive?: boolean;
  /** Monotonic tick bumped by PrismWorkbench on window focus / Agent Dock file mutations. */
  externalCheckTick?: number;
  /** Debounce delay (ms) after OS watcher notifications before reloading. Defaults to 160ms. */
  debounceMs?: number;
  /** When true, also reloads when sibling files in the same directory change (e.g. HTML + CSS/JS/images). */
  watchSiblingDir?: boolean;
  /** When false (default for binary/PDF/media files), defers reload if file is mid-truncate (0 bytes). */
  allowEmpty?: boolean;
  /** Invoked when the file on disk has genuinely changed. */
  onExternalChange: (info: ExternalFileChangeInfo) => void;
}

export interface ExternalFileWatchHandle {
  /** Call right after a local in-app save so our own write echo is ignored. */
  markLocalSave: (meta?: { modifiedMs?: number; sizeBytes?: number }) => void;
}

const LOCAL_SAVE_IGNORE_MS = 1400;

/**
 * Unified real-time external disk change watcher for ALL PrismStudio document panes.
 * Combines:
 *  1. Native Windows kernel `ReadDirectoryChangesW` (`workspace-file-modified` & `workspace-fs-changed`)
 *  2. Window focus / Agent Dock `externalCheckTick` metadata diff (`inspectPath`)
 *  3. Tab reactivation (`isActive` false -> true) metadata diff
 *  4. 0-byte mid-write retry protection & local-save echo suppression
 */
export function useExternalFileWatch({
  filePath,
  enabled = true,
  isActive = true,
  externalCheckTick = 0,
  debounceMs = 160,
  watchSiblingDir = false,
  allowEmpty = false,
  onExternalChange,
}: UseExternalFileWatchOptions): ExternalFileWatchHandle {
  const onChangeRef = useRef(onExternalChange);
  onChangeRef.current = onExternalChange;

  const lastMetaRef = useRef<{
    pathKey: string;
    modifiedMs: number;
    sizeBytes: number;
  } | null>(null);
  const lastLocalSaveAtRef = useRef<number>(0);
  const checkInFlightRef = useRef<boolean>(false);
  const retryTimerRef = useRef<number | null>(null);
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;

  const markLocalSave = useCallback(
    (meta?: { modifiedMs?: number; sizeBytes?: number }) => {
      lastLocalSaveAtRef.current = Date.now();
      const target = filePathRef.current;
      if (
        target &&
        meta &&
        typeof meta.modifiedMs === 'number' &&
        typeof meta.sizeBytes === 'number'
      ) {
        lastMetaRef.current = {
          pathKey: normalizePathKey(target),
          modifiedMs: meta.modifiedMs,
          sizeBytes: meta.sizeBytes,
        };
      }
    },
    []
  );

  useEffect(() => {
    lastMetaRef.current = null;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, [filePath]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  const checkDisk = useCallback(
    async (opts: {
      force: boolean;
      reason: ExternalFileChangeInfo['reason'];
      allowRetry?: boolean;
    }) => {
      const target = filePathRef.current;
      if (!enabled || !target || !isTauriRuntime()) return;
      if (Date.now() - lastLocalSaveAtRef.current < LOCAL_SAVE_IGNORE_MS) return;
      if (checkInFlightRef.current) return;

      checkInFlightRef.current = true;
      const targetKey = normalizePathKey(target);
      try {
        const desc = await inspectPath(target);
        if (!desc) return;

        const prev = lastMetaRef.current;
        const isBaseline = !prev || prev.pathKey !== targetKey;
        const metaChanged =
          !isBaseline &&
          (desc.modifiedMs !== prev.modifiedMs ||
            desc.sizeBytes !== prev.sizeBytes);

        lastMetaRef.current = {
          pathKey: targetKey,
          modifiedMs: desc.modifiedMs,
          sizeBytes: desc.sizeBytes,
        };

        // Guard against reading half-written binary files while an external writer truncates & flushes
        if (
          !allowEmpty &&
          desc.sizeBytes === 0 &&
          (opts.force || metaChanged)
        ) {
          if (opts.allowRetry !== false) {
            if (retryTimerRef.current !== null) {
              window.clearTimeout(retryTimerRef.current);
            }
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              void checkDisk({
                force: true,
                reason: opts.reason,
                allowRetry: false,
              });
            }, 280);
          }
          return;
        }

        if (opts.force || metaChanged) {
          onChangeRef.current({
            modifiedMs: desc.modifiedMs || Date.now(),
            sizeBytes: desc.sizeBytes,
            reason: opts.reason,
          });
        }
      } catch {
        // Ignore transient sharing violation while an external process still holds write lock
        if (opts.force && opts.allowRetry !== false) {
          if (retryTimerRef.current !== null) {
            window.clearTimeout(retryTimerRef.current);
          }
          retryTimerRef.current = window.setTimeout(() => {
            retryTimerRef.current = null;
            void checkDisk({
              force: true,
              reason: opts.reason,
              allowRetry: false,
            });
          }, 300);
        }
      } finally {
        checkInFlightRef.current = false;
      }
    },
    [allowEmpty, enabled]
  );

  // Seed initial mtime/size baseline whenever target path mounts or changes
  useEffect(() => {
    if (!enabled || !filePath || !isTauriRuntime()) return;
    let cancelled = false;
    const targetKey = normalizePathKey(filePath);
    void inspectPath(filePath)
      .then((desc) => {
        if (cancelled || !desc) return;
        if (!lastMetaRef.current || lastMetaRef.current.pathKey !== targetKey) {
          lastMetaRef.current = {
            pathKey: targetKey,
            modifiedMs: desc.modifiedMs,
            sizeBytes: desc.sizeBytes,
          };
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled, filePath]);

  // Real-time kernel ReadDirectoryChangesW subscriptions
  useEffect(() => {
    if (!enabled || !filePath || !isTauriRuntime()) return;
    let disposed = false;
    let unlistenModified: (() => void) | undefined;
    let unlistenTree: (() => void) | undefined;
    let timer: number | null = null;
    const parentDir = watchSiblingDir ? getParentDirPath(filePath) : null;

    const schedule = (
      delayMs: number,
      force: boolean,
      reason: ExternalFileChangeInfo['reason']
    ) => {
      if (Date.now() - lastLocalSaveAtRef.current < LOCAL_SAVE_IGNORE_MS) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void checkDisk({ force, reason, allowRetry: true });
      }, delayMs);
    };

    listen<{ rootPath: string; paths?: string[] }>(
      'workspace-file-modified',
      (ev) => {
        const changedPaths = ev.payload?.paths ?? [];
        const rootPath = ev.payload?.rootPath ?? '';
        const matchedExact = changedPaths.some((p) => pathsEqual(p, filePath));
        if (matchedExact) {
          schedule(debounceMs, true, 'watcher');
          return;
        }
        if (
          watchSiblingDir &&
          parentDir &&
          changedPaths.some((p) => isPathInsideRoot(p, parentDir))
        ) {
          schedule(debounceMs + 40, true, 'sibling');
          return;
        }
        if (
          changedPaths.length === 0 &&
          Boolean(rootPath) &&
          isPathInsideRoot(filePath, rootPath)
        ) {
          schedule(debounceMs + 60, false, 'watcher');
        }
      }
    )
      .then((fn) => {
        if (disposed) fn();
        else unlistenModified = fn;
      })
      .catch(() => {});

    listen<{ rootPath: string }>('workspace-fs-changed', (ev) => {
      const changedRoot = ev.payload?.rootPath;
      if (changedRoot && isPathInsideRoot(filePath, changedRoot)) {
        schedule(240, false, 'fs');
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenTree = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenModified?.();
      unlistenTree?.();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [checkDisk, debounceMs, enabled, filePath, watchSiblingDir]);

  // Check on window focus / Agent Dock edits
  useEffect(() => {
    if (!enabled || !filePath || externalCheckTick <= 0) return;
    void checkDisk({ force: false, reason: 'tick' });
  }, [checkDisk, enabled, externalCheckTick, filePath]);

  // Check when switching back to this tab
  const prevActiveRef = useRef<boolean>(isActive);
  useEffect(() => {
    const becameActive = isActive && !prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (becameActive && enabled && filePath) {
      void checkDisk({ force: false, reason: 'focus' });
    }
  }, [checkDisk, enabled, filePath, isActive]);

  return { markLocalSave };
}
