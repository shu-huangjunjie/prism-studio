import React, { useMemo, useState } from 'react';
import katex from 'katex';
import { ChevronDown, ChevronUp, Maximize2 } from 'lucide-react';
import type { NotebookOutput } from '@/types';
import { renderMarkdownToHtml } from '@/utils/markdownRenderer';
import {
  joinIpynbLines,
  parseAnsiSegments,
  sanitizeNotebookHtml,
} from '@/utils/notebookUtils';

interface AnsiTextBlockProps {
  text: string;
  className?: string;
}

const MAX_COLLAPSED_LINES = 28;

const AnsiTextBlock: React.FC<AnsiTextBlockProps> = ({ text, className = '' }) => {
  const [expanded, setExpanded] = useState(false);
  const displayText = useMemo(() => text.replace(/\r/g, ''), [text]);
  const lines = useMemo(() => displayText.split('\n'), [displayText]);
  const isLong = lines.length > MAX_COLLAPSED_LINES;
  const visibleText =
    isLong && !expanded ? lines.slice(0, MAX_COLLAPSED_LINES).join('\n') : displayText;
  const segments = useMemo(() => parseAnsiSegments(visibleText), [visibleText]);

  return (
    <div>
      <pre
        className={`m-0 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words ${className}`}
      >
        {segments.map((seg, idx) => (
          <span
            key={idx}
            style={{
              color: seg.color,
              fontWeight: seg.bold ? 700 : undefined,
              opacity: seg.dim ? 0.65 : undefined,
              fontStyle: seg.italic ? 'italic' : undefined,
              textDecoration: seg.underline ? 'underline' : undefined,
            }}
          >
            {seg.text}
          </span>
        ))}
      </pre>
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium hover:underline"
          style={{ color: 'var(--dp-accent)' }}
        >
          {expanded ? (
            <>
              <ChevronUp className="w-3 h-3" />
              <span>收起长输出（共 {lines.length} 行）</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3 h-3" />
              <span>展开剩余 {lines.length - MAX_COLLAPSED_LINES} 行输出</span>
            </>
          )}
        </button>
      )}
    </div>
  );
};

interface NotebookCellOutputProps {
  outputs: NotebookOutput[];
  parentSlashPath: string;
  assetBaseUrl: string;
  onZoomImage?: (dataUrl: string) => void;
}

function getMimeString(data: Record<string, unknown>, mime: string): string | null {
  const raw = data[mime];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return joinIpynbLines(raw);
  return null;
}

function stripLatexDelimiters(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('$$') && t.endsWith('$$') && t.length > 4) {
    return t.slice(2, -2).trim();
  }
  if (t.startsWith('$') && t.endsWith('$') && t.length > 2) {
    return t.slice(1, -1).trim();
  }
  if (t.startsWith('\\[') && t.endsWith('\\]') && t.length > 4) {
    return t.slice(2, -2).trim();
  }
  return t;
}

