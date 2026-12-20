import type {
  MarkdownPdfExportOptions,
  MarkdownPdfMargins,
  MarkdownPdfTheme,
} from '@/types';
import { renderMarkdownToHtml } from '@/utils/markdownRenderer';

export const MARKDOWN_PDF_OPTIONS_STORAGE_KEY = 'prism_md_pdf_export_prefs_v1';

export const DEFAULT_MARKDOWN_PDF_OPTIONS: MarkdownPdfExportOptions = {
  pageSize: 'A4',
  orientation: 'portrait',
  margins: 'standard',
  theme: 'light',
  scalePercent: 100,
  showPageNumbers: true,
  showHeaderTitle: false,
  openAfterExport: false,
};

export function loadMarkdownPdfOptions(): MarkdownPdfExportOptions {
  try {
    const raw = localStorage.getItem(MARKDOWN_PDF_OPTIONS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MARKDOWN_PDF_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<MarkdownPdfExportOptions>;
    return {
      pageSize:
        parsed.pageSize === 'Letter' || parsed.pageSize === 'A3'
          ? parsed.pageSize
          : 'A4',
      orientation: parsed.orientation === 'landscape' ? 'landscape' : 'portrait',
      margins:
        parsed.margins === 'narrow' || parsed.margins === 'wide'
          ? parsed.margins
          : 'standard',
      theme:
        parsed.theme === 'sepia' || parsed.theme === 'dark'
          ? parsed.theme
          : 'light',
      scalePercent:
        typeof parsed.scalePercent === 'number' &&
        parsed.scalePercent >= 75 &&
        parsed.scalePercent <= 150
          ? Math.round(parsed.scalePercent)
          : 100,
      showPageNumbers:
        typeof parsed.showPageNumbers === 'boolean'
          ? parsed.showPageNumbers
          : true,
      showHeaderTitle:
        typeof parsed.showHeaderTitle === 'boolean'
          ? parsed.showHeaderTitle
          : false,
      openAfterExport:
        typeof parsed.openAfterExport === 'boolean'
          ? parsed.openAfterExport
          : false,
    };
  } catch {
    return { ...DEFAULT_MARKDOWN_PDF_OPTIONS };
  }
}

export function saveMarkdownPdfOptions(options: MarkdownPdfExportOptions): void {
  try {
    localStorage.setItem(
      MARKDOWN_PDF_OPTIONS_STORAGE_KEY,
      JSON.stringify(options)
    );
  } catch {
    // ignore storage quota errors
  }
}

export function suggestPdfFileName(docName: string): string {
  const trimmed = docName.trim();
  if (!trimmed) return 'document.pdf';
  const stripped = trimmed.replace(/\.(md|markdown|mdx|txt)$/i, '');
  const safe = stripped.replace(/[<>:"/\\|?*]+/g, '_').trim() || 'document';
  return `${safe}.pdf`;
}

export function suggestSiblingPdfPath(mdFilePath: string): string | null {
  const trimmed = mdFilePath.trim();
  if (!trimmed) return null;
  if (/\.(md|markdown|mdx|txt)$/i.test(trimmed)) {
    return trimmed.replace(/\.(md|markdown|mdx|txt)$/i, '.pdf');
  }
  return `${trimmed}.pdf`;
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeCssString(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

let cachedVendorCssPromise: Promise<string> | null = null;

/**
 * Extracts active KaTeX (with inlined `.woff2` data URIs so headless Chromium renders all math
 * glyphs identically offline) and Highlight.js syntax rules from loaded stylesheets.
 * Result is cached in memory across exports.
 */
export async function collectEmbeddedVendorCss(): Promise<string> {
  if (typeof document === 'undefined' || !document.styleSheets) return '';
  if (cachedVendorCssPromise) return cachedVendorCssPromise;

  const task = (async () => {
    const cssParts: string[] = [];
    const fontFaceRules: Array<{
      rule: CSSFontFaceRule;
      baseHref: string;
    }> = [];

    for (let i = 0; i < document.styleSheets.length; i++) {
      const sheet = document.styleSheets[i];
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      const baseHref = sheet.href || (typeof window !== 'undefined' ? window.location.href : '');
      for (let j = 0; j < rules.length; j++) {
        const rule = rules[j];
        if (typeof CSSFontFaceRule !== 'undefined' && rule instanceof CSSFontFaceRule) {
          const family = rule.style.getPropertyValue('font-family') || '';
          if (/katex/i.test(family)) {
            fontFaceRules.push({ rule, baseHref });
          }
          continue;
        }
        const cssText = rule.cssText || '';
        if (cssText.includes('.katex') || cssText.includes('.hljs')) {
          cssParts.push(cssText);
        }
      }
    }

    // Inline KaTeX woff2 font binaries once so headless Edge/Chrome never depends on tauri.localhost
    if (typeof fetch === 'function' && fontFaceRules.length > 0) {
      const inlinedFaces = await Promise.all(
        fontFaceRules.map(async ({ rule, baseHref }) => {
          const src = rule.style.getPropertyValue('src') || '';
          if (/url\(["']?data:/i.test(src)) {
            return rule.cssText;
          }
          const woff2Match = src.match(/url\(["']?([^"')]+?\.woff2(?:\?[^"')]+)?)["']?\)/i);
          if (!woff2Match) return '';
          try {
            const resolvedUrl = baseHref
              ? new URL(woff2Match[1], baseHref).href
              : woff2Match[1];
            const resp = await fetch(resolvedUrl);
            if (!resp.ok) return '';
            const buf = await resp.arrayBuffer();
            const b64 = uint8ToBase64(new Uint8Array(buf));
            const family = rule.style.getPropertyValue('font-family');
            const weight = rule.style.getPropertyValue('font-weight') || '400';
            const style = rule.style.getPropertyValue('font-style') || 'normal';
            return `@font-face{font-family:${family};font-style:${style};font-weight:${weight};src:url("data:font/woff2;base64,${b64}") format("woff2");}`;
          } catch {
            return '';
          }
        })
      );
      for (const face of inlinedFaces) {
        if (face) cssParts.unshift(face);
      }
    }

    return cssParts.join('\n');
  })();

  cachedVendorCssPromise = task;
  try {
    const result = await task;
    if (!result) {
      cachedVendorCssPromise = null;
    }
    return result;
  } catch {
    cachedVendorCssPromise = null;
    return '';
  }
}

export function resetVendorCssCacheForTests(): void {
  cachedVendorCssPromise = null;
}

interface PdfThemePalette {
  pageBg: string;
  text: string;
  heading: string;
  muted: string;
  border: string;
  sidebarBg: string;
  stripeBg: string;
  accent: string;
  accentSoft: string;
  inlineCodeBg: string;
  inlineCodeFg: string;
  elevatedBg: string;
  headerFooterColor: string;
}

const PDF_THEME_PALETTES: Record<MarkdownPdfTheme, PdfThemePalette> = {
  light: {
    pageBg: '#ffffff',
    text: '#1e293b',
    heading: '#0f172a',
    muted: '#64748b',
    border: '#cbd5e1',
    sidebarBg: '#f1f5f9',
    stripeBg: '#f8fafc',
    accent: '#2563eb',
    accentSoft: '#eff6ff',
    inlineCodeBg: '#f1f5f9',
    inlineCodeFg: '#be123c',
    elevatedBg: '#ffffff',
    headerFooterColor: '#64748b',
  },
  sepia: {
    pageBg: '#fcf8ef',
    text: '#33271a',
    heading: '#231a10',
    muted: '#7d6a52',
    border: '#d6c7ac',
    sidebarBg: '#efe7d4',
    stripeBg: '#f5eedf',
    accent: '#b45309',
    accentSoft: '#fef3c7',
    inlineCodeBg: '#efe6d2',
    inlineCodeFg: '#9a3412',
    elevatedBg: '#fdfaf3',
    headerFooterColor: '#7d6a52',
  },
  dark: {
    pageBg: '#0b1120',
    text: '#cbd5e1',
    heading: '#f8fafc',
    muted: '#94a3b8',
    border: '#334155',
    sidebarBg: '#111827',
    stripeBg: '#0f172a',
    accent: '#38bdf8',
    accentSoft: 'rgba(56, 189, 248, 0.14)',
    inlineCodeBg: '#1e293b',
    inlineCodeFg: '#7dd3fc',
    elevatedBg: '#1e293b',
    headerFooterColor: '#94a3b8',
  },
};

function resolvePageMarginsCss(
  margins: MarkdownPdfMargins,
  showHeaderTitle: boolean,
  showPageNumbers: boolean
): string {
  if (margins === 'narrow') {
    const top = showHeaderTitle ? '14mm' : '10mm';
    const bottom = showPageNumbers ? '14mm' : '10mm';
    return `${top} 10mm ${bottom} 10mm`;
  }
  if (margins === 'wide') {
    const top = showHeaderTitle ? '24mm' : '22mm';
    const bottom = showPageNumbers ? '25mm' : '22mm';
    return `${top} 22mm ${bottom} 22mm`;
  }
  const top = showHeaderTitle ? '20mm' : '18mm';
  const bottom = showPageNumbers ? '20mm' : '18mm';
  return `${top} 16mm ${bottom} 16mm`;
}

function resolveMaxImageHeightMm(
  pageSize: MarkdownPdfExportOptions['pageSize'],
  orientation: MarkdownPdfExportOptions['orientation']
): number {
  if (pageSize === 'A3') {
    return orientation === 'landscape' ? 245 : 365;
  }
  if (pageSize === 'Letter') {
    return orientation === 'landscape' ? 165 : 225;
  }
  return orientation === 'landscape' ? 160 : 235;
}

export function buildPdfPrintStylesheet(
  docTitle: string,
  options: MarkdownPdfExportOptions
): string {
  const palette = PDF_THEME_PALETTES[options.theme] || PDF_THEME_PALETTES.light;
  const pageMargin = resolvePageMarginsCss(
    options.margins,
    options.showHeaderTitle,
    options.showPageNumbers
  );
  const baseFontPx = Math.round(14.5 * (options.scalePercent / 100) * 10) / 10;
  const maxImgHeightMm = resolveMaxImageHeightMm(
    options.pageSize,
    options.orientation
  );

  const safeHeaderTitle = escapeCssString(docTitle.replace(/\.(md|markdown|mdx)$/i, ''));
  const topHeaderRule = options.showHeaderTitle
    ? `
  @top-center {
    content: "${safeHeaderTitle}";
    font-family: "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif;
    font-size: 8.5pt;
    color: ${palette.headerFooterColor};
    vertical-align: bottom;
    padding-bottom: 4mm;
  }`
    : '';
  const bottomFooterRule = options.showPageNumbers
    ? `
  @bottom-center {
    content: "第 " counter(page) " 页 / 共 " counter(pages) " 页";
    font-family: "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif;
    font-size: 8.5pt;
    color: ${palette.headerFooterColor};
    vertical-align: top;
    padding-top: 4mm;
  }`
    : '';

  return `
@page {
  size: ${options.pageSize} ${options.orientation};
  margin: ${pageMargin};
  background: ${palette.pageBg};${topHeaderRule}${bottomFooterRule}
}

:root {
  --dp-bg: ${palette.pageBg};
  --dp-surface: ${palette.pageBg};
  --dp-sidebar: ${palette.sidebarBg};
  --dp-elevated: ${palette.elevatedBg};
  --dp-border: ${palette.border};
  --dp-border-strong: ${palette.border};
  --dp-text: ${palette.text};
  --dp-text-secondary: ${palette.text};
  --dp-text-muted: ${palette.muted};
  --dp-accent: ${palette.accent};
  --dp-accent-soft: ${palette.accentSoft};
  --dp-prose-heading: ${palette.heading};
  --dp-prose-body: ${palette.text};
  --dp-inline-code-bg: ${palette.inlineCodeBg};
  --dp-inline-code-fg: ${palette.inlineCodeFg};
  --dp-table-stripe: ${palette.stripeBg};
}

* {
  box-sizing: border-box;
  -webkit-print-color-adjust: exact !important;
  print-color-adjust: exact !important;
}

html,
body {
  margin: 0;
  padding: 0;
  background: ${palette.pageBg};
  color: ${palette.text};
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: ${baseFontPx}px;
  line-height: 1.78;
}

.dp-pdf-sheet {
  width: 100%;
  margin: 0 auto;
}

.dp-markdown-body {
  color: var(--dp-prose-body);
  line-height: 1.78;
  word-break: break-word;
  overflow-wrap: break-word;
}

.dp-markdown-body .dp-h1,
.dp-markdown-body h1 {
  font-size: 1.84em;
  font-weight: 800;
  color: var(--dp-prose-heading);
  margin: 0.25em 0 0.65em;
  padding-bottom: 0.3em;
  border-bottom: 2px solid var(--dp-border);
  line-height: 1.32;
  break-after: avoid;
  page-break-after: avoid;
}

.dp-markdown-body .dp-h2,
.dp-markdown-body h2 {
  font-size: 1.42em;
  font-weight: 750;
  color: var(--dp-prose-heading);
  margin: 1.45em 0 0.55em;
  padding-bottom: 0.22em;
  border-bottom: 1px solid var(--dp-border);
  line-height: 1.36;
  break-after: avoid;
  page-break-after: avoid;
}

.dp-markdown-body .dp-h3,
.dp-markdown-body h3 {
  font-size: 1.18em;
  font-weight: 700;
  color: var(--dp-prose-heading);
  margin: 1.2em 0 0.45em;
  line-height: 1.4;
  break-after: avoid;
  page-break-after: avoid;
}

.dp-markdown-body .dp-h4,
.dp-markdown-body h4,
.dp-markdown-body h5,
.dp-markdown-body h6 {
  font-size: 1.04em;
  font-weight: 700;
  color: var(--dp-prose-heading);
  margin: 1em 0 0.35em;
  break-after: avoid;
  page-break-after: avoid;
}

.dp-markdown-body p {
  margin: 0.72em 0;
  orphans: 3;
  widows: 3;
}

.dp-markdown-body ul,
.dp-markdown-body ol {
  margin: 0.68em 0;
  padding-left: 1.65em;
}
.dp-markdown-body ul { list-style-type: disc; }
.dp-markdown-body ol { list-style-type: decimal; }
.dp-markdown-body li { margin: 0.26em 0; }
.dp-markdown-body li > ul,
.dp-markdown-body li > ol { margin: 0.2em 0; }

.dp-markdown-body hr {
  border: 0;
  border-top: 1px solid var(--dp-border);
  margin: 1.6em 0;
}

.dp-markdown-body strong {
  color: var(--dp-prose-heading);
  font-weight: 700;
}

.dp-markdown-body :not(pre) > code {
  background: var(--dp-inline-code-bg);
  color: var(--dp-inline-code-fg);
  padding: 0.14em 0.38em;
  border-radius: 5px;
  font-size: 0.87em;
  font-family: "Cascadia Code", "JetBrains Mono", Consolas, monospace;
}

.dp-link {
  color: var(--dp-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.dp-blockquote {
  margin: 1em 0;
  padding: 0.6em 1em;
  border-left: 4px solid var(--dp-accent);
  background: var(--dp-accent-soft);
  border-radius: 0 8px 8px 0;
  break-inside: avoid;
  page-break-inside: avoid;
}
.dp-blockquote > p:first-child { margin-top: 0; }
.dp-blockquote > p:last-child { margin-bottom: 0; }

.dp-alert {
  margin: 1.05em 0;
  padding: 0.8em 1.05em;
  border-radius: 10px;
  border-left: 4px solid;
  break-inside: avoid;
  page-break-inside: avoid;
}
.dp-alert-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 700;
  font-size: 0.94em;
  margin-bottom: 0.3em;
}
.dp-alert-body > p:first-child { margin-top: 0; }
.dp-alert-body > p:last-child { margin-bottom: 0; }
.dp-alert-note { background: rgba(37, 99, 235, 0.08); border-color: #3b82f6; }
.dp-alert-tip { background: rgba(16, 185, 129, 0.09); border-color: #10b981; }
.dp-alert-important { background: rgba(139, 92, 246, 0.09); border-color: #8b5cf6; }
.dp-alert-warning { background: rgba(245, 158, 11, 0.11); border-color: #f59e0b; }
.dp-alert-caution { background: rgba(239, 68, 68, 0.10); border-color: #ef4444; }

/* Code cards: wrap long lines cleanly so PDF never clips code off the right margin */
.dp-code-card {
  margin: 1em 0;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid #1e293b;
  background: #0d1117;
  color: #e6edf3;
}
.dp-code-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px 12px;
  background: #161b22;
  border-bottom: 1px solid #30363d;
  font-size: 0.78em;
  color: #8b949e;
}
.dp-code-lang {
  text-transform: uppercase;
  font-weight: 700;
  letter-spacing: 0.5px;
}
.dp-code-actions {
  display: none !important;
}
.dp-code-card pre {
  margin: 0;
  padding: 12px 14px;
  font-size: 0.85em;
  line-height: 1.56;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  overflow: visible;
}
.dp-code-card code {
  font-family: "Cascadia Code", "JetBrains Mono", Consolas, monospace;
  background: transparent !important;
  padding: 0 !important;
}

/* Tables with repeating header row across page breaks */
.dp-markdown-body table {
  width: 100%;
  border-collapse: collapse;
  margin: 1.1em 0;
  font-size: 0.91em;
  border: 1px solid var(--dp-border);
}
.dp-markdown-body thead {
  display: table-header-group;
}
.dp-markdown-body tr {
  break-inside: avoid;
  page-break-inside: avoid;
}
.dp-markdown-body th,
.dp-markdown-body td {
  border: 1px solid var(--dp-border);
  padding: 7px 11px;
  text-align: left;
  vertical-align: top;
}
.dp-markdown-body th {
  background: var(--dp-sidebar);
  font-weight: 700;
  color: var(--dp-prose-heading);
}
.dp-markdown-body tr:nth-child(even) td {
  background: var(--dp-table-stripe);
}

/* Figures & High-Res Images */
.dp-figure {
  margin: 1.2em 0;
  text-align: center;
  break-inside: avoid;
  page-break-inside: avoid;
}
.dp-figure img,
.dp-markdown-body img {
  display: block;
  max-width: 100% !important;
  max-height: ${maxImgHeightMm}mm;
  width: auto;
  height: auto;
  margin: 0 auto;
  border-radius: 8px;
  border: 1px solid var(--dp-border);
  background: #ffffff;
  object-fit: contain;
}
.dp-figure figcaption {
  margin-top: 6px;
  font-size: 0.84em;
  color: var(--dp-text-muted);
}

/* KaTeX Math & Mermaid Diagrams */
.dp-math-block {
  margin: 1em 0;
  padding: 0.45em 0.6em;
  text-align: center;
  overflow: visible;
  break-inside: avoid;
  page-break-inside: avoid;
}
.katex-display {
  overflow: visible !important;
  margin: 0.4em 0 !important;
}

.dp-mermaid-wrapper {
  margin: 1.15em 0;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--dp-border);
  background: var(--dp-elevated);
  display: flex;
  justify-content: center;
  break-inside: avoid;
  page-break-inside: avoid;
}
.dp-mermaid-wrapper svg {
  max-width: 100% !important;
  max-height: ${maxImgHeightMm}mm;
  height: auto !important;
}
`;
}

export interface BuildMarkdownPdfHtmlParams {
  markdown: string;
  docTitle: string;
  parentSlashPath: string;
  assetBaseUrl: string;
  options: MarkdownPdfExportOptions;
  /** Optional already-rendered Mermaid SVGs keyed by `${mermaidTheme}::${rawCode}` */
  cachedMermaidSvgs?: Map<string, string>;
  /** Optional pre-supplied vendor CSS (useful for deterministic unit tests) */
  vendorCssOverride?: string;
}

let pdfMermaidSeq = 0;

/**
 * Renders raw Markdown (including unsaved edits, KaTeX math, Highlight.js code blocks,
 * theme-matched Mermaid SVGs, and resolved AssetServer images) into a complete, self-contained
 * HTML document ready for headless Chromium/Edge `--print-to-pdf`.
 */
export async function buildMarkdownPdfHtml(
  params: BuildMarkdownPdfHtmlParams
): Promise<string> {
  const {
    markdown,
    docTitle,
    parentSlashPath,
    assetBaseUrl,
    options,
    cachedMermaidSvgs,
    vendorCssOverride,
  } = params;

  const { html: rawBodyHtml } = renderMarkdownToHtml(
    markdown,
    parentSlashPath,
    assetBaseUrl
  );

  let cleanedBodyHtml = rawBodyHtml;

  if (typeof document !== 'undefined') {
    const container = document.createElement('div');
    container.innerHTML = rawBodyHtml;

    // 1. Strip interactive code action buttons (Run / Copy) from exported PDF
    container.querySelectorAll('.dp-code-actions').forEach((el) => el.remove());

    // 2. Force eager loading on all images so pages 2+ never render blank in headless PDF
    container.querySelectorAll('img').forEach((img) => {
      img.setAttribute('loading', 'eager');
      img.removeAttribute('decoding');
    });

    // 3. Render Mermaid blocks to vector SVGs matching the chosen PDF theme
    const mermaidBoxes = Array.from(
      container.querySelectorAll<HTMLElement>('.dp-mermaid-wrapper[data-mermaid]')
    );
    if (mermaidBoxes.length > 0) {
      const mermaidTheme = options.theme === 'dark' ? 'dark' : 'default';
      const uncached: Array<{ box: HTMLElement; rawCode: string; cacheKey: string }> = [];

      for (const box of mermaidBoxes) {
        const rawCode = decodeURIComponent(box.dataset.mermaid || '');
        const cacheKey = `${mermaidTheme}::${rawCode}`;
        const hit = cachedMermaidSvgs?.get(cacheKey);
        if (hit) {
          box.innerHTML = hit;
        } else if (rawCode.trim()) {
          uncached.push({ box, rawCode, cacheKey });
        }
      }

      if (uncached.length > 0) {
        try {
          const { default: mermaid } = await import('mermaid');
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'loose',
            theme: mermaidTheme,
            fontFamily: '"Microsoft YaHei", "PingFang SC", sans-serif',
          });
          for (const item of uncached) {
            try {
              pdfMermaidSeq += 1;
              const { svg } = await mermaid.render(
                `dp-pdf-mmd-${pdfMermaidSeq}`,
                item.rawCode
              );
              cachedMermaidSvgs?.set(item.cacheKey, svg);
              item.box.innerHTML = svg;
            } catch {
              item.box.innerHTML = `<pre style="margin:0;font-size:12px;white-space:pre-wrap;">${escapeHtmlText(
                item.rawCode
              )}</pre>`;
            }
          }
        } catch {
          for (const item of uncached) {
            item.box.innerHTML = `<pre style="margin:0;font-size:12px;white-space:pre-wrap;">${escapeHtmlText(
              item.rawCode
            )}</pre>`;
          }
        }
      }
    }

    cleanedBodyHtml = container.innerHTML;
  } else {
    cleanedBodyHtml = rawBodyHtml
      .replace(/<div class="dp-code-actions">[\s\S]*?<\/div>/g, '')
      .replace(/\sloading="lazy"/g, ' loading="eager"');
  }

  const vendorCss =
    vendorCssOverride !== undefined
      ? vendorCssOverride
      : await collectEmbeddedVendorCss();
  const printCss = buildPdfPrintStylesheet(docTitle, options);
  const safeTitle = escapeHtmlText(docTitle.replace(/\.(md|markdown|mdx)$/i, '') || 'Document');

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${options.theme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
${vendorCss}
${printCss}
  </style>
</head>
<body>
  <main class="dp-pdf-sheet">
    <article class="dp-markdown-body">
${cleanedBodyHtml}
    </article>
  </main>
</body>
</html>`;
}
