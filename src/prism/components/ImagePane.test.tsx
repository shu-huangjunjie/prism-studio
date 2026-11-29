import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ImagePane } from './ImagePane';

afterEach(cleanup);

describe('ImagePane zoom behavior', () => {
  it('prevents native page zoom on Ctrl+Wheel and scales the image with shrink-0 dimensions', () => {
    const { container } = render(
      <ImagePane
        filePath="D:\\huangjunjie\\tundish_design\\plot.svg"
        slashPath="D:/huangjunjie/tundish_design/plot.svg"
        name="plot.svg"
        sizeBytes={147000}
        assetBaseUrl="http://127.0.0.1:45678"
      />
    );

    const img = screen.getByAltText('plot.svg') as HTMLImageElement;
    Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
    Object.defineProperty(img, 'clientWidth', { value: 1200, configurable: true });
    fireEvent.load(img);

    expect(screen.getByText('1200 × 600')).toBeTruthy();
    expect(screen.getByText('适应')).toBeTruthy();

    const viewport = container.querySelector('.overflow-auto') as HTMLDivElement;
    const wheelEvent = new WheelEvent('wheel', {
      deltaY: -120,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      viewport.dispatchEvent(wheelEvent);
    });

    // Must cancel native WebView2 zoom
    expect(wheelEvent.defaultPrevented).toBe(true);
    // Zoom label updates and explicit pixel width/height grows beyond 100%
    expect(screen.getByText('115%')).toBeTruthy();
    expect(img.style.width).toBe('1380px');
    expect(img.style.height).toBe('690px');
    expect(img.className).toContain('shrink-0');

    // Double click resets back to fit
    fireEvent.doubleClick(img);
    expect(screen.getByText('适应')).toBeTruthy();
  });
});