export const NotebookCellOutput: React.FC<NotebookCellOutputProps> = ({
  outputs,
  parentSlashPath,
  assetBaseUrl,
  onZoomImage,
}) => {
  if (!outputs || outputs.length === 0) return null;

  return (
    <div
      data-nb-cell-outputs="true"
      className="space-y-2 text-xs select-text"
    >
      {outputs.map((out, idx) => {
        if (out.output_type === 'stream') {
          const text = joinIpynbLines(out.text);
          if (!text) return null;
          const isErr = out.name === 'stderr';
          return (
            <div
              key={idx}
              data-nb-output-type={`stream-${out.name}`}
              className={`rounded-lg px-3 py-2 border ${
                isErr
                  ? 'bg-rose-500/8 border-rose-500/25 text-rose-700 dark:text-rose-300'
                  : ''
              }`}
              style={
                isErr
                  ? undefined
                  : {
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border)',
                      color: 'var(--dp-text)',
                    }
              }
            >
              <AnsiTextBlock text={text} />
            </div>
          );
        }

        if (out.output_type === 'error') {
          const tbText =
            out.traceback && out.traceback.length > 0
              ? out.traceback.join('\n')
              : `${out.ename}: ${out.evalue}`;
          return (
            <div
              key={idx}
              data-nb-output-type="error"
              className="rounded-lg px-3 py-2.5 border border-rose-500/40 bg-rose-500/10 text-rose-800 dark:text-rose-200"
            >
              <div className="font-mono font-bold text-[12px] mb-1 text-rose-600 dark:text-rose-300">
                {out.ename}
                {out.evalue ? `: ${out.evalue}` : ''}
              </div>
              <AnsiTextBlock text={tbText} className="text-[12px]" />
            </div>
          );
        }

        // Rich display_data / execute_result
        const data = out.data || {};
        const pngB64 = getMimeString(data, 'image/png');
        const jpegB64 = getMimeString(data, 'image/jpeg');
        const svgStr = getMimeString(data, 'image/svg+xml');
        const htmlStr = getMimeString(data, 'text/html');
        const latexStr = getMimeString(data, 'text/latex');
        const mdStr = getMimeString(data, 'text/markdown');
        const jsonVal = data['application/json'];
        const plainStr = getMimeString(data, 'text/plain');

        if (pngB64 || jpegB64) {
          const mime = pngB64 ? 'image/png' : 'image/jpeg';
          const cleanB64 = (pngB64 || jpegB64 || '').replace(/\s+/g, '');
          const dataUrl = cleanB64.startsWith('data:')
            ? cleanB64
            : `data:${mime};base64,${cleanB64}`;
          return (
            <div
              key={idx}
              data-nb-output-type="image"
              className="relative group inline-block max-w-full rounded-lg border p-2 bg-white"
              style={{ borderColor: 'var(--dp-border)' }}
            >
              <img
                src={dataUrl}
                alt={plainStr || 'Notebook Figure'}
                onClick={() => onZoomImage?.(dataUrl)}
                className="max-w-full h-auto block cursor-zoom-in rounded"
                style={{ maxHeight: '560px', objectFit: 'contain' }}
              />
              {onZoomImage && (
                <button
                  type="button"
                  onClick={() => onZoomImage(dataUrl)}
                  title="放大查看图像"
                  className="opacity-0 group-hover:opacity-100 absolute top-2.5 right-2.5 p-1.5 rounded-md bg-slate-900/75 text-white hover:bg-slate-900 transition"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          );
        }

        if (svgStr) {
          const safeSvg = sanitizeNotebookHtml(svgStr);
          return (
            <div
              key={idx}
              data-nb-output-type="svg"
              className="rounded-lg border p-2 bg-white overflow-x-auto"
              style={{ borderColor: 'var(--dp-border)' }}
              dangerouslySetInnerHTML={{ __html: safeSvg }}
            />
          );
        }

        if (htmlStr) {
          const safeHtml = sanitizeNotebookHtml(htmlStr);
          return (
            <div
              key={idx}
              data-nb-output-type="html"
              className="dp-nb-html-output rounded-lg border p-2.5 overflow-x-auto"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
              }}
              dangerouslySetInnerHTML={{ __html: safeHtml }}
            />
          );
        }

        if (latexStr) {
          let renderedLatex = '';
          try {
            renderedLatex = katex.renderToString(stripLatexDelimiters(latexStr), {
              displayMode: true,
              throwOnError: false,
              strict: false,
            });
          } catch {
            renderedLatex = '';
          }
          if (renderedLatex) {
            return (
              <div
                key={idx}
                data-nb-output-type="latex"
                className="rounded-lg border px-3 py-2 overflow-x-auto text-center"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border)',
                }}
                dangerouslySetInnerHTML={{ __html: renderedLatex }}
              />
            );
          }
        }

        if (mdStr) {
          const { html } = renderMarkdownToHtml(
            mdStr,
            parentSlashPath,
            assetBaseUrl
          );
          return (
            <div
              key={idx}
              data-nb-output-type="markdown"
              className="dp-markdown-body rounded-lg border px-3.5 py-2.5 text-sm"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
              }}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }

        if (jsonVal !== undefined) {
          const pretty =
            typeof jsonVal === 'string'
              ? jsonVal
              : JSON.stringify(jsonVal, null, 2);
          return (
            <div
              key={idx}
              data-nb-output-type="json"
              className="rounded-lg border px-3 py-2 overflow-x-auto"
              style={{
                backgroundColor: 'var(--dp-sidebar)',
                borderColor: 'var(--dp-border)',
              }}
            >
              <AnsiTextBlock text={pretty} />
            </div>
          );
        }

        if (plainStr !== null && plainStr !== '') {
          return (
            <div
              key={idx}
              data-nb-output-type="text"
              className="rounded-lg border px-3 py-2"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border)',
                color: 'var(--dp-text)',
              }}
            >
              <AnsiTextBlock text={plainStr} />
            </div>
          );
        }

        return null;
      })}
    </div>
  );
};
