import { describe, expect, it } from 'vitest';
import {
  appendNotebookOutput,
  applyCarriageReturns,
  createBlankNotebook,
  exportNotebookToMarkdown,
  exportNotebookToPythonScript,
  extractNotebookOutline,
  parseAnsiSegments,
  parseNotebookJson,
  sanitizeNotebookHtml,
  serializeNotebookJson,
} from './notebookUtils';

describe('notebookUtils', () => {
  it('round-trips nbformat 4.5 .ipynb JSON while preserving metadata and rich outputs', () => {
    const raw = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' },
        custom_meta: { lab: 'MHD' },
      },
      cells: [
        {
          id: 'md-1',
          cell_type: 'markdown',
          metadata: { collapsed: false },
          source: ['# 实验记录\n', '公式：$F = J \\times B$'],
        },
        {
          id: 'code-1',
          cell_type: 'code',
          execution_count: 3,
          metadata: {},
          source: ['import numpy as np\n', 'x = np.arange(3)\n', 'x'],
          outputs: [
            { output_type: 'stream', name: 'stdout', text: ['ready\n'] },
            {
              output_type: 'execute_result',
              execution_count: 3,
              data: { 'text/plain': ['array([0, 1, 2])'] },
              metadata: {},
            },
          ],
        },
      ],
    });

    const parsed = parseNotebookJson(raw);
    expect(parsed.cells).toHaveLength(2);
    expect(parsed.cells[0].cell_type).toBe('markdown');
    expect(parsed.cells[0].source).toBe('# 实验记录\n公式：$F = J \\times B$');
    expect(parsed.cells[1].execution_count).toBe(3);
    expect(parsed.cells[1].outputs).toHaveLength(2);

    const serialized = serializeNotebookJson(parsed);
    const reparsed = JSON.parse(serialized);
    expect(reparsed.metadata.custom_meta).toEqual({ lab: 'MHD' });
    expect(reparsed.cells[1].source).toEqual([
      'import numpy as np\n',
      'x = np.arange(3)\n',
      'x',
    ]);
    expect(reparsed.cells[1].outputs[0].text).toEqual(['ready\n']);
  });

  it('coalesces stream outputs and applies carriage returns for progress bars', () => {
    expect(applyCarriageReturns('step 1/3\rstep 2/3\rstep 3/3')).toBe('step 3/3');

    let outputs = appendNotebookOutput([], {
      output_type: 'stream',
      name: 'stdout',
      text: 'epoch 1: 10%\r',
    });
    outputs = appendNotebookOutput(outputs, {
      output_type: 'stream',
      name: 'stdout',
      text: 'epoch 1: 100%\n',
    });
    expect(outputs).toHaveLength(1);
    expect(outputs[0].output_type).toBe('stream');
    if (outputs[0].output_type === 'stream') {
      expect(outputs[0].text).toBe('epoch 1: 100%\n');
    }
  });

  it('parses ANSI SGR sequences into safe styled segments and sanitizes HTML outputs', () => {
    const segs = parseAnsiSegments('\x1b[1;31mValueError\x1b[0m: bad shape');
    expect(segs).toEqual([
      { text: 'ValueError', bold: true, color: '#dc2626' },
      { text: ': bad shape' },
    ]);

    const dirtyHtml =
      '<table onclick="alert(1)"><tr><td>42</td></tr></table><script>evil()</script><a href="javascript:bad()">x</a>';
    const clean = sanitizeNotebookHtml(dirtyHtml);
    expect(clean).toContain('<td>42</td>');
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('onclick=');
    expect(clean).not.toContain('javascript:');
  });

  it('extracts Markdown headings and Python symbols for OutlineToc and exports to .py / .md', () => {
    const nb = createBlankNotebook('class Solver:\n    pass\n\ndef run_case():\n    return 1');
    nb.cells.unshift({
      id: 'intro-md',
      cell_type: 'markdown',
      source: '# 第一章\n## 数据加载',
      execution_count: null,
      outputs: [],
      metadata: {},
    });

    const outline = extractNotebookOutline(nb.cells);
    expect(outline.map((h) => h.text)).toEqual([
      '第一章',
      '数据加载',
      'Solver',
      'run_case()',
    ]);

    const py = exportNotebookToPythonScript(nb);
    expect(py).toContain('# %% [markdown]');
    expect(py).toContain('# # 第一章');
    expect(py).toContain('# %%\nclass Solver:');

    const md = exportNotebookToMarkdown(nb);
    expect(md).toContain('# 第一章');
    expect(md).toContain('```python\nclass Solver:');
  });
});
