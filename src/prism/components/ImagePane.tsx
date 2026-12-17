import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FolderSearch,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
} from 'lucide-react';
import {
  isTauriRuntime,
  openFileInSystem,
  revealInExplorer,
  scanWorkspace,
} from '@/api/client';
import { buildAssetStreamUrl, formatFileSize } from '@/utils/pathUtils';
import {
  getParentDirPath,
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
  siblingImages?: ImageGalleryItem[];
  onNavigateImage?: (item: ImageGalleryItem) => void;
}

type BgMode = 'checker' | 'light' | 'dark';

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;

// Cache sibling image lists for standalone files opened outside mounted workspace roots
const standaloneSiblingCache = new Map<string, ImageGalleryItem[]>();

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
  siblingImages,
  onNavigateImage,
}) => {
  const [reloadKey, setReloadKey] = useState(0);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [bgMode, setBgMode] = useState<BgMode>('checker');
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(
    null
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const [standaloneSiblings, setStandaloneSiblings] = useState<ImageGalleryItem[]>(
    () => {
      const parentDir = getParentDirPath(filePath);
      if (!parentDir) return [];
      return standaloneSiblingCache.get(normalizePathKey(parentDir)) ?? [];
    }
  );

  const hostRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const zoomRef = useRef<number | 'fit'>(zoom);
  const dimensionsRef = useRef<{ w: number; h: number } | null>(dimensions);
  const panStateRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  zoomRef.current = zoom;
  dimensionsRef.current = dimensions;

  const streamUrl = `${buildAssetStreamUrl(assetBaseUrl, slashPath)}?v=${reloadKey}`;

  useEffect(() => {
    setDimensions(null);
    setLoadError(null);
    setActionError(null);
    setZoom('fit');
  }, [filePath]);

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
      const img = new window.Image();
      img.src = `${buildAssetStreamUrl(assetBaseUrl, item.slashPath)}?v=0`;
    });
  }, [assetBaseUrl, canNavigate, currentIndex, filePath, gallery]);

  const getEffectiveZoom = useCallback((): number => {
    if (zoomRef.current !== 'fit') return zoomRef.current;
    const img = imgRef.current;
    const dims = dimensionsRef.current;
    if (img && dims && dims.w > 0 && img.clientWidth > 0) {
      return img.clientWidth / dims.w;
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

      // Preserve cursor anchor position inside the scroll viewport when zooming with wheel
      let nextScroll: { left: number; top: number } | null = null;
      if (host && anchorClient) {
        const rect = host.getBoundingClientRect();
        const cursorX = anchorClient.x - rect.left;
        const cursorY = anchorClient.y - rect.top;
        const ratio = nextScale / currentScale;
        nextScroll = {
          left: Math.max(0, (host.scrollLeft + cursorX) * ratio - cursorX),
          top: Math.max(0, (host.scrollTop + cursorY) * ratio - cursorY),
        };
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

  const scaledWidth =
    zoom !== 'fit' && dimensions && dimensions.w > 0
      ? Math.max(16, Math.round(dimensions.w * zoom))
      : undefined;
  const scaledHeight =
    zoom !== 'fit' && dimensions && dimensions.h > 0
      ? Math.max(16, Math.round(dimensions.h * zoom))
      : undefined;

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
          {typeof sizeBytes === 'number' && sizeBytes > 0 && (
            <span
              className="hidden sm:inline font-mono text-[10.5px] shrink-0"
              style={{ color: 'var(--dp-text-muted)' }}
            >
              {formatFileSize(sizeBytes)}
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
              title="切换「适应窗口」与「100% 原尺寸」（也可双击图片切换）"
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
            onClick={() => setZoom('fit')}
            title="适应窗口"
            className="p-1 rounded border hover:opacity-85 transition"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>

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
              setLoadError(null);
              setReloadKey((k) => k + 1);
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
          style={bgStyle}
          className={`flex-1 min-h-0 overflow-auto flex p-6 ${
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
            <img
              ref={imgRef}
              key={`${slashPath}-${reloadKey}`}
              src={streamUrl}
              alt={name}
              draggable={false}
              onDoubleClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
              onLoad={(e) => {
                const img = e.currentTarget;
                const w = img.naturalWidth || img.clientWidth || 800;
                const h = img.naturalHeight || img.clientHeight || 600;
                setDimensions({ w, h });
                setLoadError(null);
              }}
              onError={() =>
                setLoadError('图片格式暂不被 WebView 原生支持，或文件路径已变更。')
              }
              style={
                zoom === 'fit'
                  ? {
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
                      }
                    : {
                        transform: `scale(${zoom})`,
                        transformOrigin: 'center center',
                        maxWidth: 'none',
                        maxHeight: 'none',
                      }
              }
              className="m-auto shrink-0 shadow-md rounded-sm select-none"
            />
          )}
        </div>
      </div>
    </div>
  );
};
