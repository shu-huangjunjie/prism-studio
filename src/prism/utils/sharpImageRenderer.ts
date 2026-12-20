/**
 * High-DPI progressive downsampling & adaptive micro-sharpening renderer for static raster images.
 *
 * Why this exists:
 * Chromium / Edge WebView2 renders large (>2x downscaled, especially >4096px wide) <img> elements
 * via GPU linear mipmapping and fractional devicePixelRatio interpolation, making thin scientific
 * plot lines, axis ticks, and small CJK labels look noticeably soft/blurry.
 *
 * By progressively downscaling <=2x per pass with `imageSmoothingQuality = 'high'` into an
 * integer device-pixel backing canvas (1 canvas pixel == 1 physical monitor pixel) and applying
 * a gentle, thresholded, alpha-safe micro-sharpen pass on strong downscales, scientific figures
 * render with Lanczos-grade crispness and zero halos.
 */

const STATIC_RASTER_EXT_RE = /\.(png|jpe?g|bmp|jfif|avif|ico|tiff?)$/i;

export const MAX_SHARP_CANVAS_EDGE = 4096;
export const MAX_SHARP_CANVAS_PIXELS = 4096 * 3072;

export function isStaticRasterImagePath(pathOrUrl: string): boolean {
  const clean = pathOrUrl.split('?')[0].split('#')[0].trim();
  return STATIC_RASTER_EXT_RE.test(clean);
}

export interface ComputeImageDisplayLayoutInput {
  naturalWidth: number;
  naturalHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  zoom: number | 'fit';
  dpr: number;
}

export interface ImageDisplayLayout {
  /** Effective physical-pixel scale relative to natural image dimensions (1.0 == true 1:1 physical pixels). */
  effectiveScale: number;
  /** Exact CSS width snapped to an integer physical pixel count. */
  cssWidth: number;
  /** Exact CSS height snapped to an integer physical pixel count. */
  cssHeight: number;
  /** Integer physical pixel width for a 1:1 HiDPI backing store. */
  physicalWidth: number;
  /** Integer physical pixel height for a 1:1 HiDPI backing store. */
  physicalHeight: number;
  /** Whether the progressive HiDPI canvas downscaler should render this frame. */
  useSharpCanvas: boolean;
}

/**
 * Computes device-pixel-snapped display dimensions.
 * - `zoom === 'fit'`: fits inside the viewport without upscaling images smaller than the viewport.
 * - `zoom === 1`: renders at true 1:1 physical screen pixels (`naturalWidth / dpr` CSS px), preventing
 *   Windows 125% / 150% / 175% DPI scaling from stretching "100%" into blurry upscaling.
 */
export function computeImageDisplayLayout(
  input: ComputeImageDisplayLayoutInput
): ImageDisplayLayout {
  const safeDpr = Number.isFinite(input.dpr) && input.dpr > 0 ? input.dpr : 1;
  const natW = Math.max(1, input.naturalWidth);
  const natH = Math.max(1, input.naturalHeight);

  let targetPhysW: number;
  let targetPhysH: number;
  let effectiveScale: number;

  if (input.zoom === 'fit') {
    const availCssW = Math.max(32, input.viewportWidth);
    const availCssH = Math.max(32, input.viewportHeight);
    // Keep visual footprint identical to `max-width: 100%; max-height: 100%` (never upscale tiny icons)
    const cssScale = Math.min(1, availCssW / natW, availCssH / natH);
    const rawCssW = natW * cssScale;
    const rawCssH = natH * cssScale;
    targetPhysW = Math.max(1, Math.round(rawCssW * safeDpr));
    targetPhysH = Math.max(1, Math.round(rawCssH * safeDpr));
    effectiveScale = targetPhysW / natW;
  } else {
    effectiveScale = input.zoom;
    targetPhysW = Math.max(16, Math.round(natW * effectiveScale));
    targetPhysH = Math.max(16, Math.round(natH * effectiveScale));
  }

  const cssWidth = targetPhysW / safeDpr;
  const cssHeight = targetPhysH / safeDpr;

  const isDownscaled = targetPhysW < natW * 0.99 || targetPhysH < natH * 0.99;
  const withinBudget =
    targetPhysW <= MAX_SHARP_CANVAS_EDGE &&
    targetPhysH <= MAX_SHARP_CANVAS_EDGE &&
    targetPhysW * targetPhysH <= MAX_SHARP_CANVAS_PIXELS;

  return {
    effectiveScale,
    cssWidth,
    cssHeight,
    physicalWidth: targetPhysW,
    physicalHeight: targetPhysH,
    useSharpCanvas: isDownscaled && withinBudget,
  };
}

