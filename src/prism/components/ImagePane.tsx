import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FolderSearch,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import {
  inspectPath,
  isTauriRuntime,
  openFileInSystem,
  revealInExplorer,
  scanWorkspace,
} from '@/api/client';
import { buildAssetStreamUrl, formatFileSize } from '@/utils/pathUtils';
import {
  computeImageDisplayLayout,
  isStaticRasterImagePath,
  renderSharpDownscaledCanvas,
} from '@/utils/sharpImageRenderer';
import {
  getParentDirPath,
  isPathInsideRoot,
  normalizePathKey,
  pathsEqual,
} from '@/utils/workspaceUtils';

export interface ImageGalleryItem {
  path: string;
  slashPath: string;
  name: string;
  sizeBytes?: number;
}

interface ImagePaneProps {
  filePath: string;
  slashPath: string;
  name: string;
  sizeBytes?: number;
  assetBaseUrl: string;
  isActive?: boolean;
  externalCheckTick?: number;
  siblingImages?: ImageGalleryItem[];
  onNavigateImage?: (item: ImageGalleryItem) => void;
}

type BgMode = 'checker' | 'light' | 'dark';

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const VIEWPORT_PADDING_PX = 10;
const SHARP_MODE_STORAGE_KEY = 'prism_img_sharp_render_v1';

// Cache sibling image lists for standalone files opened outside mounted workspace roots
const standaloneSiblingCache = new Map<string, ImageGalleryItem[]>();
// Persist latest per-path cache-busting revision across ↑/↓ flips and tab switches
const liveImageRevisionMap = new Map<string, number>();

function getStoredImageRevision(path: string): number {
  return liveImageRevisionMap.get(normalizePathKey(path)) ?? 0;
}

function bumpStoredImageRevision(path: string, hint?: number): number {
  const key = normalizePathKey(path);
  const prev = liveImageRevisionMap.get(key) ?? 0;
  const candidate =
    typeof hint === 'number' && Number.isFinite(hint) && hint > prev
      ? hint
      : prev + 1;
  const next = Math.max(prev + 1, candidate);
  liveImageRevisionMap.set(key, next);
  return next;
}

function loadSavedSharpMode(): boolean {
  try {
    const raw = localStorage.getItem(SHARP_MODE_STORAGE_KEY);
    if (raw === '0') return false;
  } catch {
    // ignore storage errors
  }
  return true;
}

function getSafeDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  const dpr = window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(value.toFixed(3))));
}

function isArrowNavBlockedByElement(el: HTMLElement | null, key: string): boolean {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (el.isContentEditable) return true;
  if (
    el.closest?.(
      '.cm-editor, .monaco-editor, .xterm, [contenteditable="true"], [role="dialog"], [data-lightbox-modal="true"]'
    )
  ) {
    return true;
  }
  // Sidebar tree handles ArrowDown/ArrowUp directly and previews images in-place;
  // skip vertical arrows here to avoid double-stepping while still letting ←/→ work.
  if (
    (key === 'ArrowDown' || key === 'ArrowUp') &&
    el.closest?.('[data-sidebar-tree="true"]')
  ) {
    return true;
  }
  return false;
}

