import { describe, expect, it } from 'vitest';
import {
  encodeMarkdownImageHref,
  extensionFromImageMime,
  formatMarkdownImageInsertion,
  isImageFilePath,
  parseSidebarDraggedFile,
  PRISM_SIDEBAR_FILE_MIME,
} from './markdownImageUtils';

describe('markdownImageUtils', () => {
  it('recognizes supported image extensions and ignores non-images', () => {
    expect(isImageFilePath('D:\\figs\\Fig 1 (v2).PNG')).toBe(true);
    expect(isImageFilePath('images/chart.webp?v=2')).toBe(true);
    expect(isImageFilePath('logo.svg#icon')).toBe(true);
    expect(isImageFilePath('chapter1.md')).toBe(false);
    expect(isImageFilePath('dataset.csv')).toBe(false);
  });

  it('encodes spaces and parentheses in Markdown image links while preserving readable Chinese', () => {
    expect(encodeMarkdownImageHref('images\\图 1 (对比).png')).toBe(
      'images/图%201%20%28对比%29.png'
    );
    expect(encodeMarkdownImageHref('https://example.com/my fig (1).jpg')).toBe(
      'https://example.com/my%20fig%20%281%29.jpg'
    );
  });

  it('maps image MIME types to clean extensions', () => {
    expect(extensionFromImageMime('image/jpeg')).toBe('jpg');
    expect(extensionFromImageMime('image/webp; charset=utf-8')).toBe('webp');
    expect(extensionFromImageMime('image/svg+xml')).toBe('svg');
    expect(extensionFromImageMime('image/unknown')).toBe('png');
  });

  it('parses Sidebar dragged image payloads safely', () => {
    const dt = {
      getData: (mime: string) =>
        mime === PRISM_SIDEBAR_FILE_MIME
          ? JSON.stringify({
              path: 'D:\\paper\\figures\\fig1.png',
              name: 'fig1.png',
              kind: 'image',
            })
          : '',
    } as unknown as DataTransfer;

    expect(parseSidebarDraggedFile(dt)).toEqual({
      path: 'D:\\paper\\figures\\fig1.png',
      name: 'fig1.png',
      kind: 'image',
    });

    const malformed = {
      getData: () => '{bad json',
    } as unknown as DataTransfer;
    expect(parseSidebarDraggedFile(malformed)).toBeNull();
  });

  it('formats single image insertion with clean paragraph spacing and selects default alt text', () => {
    const doc = '# 标题\n这是一段正文。';
    const res = formatMarkdownImageInsertion(doc, doc.length, doc.length, [
      { alt: '图片说明', href: 'images/shot.png' },
    ]);

    expect(res.text).toBe('\n\n![图片说明](images/shot.png)\n');
    expect(res.text.slice(res.selectionStart, res.selectionEnd)).toBe('图片说明');
  });

  it('reuses selected single-line text as the figure caption when inserting one image', () => {
    const doc = '请看 图 1 电磁场分布 如下所示。';
    const start = doc.indexOf('图 1 电磁场分布');
    const end = start + '图 1 电磁场分布'.length;

    const res = formatMarkdownImageInsertion(doc, start, end, [
      { alt: 'raw_filename', href: 'images/emf.png' },
    ]);

    expect(res.text).toBe('\n\n![图 1 电磁场分布](images/emf.png)\n');
    expect(res.selectionStart).toBe(res.text.length);
    expect(res.selectionEnd).toBe(res.text.length);
  });

  it('formats multiple images cleanly separated by blank lines and escapes brackets in alt', () => {
    const res = formatMarkdownImageInsertion('', 0, 0, [
      { alt: '结果 [A]', href: 'images/a.png' },
      { alt: '结果 [B]', href: 'images/b.png' },
    ]);

    expect(res.text).toBe('![结果 [A\\]](images/a.png)\n\n![结果 [B\\]](images/b.png)\n');
    expect(res.selectionStart).toBe(res.text.length);
  });
});
