import { describe, expect, it } from 'vitest';
import {
  applyAdaptiveMicroSharpen,
  computeAdaptiveSharpenAmount,
  computeImageDisplayLayout,
  isStaticRasterImagePath,
} from './sharpImageRenderer';

describe('sharpImageRenderer', () => {
  it('identifies static raster images and excludes SVG vectors and animated GIF/WebP', () => {
    expect(isStaticRasterImagePath('D:/figs/pilot_fig2_unseen_700A_visual_pk.png?v=0')).toBe(true);
    expect(isStaticRasterImagePath('D:/figs/photo.JPEG')).toBe(true);
    expect(isStaticRasterImagePath('D:/figs/diagram.svg')).toBe(false);
    expect(isStaticRasterImagePath('D:/figs/anim.gif')).toBe(false);
    expect(isStaticRasterImagePath('D:/figs/anim.webp')).toBe(false);
  });

  it('computes device-pixel-snapped HiDPI layout for 5433x2914 scientific plots on 175% DPI screens', () => {
    // Fit mode on a 175% DPI display (1050x650 CSS viewport)
    const fitLayout = computeImageDisplayLayout({
      naturalWidth: 5433,
      naturalHeight: 2914,
      viewportWidth: 1050,
      viewportHeight: 650,
      zoom: 'fit',
      dpr: 1.75,
    });

    expect(fitLayout.physicalWidth).toBe(1838); // round(1050 * 1.75)
    expect(fitLayout.physicalHeight).toBe(986);
    expect(fitLayout.cssWidth * 1.75).toBeCloseTo(fitLayout.physicalWidth, 5);
    expect(fitLayout.cssHeight * 1.75).toBeCloseTo(fitLayout.physicalHeight, 5);
    expect(fitLayout.useSharpCanvas).toBe(true);

    // True 1:1 physical pixels on 175% DPI: CSS width = 5433 / 1.75, NOT 5433 CSS px (which would upscale 1.75x!)
    const native1to1 = computeImageDisplayLayout({
      naturalWidth: 5433,
      naturalHeight: 2914,
      viewportWidth: 1050,
      viewportHeight: 650,
      zoom: 1,
      dpr: 1.75,
    });
    expect(native1to1.physicalWidth).toBe(5433);
    expect(native1to1.physicalHeight).toBe(2914);
    expect(native1to1.cssWidth).toBeCloseTo(5433 / 1.75, 4);
    expect(native1to1.useSharpCanvas).toBe(false);
  });

  it('scales adaptive sharpen smoothly and preserves transparent borders without halos', () => {
    expect(computeAdaptiveSharpenAmount(1.0)).toBe(0);
    expect(computeAdaptiveSharpenAmount(1.2)).toBe(0);
    expect(computeAdaptiveSharpenAmount(2.0)).toBeGreaterThan(0.2);
    expect(computeAdaptiveSharpenAmount(4.0)).toBe(0.35);

    // 3x3 opaque edge pixel: dark center (40) surrounded by bright neighbors (200) -> gets crisper (darker)
    const opaque = new Uint8ClampedArray(3 * 3 * 4).fill(200);
    for (let p = 0; p < 9; p++) opaque[p * 4 + 3] = 255;
    const centerIdx = 4 * 4;
    opaque[centerIdx] = 40;
    opaque[centerIdx + 1] = 40;
    opaque[centerIdx + 2] = 40;

    applyAdaptiveMicroSharpen(opaque, 3, 3, 0.35, 4);
    expect(opaque[centerIdx]).toBeLessThan(40);
    expect(opaque[centerIdx + 3]).toBe(255);

    // 3x3 pixel next to transparency (left neighbor alpha = 0) -> must stay untouched (zero dark halo!)
    const transparentEdge = new Uint8ClampedArray(3 * 3 * 4).fill(200);
    for (let p = 0; p < 9; p++) transparentEdge[p * 4 + 3] = 255;
    transparentEdge[3 * 4 + 3] = 0; // left neighbor transparent
    transparentEdge[centerIdx] = 40;
    transparentEdge[centerIdx + 1] = 40;
    transparentEdge[centerIdx + 2] = 40;

    applyAdaptiveMicroSharpen(transparentEdge, 3, 3, 0.35, 4);
    expect(transparentEdge[centerIdx]).toBe(40);
  });
});