export const ImagePane: React.FC<ImagePaneProps> = ({
  filePath,
  slashPath,
  name,
  sizeBytes,
  assetBaseUrl,
  isActive = true,
  externalCheckTick = 0,
  siblingImages,
  onNavigateImage,
}) => {
  const [reloadKey, setReloadKey] = useState<number>(() =>
    getStoredImageRevision(filePath)
  );
  const [liveSizeBytes, setLiveSizeBytes] = useState<number | undefined>(
    sizeBytes
  );
  const [syncBadge, setSyncBadge] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [bgMode, setBgMode] = useState<BgMode>('checker');
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(
    null
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const [sharpEnabled, setSharpEnabled] = useState<boolean>(loadSavedSharpMode);
  const [dpr, setDpr] = useState<number>(getSafeDevicePixelRatio);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({
    w: 0,
    h: 0,
  });
  const [imageLoadSeq, setImageLoadSeq] = useState(0);
  const [sharpCanvasReadyKey, setSharpCanvasReadyKey] = useState<string | null>(
    null
  );
  const [standaloneSiblings, setStandaloneSiblings] = useState<ImageGalleryItem[]>(
    () => {
      const parentDir = getParentDirPath(filePath);
      if (!parentDir) return [];
      return standaloneSiblingCache.get(normalizePathKey(parentDir)) ?? [];
    }
  );

  const hostRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const zoomRef = useRef<number | 'fit'>(zoom);
  const dimensionsRef = useRef<{ w: number; h: number } | null>(dimensions);
  const dprRef = useRef<number>(dpr);
  const effectiveFitScaleRef = useRef<number | null>(null);
  const lastDiskMetaRef = useRef<{
    pathKey: string;
    modifiedMs: number;
    sizeBytes: number;
  } | null>(null);
  const diskCheckInFlightRef = useRef<boolean>(false);
  const syncBadgeTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const errorRetryCountRef = useRef<number>(0);
  const panStateRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  zoomRef.current = zoom;
  dimensionsRef.current = dimensions;
  dprRef.current = dpr;

  const streamUrl = `${buildAssetStreamUrl(assetBaseUrl, slashPath)}?v=${reloadKey}`;
  const isCorsStream = /^https?:\/\//i.test(streamUrl);
  const supportsSharpCanvas = isStaticRasterImagePath(slashPath);

  useEffect(() => {
    setDimensions(null);
    setLoadError(null);
    setActionError(null);
    setZoom('fit');
    setSharpCanvasReadyKey(null);
    setLiveSizeBytes(sizeBytes);
    setReloadKey(getStoredImageRevision(filePath));
    errorRetryCountRef.current = 0;
    lastDiskMetaRef.current = null;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, [filePath, sizeBytes]);

  useEffect(() => {
    return () => {
      if (syncBadgeTimerRef.current !== null) {
        window.clearTimeout(syncBadgeTimerRef.current);
      }
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
      }
    };
  }, []);

  const flashSyncBadge = useCallback((msg: string) => {
    setSyncBadge(msg);
    if (syncBadgeTimerRef.current !== null) {
      window.clearTimeout(syncBadgeTimerRef.current);
    }
    syncBadgeTimerRef.current = window.setTimeout(() => {
      setSyncBadge(null);
    }, 2200);
  }, []);

  // Check disk metadata (mtime + size) and reload image seamlessly when modified externally
  const checkImageDiskUpdate = useCallback(
    async (forceReload = false) => {
      if (!isTauriRuntime() || diskCheckInFlightRef.current) return;
      diskCheckInFlightRef.current = true;
      const targetPath = filePath;
      const targetKey = normalizePathKey(targetPath);
      try {
        const desc = await inspectPath(targetPath);
        if (!desc) return;

        const prev = lastDiskMetaRef.current;
        const isBaseline = !prev || prev.pathKey !== targetKey;
        const metaChanged =
          !isBaseline &&
          (desc.modifiedMs !== prev.modifiedMs ||
            desc.sizeBytes !== prev.sizeBytes);

        lastDiskMetaRef.current = {
          pathKey: targetKey,
          modifiedMs: desc.modifiedMs,
          sizeBytes: desc.sizeBytes,
        };
        setLiveSizeBytes(desc.sizeBytes);

        // If external writer is mid-truncate (0 bytes), wait briefly and retry once
        if (desc.sizeBytes === 0 && (forceReload || metaChanged)) {
          if (retryTimerRef.current !== null) {
            window.clearTimeout(retryTimerRef.current);
          }
          retryTimerRef.current = window.setTimeout(() => {
            retryTimerRef.current = null;
            void checkImageDiskUpdate(true);
          }, 260);
          return;
        }

        if (forceReload || metaChanged) {
          errorRetryCountRef.current = 0;
          const nextRev = bumpStoredImageRevision(
            targetPath,
            desc.modifiedMs || Date.now()
          );
          setLoadError(null);
          setSharpCanvasReadyKey(null);
          setReloadKey(nextRev);
          flashSyncBadge('图片已同步更新');
        }
      } catch {
        // Ignore transient sharing violation while an external process is writing the file
        if (forceReload) {
          const nextRev = bumpStoredImageRevision(targetPath, Date.now());
          setLoadError(null);
          setSharpCanvasReadyKey(null);
          setReloadKey(nextRev);
          flashSyncBadge('图片已同步更新');
        }
      } finally {
        diskCheckInFlightRef.current = false;
      }
    },
    [filePath, flashSyncBadge]
  );

  // Record initial mtime/size baseline when image mounts or switches
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    const targetPath = filePath;
    const targetKey = normalizePathKey(targetPath);
    void inspectPath(targetPath)
      .then((desc) => {
        if (cancelled || !desc) return;
        const prev = lastDiskMetaRef.current;
        lastDiskMetaRef.current = {
          pathKey: targetKey,
          modifiedMs: desc.modifiedMs,
          sizeBytes: desc.sizeBytes,
        };
        setLiveSizeBytes(desc.sizeBytes);
        // If file was modified while we weren't viewing it (e.g. flipped away & back),
        // compare against stored revision and refresh automatically
        const storedRev = getStoredImageRevision(targetPath);
        if (
          !prev &&
          desc.modifiedMs > 0 &&
          storedRev > 0 &&
          desc.modifiedMs > storedRev
        ) {
          const nextRev = bumpStoredImageRevision(targetPath, desc.modifiedMs);
          setSharpCanvasReadyKey(null);
          setReloadKey(nextRev);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [filePath]);

  // Real-time OS file watcher (kernel ReadDirectoryChangesW) for instant image auto-reload
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlistenModified: (() => void) | undefined;
    let unlistenTree: (() => void) | undefined;
    let checkTimer: number | null = null;

    const scheduleCheck = (delayMs: number, force: boolean) => {
      if (checkTimer !== null) window.clearTimeout(checkTimer);
      checkTimer = window.setTimeout(() => {
        checkTimer = null;
        void checkImageDiskUpdate(force);
      }, delayMs);
    };

    listen<{ rootPath: string; paths?: string[] }>(
      'workspace-file-modified',
      (ev) => {
        const changedPaths = ev.payload?.paths ?? [];
        const rootPath = ev.payload?.rootPath ?? '';
        // Bump stored revision for ANY sibling image modified in background so ↑/↓ always stays fresh
        for (const p of changedPaths) {
          if (!pathsEqual(p, filePath)) {
            bumpStoredImageRevision(p, Date.now());
          }
        }
        const matchedExact = changedPaths.some((p) => pathsEqual(p, filePath));
        const matchedBroadcast =
          changedPaths.length === 0 &&
          Boolean(rootPath) &&
          isPathInsideRoot(filePath, rootPath);
        if (matchedExact) {
          scheduleCheck(140, true);
        } else if (matchedBroadcast) {
          scheduleCheck(200, false);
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
        scheduleCheck(240, false);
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
      if (checkTimer !== null) window.clearTimeout(checkTimer);
    };
  }, [checkImageDiskUpdate, filePath]);

  // Refresh check when Agent mutates files, window regains focus, or user returns to this tab
  useEffect(() => {
    if (externalCheckTick <= 0) return;
    void checkImageDiskUpdate(false);
  }, [checkImageDiskUpdate, externalCheckTick]);

  const prevActiveRef = useRef<boolean>(isActive);
  useEffect(() => {
    const becameActive = isActive && !prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (becameActive) {
      void checkImageDiskUpdate(false);
    }
  }, [checkImageDiskUpdate, isActive]);

  // Measure viewport size and track live DPR changes (including moving between 175% laptop & 100% monitor)
  useEffect(() => {
    const host = hostRef.current;
    const syncViewport = () => {
      const el = hostRef.current;
      if (!el) return;
      const w = Math.max(0, el.clientWidth - VIEWPORT_PADDING_PX * 2);
      const h = Math.max(0, el.clientHeight - VIEWPORT_PADDING_PX * 2);
      setViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };

    syncViewport();

    let ro: ResizeObserver | null = null;
    if (host && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncViewport);
      ro.observe(host);
    }

    const onResize = () => {
      setDpr(getSafeDevicePixelRatio());
      syncViewport();
    };
    window.addEventListener('resize', onResize);

    let mql: MediaQueryList | null = null;
    const onDprChange = () => {
      setDpr(getSafeDevicePixelRatio());
      syncViewport();
    };
    if (typeof window.matchMedia === 'function') {
      mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
      mql.addEventListener?.('change', onDprChange);
    }

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      mql?.removeEventListener?.('change', onDprChange);
    };
  }, [dpr]);

  // Fallback discovery for standalone images opened outside mounted workspace roots
  useEffect(() => {
    if (!onNavigateImage || (siblingImages && siblingImages.length > 1)) {
      return;
    }
    const parentDir = getParentDirPath(filePath);
    if (!parentDir) return;
    const cacheKey = normalizePathKey(parentDir);
    const cached = standaloneSiblingCache.get(cacheKey);
    if (cached) {
      setStandaloneSiblings(cached);
      return;
    }
    if (!isTauriRuntime()) return;

    let cancelled = false;
    void scanWorkspace(parentDir)
      .then((tree) => {
        if (cancelled) return;
        const images: ImageGalleryItem[] = tree.children
          .filter((c) => c.kind === 'image')
          .map((c) => ({
            path: c.path,
            slashPath: c.slashPath,
            name: c.name,
            sizeBytes: c.sizeBytes,
          }));
        standaloneSiblingCache.set(cacheKey, images);
        setStandaloneSiblings(images);
      })
      .catch(() => {
        // Ignore scan failures for restricted directories
      });

    return () => {
      cancelled = true;
    };
  }, [filePath, onNavigateImage, siblingImages]);

  const gallery = useMemo<ImageGalleryItem[]>(() => {
    if (siblingImages && siblingImages.length > 1) return siblingImages;
    if (standaloneSiblings.length > 1) return standaloneSiblings;
    if (siblingImages && siblingImages.length > 0) return siblingImages;
    return [{ path: filePath, slashPath, name, sizeBytes }];
  }, [filePath, name, siblingImages, sizeBytes, slashPath, standaloneSiblings]);

  const currentIndex = useMemo(
    () => gallery.findIndex((item) => pathsEqual(item.path, filePath)),
    [filePath, gallery]
  );

  const canNavigate =
    Boolean(onNavigateImage) && gallery.length > 1 && currentIndex >= 0;

  const stepImage = useCallback(
    (delta: 1 | -1) => {
      if (!onNavigateImage || gallery.length <= 1 || currentIndex < 0) return;
      const nextIdx = (currentIndex + delta + gallery.length) % gallery.length;
      const nextItem = gallery[nextIdx];
      if (nextItem && !pathsEqual(nextItem.path, filePath)) {
        onNavigateImage(nextItem);
      }
    },
    [currentIndex, filePath, gallery, onNavigateImage]
  );

  // Keyboard navigation: ArrowDown / ArrowRight -> next image, ArrowUp / ArrowLeft -> previous image
  useEffect(() => {
    if (!isActive || !canNavigate) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) {
        return;
      }
      const isNext = e.key === 'ArrowDown' || e.key === 'ArrowRight';
      const isPrev = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
      if (!isNext && !isPrev) return;

      const eventTarget = e.target as HTMLElement | null;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        isArrowNavBlockedByElement(eventTarget, e.key) ||
        isArrowNavBlockedByElement(activeEl, e.key)
      ) {
        return;
      }

      e.preventDefault();
      stepImage(isNext ? 1 : -1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canNavigate, isActive, stepImage]);

  // Preload previous and next sibling images for instant 0ms flipping
  useEffect(() => {
    if (!canNavigate || !assetBaseUrl) return;
    const nextItem = gallery[(currentIndex + 1) % gallery.length];
    const prevItem = gallery[(currentIndex - 1 + gallery.length) % gallery.length];
    const toPreload = [nextItem, prevItem].filter(
      (item, idx, arr): item is ImageGalleryItem =>
        Boolean(item) &&
        !pathsEqual(item.path, filePath) &&
        arr.findIndex((other) => other && pathsEqual(other.path, item.path)) === idx
    );
    toPreload.forEach((item) => {
      const rev = getStoredImageRevision(item.path);
      const url = `${buildAssetStreamUrl(assetBaseUrl, item.slashPath)}?v=${rev}`;
      const img = new window.Image();
      if (/^https?:\/\//i.test(url)) {
        img.crossOrigin = 'anonymous';
      }
      img.src = url;
    });
  }, [assetBaseUrl, canNavigate, currentIndex, filePath, gallery]);

  const getEffectiveZoom = useCallback((): number => {
    if (zoomRef.current !== 'fit') return zoomRef.current;
    if (effectiveFitScaleRef.current && effectiveFitScaleRef.current > 0) {
      return effectiveFitScaleRef.current;
    }
    const img = imgRef.current;
    const dims = dimensionsRef.current;
    if (img && dims && dims.w > 0 && img.clientWidth > 0) {
      return (img.clientWidth * dprRef.current) / dims.w;
    }
    return 1;
  }, []);

  const stepZoom = useCallback(
    (direction: 1 | -1, factor = 1.15, anchorClient?: { x: number; y: number }) => {
      const host = hostRef.current;
      const currentScale = getEffectiveZoom();
      const nextScale = clampZoom(
        direction > 0 ? currentScale * factor : currentScale / factor
      );
      if (Math.abs(nextScale - currentScale) < 0.001) return;

      // Preserve cursor anchor relative to the actual image rect when zooming with wheel
      let nextScroll: { left: number; top: number } | null = null;
      if (host && anchorClient) {
        const hostRect = host.getBoundingClientRect();
        const visualEl =
          canvasRef.current && canvasRef.current.clientWidth > 0
            ? canvasRef.current
            : imgRef.current;
        const visRect = visualEl?.getBoundingClientRect();
        const cursorX = anchorClient.x - hostRect.left;
        const cursorY = anchorClient.y - hostRect.top;
        const ratio = nextScale / currentScale;

        if (visRect && visRect.width > 0 && visRect.height > 0) {
          const imgRelX = anchorClient.x - visRect.left;
          const imgRelY = anchorClient.y - visRect.top;
          nextScroll = {
            left: Math.max(0, VIEWPORT_PADDING_PX + imgRelX * ratio - cursorX),
            top: Math.max(0, VIEWPORT_PADDING_PX + imgRelY * ratio - cursorY),
          };
        } else {
          nextScroll = {
            left: Math.max(0, (host.scrollLeft + cursorX) * ratio - cursorX),
            top: Math.max(0, (host.scrollTop + cursorY) * ratio - cursorY),
          };
        }
      }

      setZoom(nextScale);

      if (host && nextScroll) {
        const targetScroll = nextScroll;
        requestAnimationFrame(() => {
          host.scrollLeft = targetScroll.left;
          host.scrollTop = targetScroll.top;
        });
      }
    },
    [getEffectiveZoom]
  );

  // Attach native non-passive wheel listener so e.preventDefault() reliably blocks WebView2 page zoom
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY === 0) return;
      const factor = Math.abs(e.deltaY) >= 40 ? 1.15 : 1.08;
      stepZoom(e.deltaY < 0 ? 1 : -1, factor, { x: e.clientX, y: e.clientY });
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      host.removeEventListener('wheel', onWheel);
    };
  }, [stepZoom]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || zoom === 'fit') return;
    const host = hostRef.current;
    if (!host) return;
    if (
      host.scrollWidth <= host.clientWidth &&
      host.scrollHeight <= host.clientHeight
    ) {
      return;
    }
    e.preventDefault();
    panStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: host.scrollLeft,
      scrollTop: host.scrollTop,
    };
    setIsPanning(true);

    const onMove = (ev: MouseEvent) => {
      const st = panStateRef.current;
      if (!st || !hostRef.current) return;
      hostRef.current.scrollLeft = st.scrollLeft - (ev.clientX - st.startX);
      hostRef.current.scrollTop = st.scrollTop - (ev.clientY - st.startY);
    };
    const onUp = () => {
      panStateRef.current = null;
      setIsPanning(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleOpenExternal = async () => {
    setActionError(null);
    try {
      await openFileInSystem(filePath);
    } catch (err) {
      setActionError(String(err));
    }
  };

  const bgStyle: React.CSSProperties =
    bgMode === 'dark'
      ? { backgroundColor: '#111827' }
      : bgMode === 'light'
        ? { backgroundColor: '#ffffff' }
        : {
            backgroundColor: '#e5e7eb',
            backgroundImage:
              'linear-gradient(45deg, #cbd5e1 25%, transparent 25%), linear-gradient(-45deg, #cbd5e1 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #cbd5e1 75%), linear-gradient(-45deg, transparent 75%, #cbd5e1 75%)',
            backgroundSize: '20px 20px',
            backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
          };

  const cycleBg = () => {
    setBgMode((m) =>
      m === 'checker' ? 'light' : m === 'light' ? 'dark' : 'checker'
    );
  };

  const bgLabel =
    bgMode === 'checker' ? '棋盘底' : bgMode === 'light' ? '白底' : '暗底';

  const toggleSharpMode = () => {
    setSharpEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SHARP_MODE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  // Compute device-pixel-snapped display layout (eliminates 125%/150%/175% fractional DPI blur)
  const displayLayout = useMemo(() => {
    if (!dimensions || dimensions.w <= 0 || dimensions.h <= 0) return null;
    if (zoom === 'fit' && (viewportSize.w <= 0 || viewportSize.h <= 0)) {
      return null;
    }
    return computeImageDisplayLayout({
      naturalWidth: dimensions.w,
      naturalHeight: dimensions.h,
      viewportWidth: viewportSize.w,
      viewportHeight: viewportSize.h,
      zoom,
      dpr,
    });
  }, [dimensions, dpr, viewportSize.h, viewportSize.w, zoom]);

  effectiveFitScaleRef.current =
    zoom === 'fit' ? (displayLayout?.effectiveScale ?? null) : null;

  const shouldUseSharpCanvas =
    Boolean(displayLayout?.useSharpCanvas) &&
    supportsSharpCanvas &&
    sharpEnabled &&
    !loadError;

  const desiredCanvasKey =
    shouldUseSharpCanvas && displayLayout
      ? `${slashPath}|${reloadKey}|${imageLoadSeq}|${displayLayout.physicalWidth}x${displayLayout.physicalHeight}`
      : null;

  useEffect(() => {
    if (!shouldUseSharpCanvas || !displayLayout || !desiredCanvasKey) {
      setSharpCanvasReadyKey(null);
      return;
    }
    const img = imgRef.current;
    const canvas = canvasRef.current;
    if (!img || !canvas || !img.complete || img.naturalWidth <= 0) return;

    const rafId = requestAnimationFrame(() => {
      const ok = renderSharpDownscaledCanvas(
        img,
        canvas,
        displayLayout.physicalWidth,
        displayLayout.physicalHeight,
        true
      );
      setSharpCanvasReadyKey(ok ? desiredCanvasKey : null);
    });
    return () => cancelAnimationFrame(rafId);
  }, [desiredCanvasKey, displayLayout, shouldUseSharpCanvas]);

  const isSharpCanvasActive =
    Boolean(desiredCanvasKey) && sharpCanvasReadyKey === desiredCanvasKey;

  const scaledWidth =
    zoom !== 'fit' && dimensions && dimensions.w > 0
      ? displayLayout
        ? Number(displayLayout.cssWidth.toFixed(2))
        : Math.max(16, Math.round((dimensions.w * zoom) / dpr))
      : undefined;
  const scaledHeight =
    zoom !== 'fit' && dimensions && dimensions.h > 0
      ? displayLayout
        ? Number(displayLayout.cssHeight.toFixed(2))
        : Math.max(16, Math.round((dimensions.h * zoom) / dpr))
      : undefined;

  const fitZoomPct =
    zoom === 'fit' && displayLayout
      ? Math.max(1, Math.round(displayLayout.effectiveScale * 100))
      : null;

  return (
    <div
      data-image-zoom-host="true"
      className="h-full w-full flex flex-col overflow-hidden"
    >
      {/* Toolbar */}
      <div
        className="h-9 px-3 flex items-center justify-between text-xs border-b shrink-0 gap-2 select-none"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
          color: 'var(--dp-text-secondary)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="truncate font-medium" title={filePath}>
            🖼️ {name}
          </span>
          {dimensions && (
            <span
              className="px-1.5 py-0.5 rounded font-mono text-[10.5px] shrink-0"
              style={{
                backgroundColor: 'var(--dp-surface)',
                color: 'var(--dp-text-muted)',
              }}
            >
              {dimensions.w} × {dimensions.h}
            </span>
          )}
          {typeof liveSizeBytes === 'number' && liveSizeBytes > 0 && (
            <span
              className="hidden sm:inline font-mono text-[10.5px] shrink-0"
              style={{ color: 'var(--dp-text-muted)' }}
            >
              {formatFileSize(liveSizeBytes)}
            </span>
          )}
          {syncBadge && (
            <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10.5px] font-semibold shrink-0">
              ✓ {syncBadge}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {canNavigate && (
            <div
              className="flex items-center rounded border px-1 py-0.5"
              style={{
                borderColor: 'var(--dp-border-strong)',
                backgroundColor: 'var(--dp-surface)',
              }}
              title="使用键盘 ↓/→ 查看下一张，↑/← 查看上一张"
            >
              <button
                type="button"
                aria-label="上一张图片"
                onClick={() => stepImage(-1)}
                title="上一张图片 (↑ / ←)"
                className="p-0.5 hover:opacity-75 transition"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="px-1.5 font-mono text-[11px] tabular-nums min-w-[40px] text-center">
                {currentIndex + 1} / {gallery.length}
              </span>
              <button
                type="button"
                aria-label="下一张图片"
                onClick={() => stepImage(1)}
                title="下一张图片 (↓ / →)"
                className="p-0.5 hover:opacity-75 transition"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div
            className="flex items-center rounded border px-1 py-0.5"
            style={{
              borderColor: 'var(--dp-border-strong)',
              backgroundColor: 'var(--dp-surface)',
            }}
          >
            <button
              type="button"
              onClick={() => stepZoom(-1, 1.2)}
              title="缩小图片 (Ctrl + 滚轮向下)"
              className="p-0.5 hover:opacity-75"
            >
              <Minus className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
              title={
                fitZoomPct !== null
                  ? `当前适应窗口（${fitZoomPct}%），点击或双击切换为「1:1 原像素」`
                  : '切换「适应窗口」与「1:1 原像素」（也可双击图片切换）'
              }
              className="px-1.5 font-mono text-[11px] min-w-[46px] text-center"
            >
              {zoom === 'fit' ? '适应' : `${Math.round(zoom * 100)}%`}
            </button>
            <button
              type="button"
              onClick={() => stepZoom(1, 1.2)}
              title="放大图片 (Ctrl + 滚轮向上)"
              className="p-0.5 hover:opacity-75"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setZoom(1)}
            title="1:1 原生像素显示（无缩放失真，适配高分屏 DPI）"
            className="px-1.5 py-0.5 rounded border hover:opacity-85 transition font-mono text-[11px]"
            style={{
              backgroundColor:
                zoom === 1 ? 'var(--dp-accent-soft)' : 'var(--dp-surface)',
              borderColor:
                zoom === 1 ? 'var(--dp-accent)' : 'var(--dp-border-strong)',
              color: zoom === 1 ? 'var(--dp-accent)' : undefined,
            }}
          >
            1:1
          </button>

          <button
            type="button"
            onClick={() => setZoom('fit')}
            title="适应窗口"
            className="p-1 rounded border hover:opacity-85 transition"
            style={{
              backgroundColor:
                zoom === 'fit' ? 'var(--dp-accent-soft)' : 'var(--dp-surface)',
              borderColor:
                zoom === 'fit' ? 'var(--dp-accent)' : 'var(--dp-border-strong)',
              color: zoom === 'fit' ? 'var(--dp-accent)' : undefined,
            }}
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>

          {supportsSharpCanvas && (
            <button
              type="button"
              data-image-sharp-toggle="true"
              onClick={toggleSharpMode}
              title={
                sharpEnabled
                  ? '超清缩略渲染已开启：采用渐进式高分屏重采样与自适应微锐化，解决大图缩小模糊（点击切换原生渲染对比）'
                  : '点击开启超清缩略渲染（解决高分辨率科研图缩小查看模糊）'
              }
              className="flex items-center gap-1 px-1.5 py-0.5 rounded border hover:opacity-85 transition text-[11px]"
              style={{
                backgroundColor: sharpEnabled
                  ? 'var(--dp-accent-soft)'
                  : 'var(--dp-surface)',
                borderColor: sharpEnabled
                  ? 'var(--dp-accent)'
                  : 'var(--dp-border-strong)',
                color: sharpEnabled ? 'var(--dp-accent)' : undefined,
              }}
            >
              <Sparkles className="w-3 h-3" />
              <span className="hidden lg:inline">超清</span>
            </button>
          )}

          <button
            type="button"
            onClick={cycleBg}
            title="切换画布底色（透明棋盘 / 纯白 / 深色）"
            className="px-2 py-0.5 rounded border hover:opacity-85 transition text-[11px]"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            {bgLabel}
          </button>

          {isTauriRuntime() && (
            <>
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                title="用系统默认看图软件打开"
                className="flex items-center gap-1 px-2 py-0.5 rounded border hover:opacity-85 transition"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <ExternalLink className="w-3 h-3" />
                <span className="hidden md:inline">系统打开</span>
              </button>
              <button
                type="button"
                onClick={() => void revealInExplorer(filePath)}
                title="在资源管理器中定位"
                className="p-1 rounded border hover:opacity-85 transition"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <FolderSearch className="w-3.5 h-3.5" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => {
              errorRetryCountRef.current = 0;
              setLoadError(null);
              setSharpCanvasReadyKey(null);
              if (isTauriRuntime()) {
                void checkImageDiskUpdate(true);
              } else {
                const nextRev = bumpStoredImageRevision(filePath, Date.now());
                setReloadKey(nextRev);
              }
            }}
            title="重新加载图片"
            className="p-1 rounded border hover:opacity-85 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {actionError && (
        <div className="px-3 py-1.5 text-xs bg-rose-500/10 text-rose-600 dark:text-rose-400 border-b border-rose-500/20 shrink-0">
          {actionError}
        </div>
      )}

      {/* Scrollable Viewport: flex + m-auto shrink-0 prevents flexbox from crushing zoomed images or clipping top/left */}
      <div className="relative flex-1 min-h-0 flex group/img-nav overflow-hidden">
        {canNavigate && (
          <>
            <button
              type="button"
              aria-label="切换到上一张图片"
              title="上一张图片 (↑ / ←)"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => stepImage(-1)}
              className="absolute left-3 top-1/2 -translate-y-1/2 z-10 h-9 w-9 rounded-full flex items-center justify-center shadow-md border backdrop-blur-sm opacity-0 group-hover/img-nav:opacity-90 hover:!opacity-100 focus-visible:opacity-100 transition"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text)',
              }}
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              aria-label="切换到下一张图片"
              title="下一张图片 (↓ / →)"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => stepImage(1)}
              className="absolute right-3 top-1/2 -translate-y-1/2 z-10 h-9 w-9 rounded-full flex items-center justify-center shadow-md border backdrop-blur-sm opacity-0 group-hover/img-nav:opacity-90 hover:!opacity-100 focus-visible:opacity-100 transition"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text)',
              }}
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </>
        )}

        <div
          ref={hostRef}
          onMouseDown={handleMouseDown}
          style={{
            ...bgStyle,
            padding: `${VIEWPORT_PADDING_PX}px`,
          }}
          className={`flex-1 min-h-0 overflow-auto flex ${
            zoom !== 'fit'
              ? isPanning
                ? 'cursor-grabbing'
                : 'cursor-grab'
              : ''
          }`}
        >
          {loadError ? (
            <div
              className="m-auto max-w-md rounded-xl border p-5 text-center space-y-3 shadow-lg text-xs"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
                color: 'var(--dp-text)',
              }}
            >
              <div className="font-semibold text-rose-600 dark:text-rose-400">
                图片无法在内置视图中加载
              </div>
              <p style={{ color: 'var(--dp-text-secondary)' }}>{loadError}</p>
              <div className="flex justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleOpenExternal()}
                  className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold"
                >
                  用系统默认程序打开
                </button>
                <button
                  type="button"
                  onClick={() => void revealInExplorer(filePath)}
                  className="px-3 py-1.5 rounded-lg border font-medium"
                  style={{ borderColor: 'var(--dp-border-strong)' }}
                >
                  在资源管理器中定位
                </button>
              </div>
            </div>
          ) : (
            <>
              {shouldUseSharpCanvas && displayLayout && (
                <canvas
                  ref={canvasRef}
                  role="img"
                  aria-label={name}
                  data-sharp-image-canvas="true"
                  data-physical-size={`${displayLayout.physicalWidth}x${displayLayout.physicalHeight}`}
                  onDoubleClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
                  style={{
                    width: `${displayLayout.cssWidth}px`,
                    height: `${displayLayout.cssHeight}px`,
                    minWidth: `${displayLayout.cssWidth}px`,
                    minHeight: `${displayLayout.cssHeight}px`,
                    display: isSharpCanvasActive ? 'block' : 'none',
                  }}
                  className="m-auto shrink-0 shadow-md select-none"
                />
              )}
              <img
                ref={imgRef}
                key={`${slashPath}-${reloadKey}`}
                src={streamUrl}
                alt={name}
                crossOrigin={isCorsStream ? 'anonymous' : undefined}
                decoding="async"
                draggable={false}
                onDoubleClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  const w = img.naturalWidth || img.clientWidth || 800;
                  const h = img.naturalHeight || img.clientHeight || 600;
                  errorRetryCountRef.current = 0;
                  setDimensions({ w, h });
                  setLoadError(null);
                  setImageLoadSeq((s) => s + 1);
                }}
                onError={() => {
                  if (errorRetryCountRef.current < 1 && isTauriRuntime()) {
                    errorRetryCountRef.current += 1;
                    if (retryTimerRef.current !== null) {
                      window.clearTimeout(retryTimerRef.current);
                    }
                    retryTimerRef.current = window.setTimeout(() => {
                      retryTimerRef.current = null;
                      const nextRev = bumpStoredImageRevision(
                        filePath,
                        Date.now()
                      );
                      setSharpCanvasReadyKey(null);
                      setReloadKey(nextRev);
                    }, 350);
                    return;
                  }
                  setLoadError('图片格式暂不被 WebView 原生支持，或文件路径已变更。');
                }}
                style={
                  isSharpCanvasActive
                    ? { display: 'none' }
                    : zoom === 'fit'
                      ? displayLayout
                        ? {
                            width: `${displayLayout.cssWidth}px`,
                            height: `${displayLayout.cssHeight}px`,
                            maxWidth: '100%',
                            maxHeight: '100%',
                            objectFit: 'contain',
                          }
                        : {
                            maxWidth: '100%',
                            maxHeight: '100%',
                            objectFit: 'contain',
                          }
                      : scaledWidth && scaledHeight
                        ? {
                            width: `${scaledWidth}px`,
                            height: `${scaledHeight}px`,
                            minWidth: `${scaledWidth}px`,
                            minHeight: `${scaledHeight}px`,
                            maxWidth: 'none',
                            maxHeight: 'none',
                            imageRendering:
                              supportsSharpCanvas && zoom >= 2.5
                                ? 'pixelated'
                                : undefined,
                          }
                        : {
                            transform: `scale(${zoom})`,
                            transformOrigin: 'center center',
                            maxWidth: 'none',
                            maxHeight: 'none',
                          }
                }
                className="m-auto shrink-0 shadow-md select-none"
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
};
