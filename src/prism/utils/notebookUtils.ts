import type {
  HeadingItem,
  NotebookCell,
  NotebookCellType,
  NotebookDocument,
  NotebookOutput,
} from '@/types';

let cellSeq = 0;

export function generateCellId(): string {
  cellSeq += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `cell-${rand}-${cellSeq}`;
}

export function createNotebookCell(
  cellType: NotebookCellType = 'code',
  source = ''
): NotebookCell {
  return {
    id: generateCellId(),
    cell_type: cellType,
    source,
    execution_count: null,
    outputs: [],
    metadata: {},
  };
}

export function createBlankNotebook(initialCode = ''): NotebookDocument {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: 'Python 3 (PrismStudio)',
        language: 'python',
        name: 'python3',
      },
      language_info: {
        name: 'python',
        file_extension: '.py',
        mimetype: 'text/x-python',
      },
    },
    cells: [createNotebookCell('code', initialCode)],
  };
}

export function joinIpynbLines(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((line) => (typeof line === 'string' ? line : String(line ?? ''))).join('');
  }
  return '';
}

export function splitIpynbLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  const lines = parts.map((line, idx) =>
    idx < parts.length - 1 ? `${line}\n` : line
  );
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function normalizeOutput(raw: unknown): NotebookOutput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const outputType = obj.output_type;
  if (outputType === 'stream') {
    const name = obj.name === 'stderr' ? 'stderr' : 'stdout';
    return {
      output_type: 'stream',
      name,
      text: joinIpynbLines(obj.text),
    };
  }
  if (outputType === 'execute_result' || outputType === 'display_data') {
    const rawData =
      obj.data && typeof obj.data === 'object'
        ? (obj.data as Record<string, unknown>)
        : {};
    const normalizedData: Record<string, unknown> = {};
    for (const [mime, value] of Object.entries(rawData)) {
      if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        normalizedData[mime] = value.join('');
      } else {
        normalizedData[mime] = value;
      }
    }
    return {
      output_type: outputType,
      execution_count:
        typeof obj.execution_count === 'number' ? obj.execution_count : null,
      data: normalizedData,
      metadata:
        obj.metadata && typeof obj.metadata === 'object'
          ? (obj.metadata as Record<string, unknown>)
          : {},
    };
  }
  if (outputType === 'error') {
    const tb = Array.isArray(obj.traceback)
      ? obj.traceback.map((t) => String(t ?? ''))
      : [];
    return {
      output_type: 'error',
      ename: typeof obj.ename === 'string' ? obj.ename : 'Error',
      evalue: typeof obj.evalue === 'string' ? obj.evalue : '',
      traceback: tb,
    };
  }
  return null;
}