/**
 * Computes an adaptive micro-sharpen strength in [0, 0.35] based on the downscale ratio.
 * Near 1:1 (ratio <= 1.25x) sharpening is 0; at >=2.4x downscale it smoothly saturates at 0.35.
 */
export function computeAdaptiveSharpenAmount(downscaleRatio: number): number {
  if (!Number.isFinite(downscaleRatio) || downscaleRatio <= 1.25) return 0;
  const t = Math.min(1, (downscaleRatio - 1.25) / 1.15);
  return Number((0.12 + t * 0.23).toFixed(3));
}

/**
 * Applies a fast, alpha-safe, thresholded 5-tap unsharp mask in-place on RGBA image data.
 * - Skips flat gradients (|center - avg4| <= threshold) so smooth heatmaps never get noisy.
 * - Skips pixels bordering transparency (alpha < 240) so transparent PNGs never get edge halos.
 */
export function applyAdaptiveMicroSharpen(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  amount: number,
  threshold = 4
): void {
  if (amount <= 0 || width < 3 || height < 3) return;
  const src = new Uint8ClampedArray(data);
  const rowStride = width * 4;

  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * rowStride;
    for (let x = 1; x < width - 1; x++) {
      const i = rowOff + x * 4;
      if (
        src[i + 3] < 240 ||
        src[i - 4 + 3] < 240 ||
        src[i + 4 + 3] < 240 ||
        src[i - rowStride + 3] < 240 ||
        src[i + rowStride + 3] < 240
      ) {
        continue;
      }

      for (let c = 0; c < 3; c++) {
        const center = src[i + c];
        const avg4 =
          (src[i - 4 + c] +
            src[i + 4 + c] +
            src[i - rowStride + c] +
            src[i + rowStride + c]) *
          0.25;
        const diff = center - avg4;
        if (diff > threshold || diff < -threshold) {
          const val = center + diff * amount;
          data[i + c] = val <= 0 ? 0 : val >= 255 ? 255 : Math.round(val);
        }
      }
    }
  }
}

/**
 * Progressively downsamples `source` into `targetCanvas` at exact `(targetWidth, targetHeight)`
 * physical pixels, halving <= 2x per step to avoid GPU linear-mipmap blur.
 */
export function renderSharpDownscaledCanvas(
  source: HTMLImageElement,
  targetCanvas: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number,
  enableSharpen = true
): boolean {
  const natW = source.naturalWidth;
  const natH = source.naturalHeight;
  if (!natW || !natH || targetWidth < 1 || targetHeight < 1) return false;

  const ctx = targetCanvas.getContext('2d', { willReadFrequently: enableSharpen });
  if (!ctx) return false;

  if (targetCanvas.width !== targetWidth) targetCanvas.width = targetWidth;
  if (targetCanvas.height !== targetHeight) targetCanvas.height = targetHeight;

  let curSource: CanvasImageSource = source;
  let curW = natW;
  let curH = natH;
  const tempCanvases: HTMLCanvasElement[] = [];

  try {
    // Progressive <=2x step-down avoids Chromium's coarse power-of-2 mipmap blur
    while (curW * 0.5 > targetWidth && curH * 0.5 > targetHeight) {
      const nextW = Math.max(targetWidth, Math.ceil(curW * 0.5));
      const nextH = Math.max(targetHeight, Math.ceil(curH * 0.5));
      const stepCanvas = document.createElement('canvas');
      stepCanvas.width = nextW;
      stepCanvas.height = nextH;
      const stepCtx = stepCanvas.getContext('2d');
      if (!stepCtx) break;
      stepCtx.imageSmoothingEnabled = true;
      stepCtx.imageSmoothingQuality = 'high';
      stepCtx.drawImage(curSource, 0, 0, curW, curH, 0, 0, nextW, nextH);
      tempCanvases.push(stepCanvas);
      curSource = stepCanvas;
      curW = nextW;
      curH = nextH;
    }

    ctx.clearRect(0, 0, targetWidth, targetHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(curSource, 0, 0, curW, curH, 0, 0, targetWidth, targetHeight);

    if (enableSharpen) {
      const downscaleRatio = Math.max(natW / targetWidth, natH / targetHeight);
      const amount = computeAdaptiveSharpenAmount(downscaleRatio);
      if (amount > 0) {
        try {
          const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight);
          applyAdaptiveMicroSharpen(imgData.data, targetWidth, targetHeight, amount, 4);
          ctx.putImageData(imgData, 0, 0);
        } catch {
          // SecurityError on non-CORS external image: keep pure progressive downscale cleanly
        }
      }
    }

    return true;
  } finally {
    // Release temporary GPU backing stores promptly
    for (const c of tempCanvases) {
      c.width = 0;
      c.height = 0;
    }
  }
}
