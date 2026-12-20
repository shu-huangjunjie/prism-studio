import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildMarkdownPdfHtml,
  buildPdfPrintStylesheet,
  DEFAULT_MARKDOWN_PDF_OPTIONS,
  loadMarkdownPdfOptions,
  resetVendorCssCacheForTests,
  saveMarkdownPdfOptions,
  suggestPdfFileName,
  suggestSiblingPdfPath,
} from './markdownPdfExport';

describe('markdownPdfExport', () => {
  beforeEach(() => {
    localStorage.clear();
    resetVendorCssCacheForTests();
  });

  it('derives clean PDF file names and sibling paths from Markdown paths', () => {
    expect(suggestPdfFileName('Paper1_Math_Derivation.md')).toBe(
      'Paper1_Math_Derivation.pdf'
    );
    expect(suggestPdfFileName('开题报告.MARKDOWN')).toBe('开题报告.pdf');
    expect(suggestPdfFileName('')).toBe('document.pdf');

    expect(suggestSiblingPdfPath('D:\\thesis\\chapter1.md')).toBe(
      'D:\\thesis\\chapter1.pdf'
    );
    expect(suggestSiblingPdfPath('D:\\thesis\\notes.mdx')).toBe(
      'D:\\thesis\\notes.pdf'
    );
    expect(suggestSiblingPdfPath('')).toBeNull();
  });

  it('persists and sanitizes Markdown PDF export preferences', () => {
    expect(loadMarkdownPdfOptions()).toEqual(DEFAULT_MARKDOWN_PDF_OPTIONS);

    saveMarkdownPdfOptions({
      pageSize: 'Letter',
      orientation: 'landscape',
      margins: 'wide',
      theme: 'sepia',
      scalePercent: 110,
      showPageNumbers: false,
      showHeaderTitle: true,
      openAfterExport: true,
    });

    expect(loadMarkdownPdfOptions()).toEqual({
      pageSize: 'Letter',
      orientation: 'landscape',
      margins: 'wide',
      theme: 'sepia',
      scalePercent: 110,
      showPageNumbers: false,
      showHeaderTitle: true,
      openAfterExport: true,
    });
  });

  it('generates @page print CSS with page size, orientation, theme background, header title, and page numbers', () => {
    const css = buildPdfPrintStylesheet('论文 "第一章".md', {
      pageSize: 'A3',
      orientation: 'landscape',
      margins: 'narrow',
      theme: 'dark',
      scalePercent: 125,
      showPageNumbers: true,
      showHeaderTitle: true,
      openAfterExport: false,
    });

    expect(css).toContain('size: A3 landscape;');
    expect(css).toContain('background: #0b1120;');
    expect(css).toContain('@top-center');
    expect(css).toContain('content: "论文 \\"第一章\\"";');
    expect(css).toContain('@bottom-center');
    expect(css).toContain('counter(page)');
    expect(css).toContain('counter(pages)');
  });

  it('builds self-contained HTML with KaTeX, eager images, stripped code action buttons, and cached Mermaid SVGs', async () => {
    const mermaidSource = 'graph LR\n  A --> B';
    const mermaidCache = new Map<string, string>([
      [`default::${mermaidSource}`, '<svg data-testid="rendered-mmd"><g /></svg>'],
    ]);

    const md = [
      '# 电磁场推导',
      '',
      '洛伦兹力公式：$F = J \\times B$',
      '',
      '![图 1 误差云图](images/fig1.png)',
      '',
      '```python',
      'print("hello pdf")',
      '```',
      '',
      '```mermaid',
      mermaidSource,
      '```',
    ].join('\n');

    const html = await buildMarkdownPdfHtml({
      markdown: md,
      docTitle: '电磁场推导.md',
      parentSlashPath: 'D:/thesis',
      assetBaseUrl: 'http://127.0.0.1:45678/fs/tok',
      options: DEFAULT_MARKDOWN_PDF_OPTIONS,
      cachedMermaidSvgs: mermaidCache,
      vendorCssOverride: '.katex { font-size: 1em; }',
    });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<title>电磁场推导</title>');
    expect(html).toContain('class="katex"');
    expect(html).toContain('http://127.0.0.1:45678/fs/tok/D:/thesis/images/fig1.png');
    expect(html).toContain('loading="eager"');
    expect(html).not.toContain('loading="lazy"');
    expect(html).not.toContain('复制代码');
    expect(html).not.toContain('运行代码');
    expect(html).toContain('<svg data-testid="rendered-mmd"><g></g></svg>');
  });
});