export function parseNotebookJson(rawText: string): NotebookDocument {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return createBlankNotebook();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`无法解析 .ipynb 文件（JSON 格式损坏）：${String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('无效的 Jupyter Notebook 文件结构');
  }

  const root = parsed as Record<string, unknown>;
  const rawCells = Array.isArray(root.cells) ? root.cells : [];
  const seenIds = new Set<string>();
  const cells: NotebookCell[] = rawCells.map((entry) => {
    const c = (entry && typeof entry === 'object'
      ? entry
      : {}) as Record<string, unknown>;
    const rawType = c.cell_type;
    const cellType: NotebookCellType =
      rawType === 'markdown' || rawType === 'raw' ? rawType : 'code';

    let id =
      typeof c.id === 'string' && c.id.trim()
        ? c.id.trim()
        : generateCellId();
    while (seenIds.has(id)) {
      id = generateCellId();
    }
    seenIds.add(id);

    const rawOutputs =
      cellType === 'code' && Array.isArray(c.outputs) ? c.outputs : [];
    const outputs: NotebookOutput[] = [];
    for (const o of rawOutputs) {
      const norm = normalizeOutput(o);
      if (norm) outputs.push(norm);
    }

    return {
      id,
      cell_type: cellType,
      source: joinIpynbLines(c.source),
      execution_count:
        cellType === 'code' && typeof c.execution_count === 'number'
          ? c.execution_count
          : null,
      outputs,
      metadata:
        c.metadata && typeof c.metadata === 'object'
          ? (c.metadata as Record<string, unknown>)
          : {},
    };
  });

  if (cells.length === 0) {
    cells.push(createNotebookCell('code', ''));
  }

  return {
    nbformat: typeof root.nbformat === 'number' ? root.nbformat : 4,
    nbformat_minor:
      typeof root.nbformat_minor === 'number' ? root.nbformat_minor : 5,
    metadata:
      root.metadata && typeof root.metadata === 'object'
        ? (root.metadata as Record<string, unknown>)
        : createBlankNotebook().metadata,
    cells,
  };
}

function serializeOutputForIpynb(out: NotebookOutput): Record<string, unknown> {
  if (out.output_type === 'stream') {
    const text = joinIpynbLines(out.text);
    return {
      output_type: 'stream',
      name: out.name,
      text: splitIpynbLines(text),
    };
  }
  if (out.output_type === 'error') {
    return {
      output_type: 'error',
      ename: out.ename,
      evalue: out.evalue,
      traceback: out.traceback,
    };
  }
  const serializedData: Record<string, unknown> = {};
  for (const [mime, val] of Object.entries(out.data || {})) {
    if (
      typeof val === 'string' &&
      !mime.startsWith('image/') &&
      val.includes('\n')
    ) {
      serializedData[mime] = splitIpynbLines(val);
    } else {
      serializedData[mime] = val;
    }
  }
  if (out.output_type === 'execute_result') {
    return {
      output_type: 'execute_result',
      execution_count: out.execution_count ?? null,
      data: serializedData,
      metadata: out.metadata || {},
    };
  }
  return {
    output_type: 'display_data',
    data: serializedData,
    metadata: out.metadata || {},
  };
}

export function serializeNotebookJson(doc: NotebookDocument): string {
  const nbformat = doc.nbformat || 4;
  const nbformatMinor = Math.max(doc.nbformat_minor || 5, 5);
  const payload = {
    cells: doc.cells.map((cell) => {
      if (cell.cell_type === 'code') {
        return {
          cell_type: 'code',
          execution_count: cell.execution_count,
          id: cell.id,
          metadata: cell.metadata || {},
          outputs: cell.outputs.map(serializeOutputForIpynb),
          source: splitIpynbLines(cell.source),
        };
      }
      return {
        cell_type: cell.cell_type,
        id: cell.id,
        metadata: cell.metadata || {},
        source: splitIpynbLines(cell.source),
      };
    }),
    metadata: doc.metadata || {},
    nbformat,
    nbformat_minor: nbformatMinor,
  };
  return `${JSON.stringify(payload, null, 1)}\n`;
}

/**
 * Applies terminal `\r` (carriage return) semantics per line so progress bars like `tqdm`
 * overwrite the current line cleanly instead of flooding cell output.
 */
export function applyCarriageReturns(text: string): string {
  if (!text.includes('\r')) return text;
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  return lines
    .map((line, lineIdx) => {
      if (!line.includes('\r')) return line;
      const isLastLine = lineIdx === lines.length - 1;
      const trailingCr = isLastLine && line.endsWith('\r');
      const parts = line.split('\r');
      let visible = '';
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i].length > 0 || i === 0) {
          visible = parts[i];
          break;
        }
      }
      return trailingCr ? `${visible}\r` : visible;
    })
    .join('\n');
}

/**
 * Coalesces consecutive stream outputs of the same stream (`stdout` or `stderr`) and applies
 * carriage-return updates cleanly.
 */
export function appendNotebookOutput(
  existing: NotebookOutput[],
  incoming: NotebookOutput
): NotebookOutput[] {
  if (incoming.output_type === 'stream') {
    const incomingText = joinIpynbLines(incoming.text);
    const last = existing[existing.length - 1];
    if (
      last &&
      last.output_type === 'stream' &&
      last.name === incoming.name
    ) {
      const merged = applyCarriageReturns(
        `${joinIpynbLines(last.text)}${incomingText}`
      );
      const copy = existing.slice();
      copy[copy.length - 1] = {
        ...last,
        text: merged,
      };
      return copy;
    }
    return [
      ...existing,
      {
        output_type: 'stream',
        name: incoming.name,
        text: applyCarriageReturns(incomingText),
      },
    ];
  }
  return [...existing, incoming];
}

export interface AnsiSegment {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const ANSI_FG_COLORS: Record<number, string> = {
  30: '#334155',
  31: '#dc2626',
  32: '#16a34a',
  33: '#ca8a04',
  34: '#2563eb',
  35: '#9333ea',
  36: '#0891b2',
  37: '#64748b',
  90: '#64748b',
  91: '#ef4444',
  92: '#22c55e',
  93: '#eab308',
  94: '#3b82f6',
  95: '#a855f7',
  96: '#06b6d4',
  97: '#cbd5e1',
};

/**
 * Parses ANSI SGR escape sequences (common in Python tracebacks, pytest, tqdm, rich) into safe
 * React-renderable styled text segments.
 */
export function parseAnsiSegments(input: string): AnsiSegment[] {
  const re = /\x1b\[([0-9;]*)m/g;
  const segments: AnsiSegment[] = [];
  let lastIndex = 0;
  let state: Omit<AnsiSegment, 'text'> = {};

  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: input.slice(lastIndex, match.index), ...state });
    }
    const codes = (match[1] || '0')
      .split(';')
      .map((s) => Number(s || '0'));
    for (const code of codes) {
      if (code === 0) {
        state = {};
      } else if (code === 1) {
        state = { ...state, bold: true };
      } else if (code === 2) {
        state = { ...state, dim: true };
      } else if (code === 3) {
        state = { ...state, italic: true };
      } else if (code === 4) {
        state = { ...state, underline: true };
      } else if (code === 22) {
        state = { ...state, bold: false, dim: false };
      } else if (code === 39) {
        const next = { ...state };
        delete next.color;
        state = next;
      } else if (ANSI_FG_COLORS[code]) {
        state = { ...state, color: ANSI_FG_COLORS[code] };
      }
    }
    lastIndex = re.lastIndex;
  }

  if (lastIndex < input.length) {
    segments.push({ text: input.slice(lastIndex), ...state });
  }
  return segments;
}

/**
 * Strips executable scripts/event handlers from rich HTML outputs (such as Pandas DataFrame
 * `_repr_html_()`) while preserving clean table markup and harmless CSS styling.
 */
export function sanitizeNotebookHtml(rawHtml: string): string {
  return rawHtml
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, '');
}

/**
 * Extracts navigable Outline items (Markdown headings and top-level Python classes/functions)
 * across all cells of a Notebook for PrismStudio's right-side OutlineToc panel.
 */
export function extractNotebookOutline(cells: NotebookCell[]): HeadingItem[] {
  const items: HeadingItem[] = [];
  for (let idx = 0; idx < cells.length; idx += 1) {
    const cell = cells[idx];
    const lines = cell.source.replace(/\r\n/g, '\n').split('\n');
    if (cell.cell_type === 'markdown') {
      for (const line of lines) {
        const m = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
        if (m) {
          items.push({
            id: `nb-cell::${cell.id}`,
            text: m[2].trim(),
            level: m[1].length,
            line: idx + 1,
            symbolKind: 'heading',
          });
        }
      }
    } else if (cell.cell_type === 'code') {
      for (const line of lines) {
        const cls = line.match(/^\s*class\s+([A-Za-z_]\w*)/);
        if (cls) {
          items.push({
            id: `nb-cell::${cell.id}`,
            text: cls[1],
            level: 2,
            line: idx + 1,
            symbolKind: 'class',
          });
          continue;
        }
        const fn = line.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
        if (fn) {
          items.push({
            id: `nb-cell::${cell.id}`,
            text: `${fn[1]}()`,
            level: 3,
            line: idx + 1,
            symbolKind: 'function',
          });
        }
      }
    }
  }
  return items;
}

export function exportNotebookToPythonScript(doc: NotebookDocument): string {
  const chunks: string[] = [];
  for (const cell of doc.cells) {
    if (cell.cell_type === 'markdown') {
      const commented = cell.source
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => (line.trim() ? `# ${line}` : '#'))
        .join('\n');
      chunks.push(`# %% [markdown]\n${commented}`);
    } else if (cell.cell_type === 'code') {
      chunks.push(`# %%\n${cell.source.replace(/\r\n/g, '\n')}`);
    }
  }
  return `${chunks.join('\n\n')}\n`;
}

export function exportNotebookToMarkdown(doc: NotebookDocument): string {
  const chunks: string[] = [];
  for (const cell of doc.cells) {
    if (cell.cell_type === 'markdown') {
      if (cell.source.trim()) chunks.push(cell.source.trim());
    } else if (cell.cell_type === 'code') {
      chunks.push(`\`\`\`python\n${cell.source.replace(/\r\n/g, '\n')}\n\`\`\``);
      const textOut: string[] = [];
      for (const out of cell.outputs) {
        if (out.output_type === 'stream') {
          textOut.push(joinIpynbLines(out.text).trimEnd());
        } else if (out.output_type === 'error') {
          textOut.push(`${out.ename}: ${out.evalue}`);
        } else if (typeof out.data?.['text/plain'] === 'string') {
          textOut.push(String(out.data['text/plain']).trimEnd());
        }
      }
      if (textOut.length > 0) {
        chunks.push(`> 输出：\n>\n> \`\`\`text\n> ${textOut.join('\n').replace(/\n/g, '\n> ')}\n> \`\`\``);
      }
    }
  }
  return `${chunks.join('\n\n')}\n`;
}
