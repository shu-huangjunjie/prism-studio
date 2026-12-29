import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  OfficePane,
  colIndexToExcelLetter,
  getOfficeCategory,
  supportsStructuredOffice,
} from './OfficePane';

const mockPreparePdf = vi.fn();
const mockReadStructured = vi.fn();
const mockOpenExternal = vi.fn();
const mockRevealInExplorer = vi.fn();

vi.mock('@/api/client', () => ({
  isTauriRuntime: () => true,
  inspectPath: vi.fn().mockResolvedValue(null),
  prepareOfficePdfPreview: (...args: unknown[]) => mockPreparePdf(...args),
  readOfficeStructuredPreview: (...args: unknown[]) => mockReadStructured(...args),
  openFileInSystem: (...args: unknown[]) => mockOpenExternal(...args),
  revealInExplorer: (...args: unknown[]) => mockRevealInExplorer(...args),
}));

vi.mock('@/components/PdfPane', () => ({
  PdfPane: ({
    filePath,
    sourceFilePath,
  }: {
    filePath: string;
    sourceFilePath?: string;
  }) => (
    <div data-testid="mock-pdf-pane" data-pdf-path={filePath} data-source-path={sourceFilePath}>
      Mock PDF Viewer: {filePath}
    </div>
  ),
}));

describe('OfficePane helpers', () => {
  it('classifies office categories and structured support accurately', () => {
    expect(getOfficeCategory('pptx')).toBe('presentation');
    expect(getOfficeCategory('dps')).toBe('presentation');
    expect(getOfficeCategory('odp')).toBe('presentation');
    expect(getOfficeCategory('docx')).toBe('document');
    expect(getOfficeCategory('wps')).toBe('document');
    expect(getOfficeCategory('rtf')).toBe('document');
    expect(getOfficeCategory('xlsx')).toBe('spreadsheet');
    expect(getOfficeCategory('et')).toBe('spreadsheet');
    expect(getOfficeCategory('ods')).toBe('spreadsheet');

    expect(supportsStructuredOffice('pptx')).toBe(true);
    expect(supportsStructuredOffice('docx')).toBe(true);
    expect(supportsStructuredOffice('xlsx')).toBe(true);
    expect(supportsStructuredOffice('rtf')).toBe(true);
    expect(supportsStructuredOffice('ppt')).toBe(false);
    expect(supportsStructuredOffice('doc')).toBe(false);
    expect(supportsStructuredOffice('xls')).toBe(false);
  });

  it('converts zero-based column indices to Excel letters', () => {
    expect(colIndexToExcelLetter(0)).toBe('A');
    expect(colIndexToExcelLetter(25)).toBe('Z');
    expect(colIndexToExcelLetter(26)).toBe('AA');
    expect(colIndexToExcelLetter(27)).toBe('AB');
  });
});

describe('OfficePane component', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders PowerPoint PPTX in high-fidelity PDF mode and switches to slide outline/notes', async () => {
    mockPreparePdf.mockResolvedValue({
      sourcePath: 'D:\\docs\\proposal.pptx',
      pdfPath: 'C:\\cache\\abc.pdf',
      pdfSlashPath: 'C:/cache/abc.pdf',
      pdfSizeBytes: 8_500_000,
      engine: 'Microsoft PowerPoint',
      fromCache: true,
      conversionMs: 0,
      category: 'presentation',
    });
    mockReadStructured.mockResolvedValue({
      sourcePath: 'D:\\docs\\proposal.pptx',
      extension: 'pptx',
      category: 'presentation',
      title: 'proposal',
      slides: [
        {
          index: 1,
          title: '开题报告核心创新点',
          paragraphs: ['多物理场神经算子建模'],
          tables: [],
          notes: '重点强调误差降低 42%',
          images: [],
        },
      ],
      blocks: [],
      sheets: [],
      warnings: [],
      truncated: false,
    });

    render(
      <OfficePane
        filePath="D:\docs\proposal.pptx"
        name="proposal.pptx"
        language="pptx"
        sizeBytes={210 * 1024 * 1024}
        assetBaseUrl="http://127.0.0.1:9999/fs/tok"
      />
    );

    const pdfViewer = await screen.findByTestId('mock-pdf-pane');
    expect(pdfViewer.getAttribute('data-pdf-path')).toBe('C:\\cache\\abc.pdf');
    expect(pdfViewer.getAttribute('data-source-path')).toBe('D:\\docs\\proposal.pptx');
    expect(screen.getByText(/Microsoft PowerPoint · 缓存秒开/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /大纲与备注/ }));

    expect(await screen.findByText('开题报告核心创新点')).toBeTruthy();
    expect(screen.getByText('多物理场神经算子建模')).toBeTruthy();
    expect(screen.getByText('重点强调误差降低 42%')).toBeTruthy();
  });

  it('auto-falls back to built-in offline preview when no local Office engine is installed', async () => {
    mockPreparePdf.mockRejectedValue(new Error('本机未检测到 Microsoft Office、WPS Office 或 LibreOffice'));
    mockReadStructured.mockResolvedValue({
      sourcePath: 'D:\\docs\\report.docx',
      extension: 'docx',
      category: 'document',
      title: 'report',
      slides: [],
      blocks: [
        { kind: 'heading', level: 1, text: '第一章 引言' },
        { kind: 'paragraph', text: '离线环境下依然可以直接阅读 Word 正文内容。' },
      ],
      sheets: [],
      warnings: [],
      truncated: false,
    });

    render(
      <OfficePane
        filePath="D:\docs\report.docx"
        name="report.docx"
        language="docx"
        assetBaseUrl="http://127.0.0.1:9999/fs/tok"
      />
    );

    expect(await screen.findByText('第一章 引言')).toBeTruthy();
    expect(
      screen.getByText('离线环境下依然可以直接阅读 Word 正文内容。')
    ).toBeTruthy();
    expect(screen.getByText(/已自动切换至内置离线结构预览/)).toBeTruthy();
  });

  it('opens Excel XLSX directly in interactive multi-sheet grid and supports filtering & PDF toggle', async () => {
    mockReadStructured.mockResolvedValue({
      sourcePath: 'D:\\docs\\metrics.xlsx',
      extension: 'xlsx',
      category: 'spreadsheet',
      title: 'metrics',
      slides: [],
      blocks: [],
      sheets: [
        {
          name: '汇总',
          totalRows: 2,
          totalCols: 2,
          rows: [
            ['模型', 'MSE'],
            ['FNO', '0.0012'],
          ],
          truncated: false,
        },
        {
          name: '消融实验',
          totalRows: 1,
          totalCols: 2,
          rows: [['对照组', '0.0045']],
          truncated: false,
        },
      ],
      warnings: [],
      truncated: false,
    });
    mockPreparePdf.mockResolvedValue({
      sourcePath: 'D:\\docs\\metrics.xlsx',
      pdfPath: 'C:\\cache\\xl.pdf',
      pdfSlashPath: 'C:/cache/xl.pdf',
      pdfSizeBytes: 120_000,
      engine: 'Microsoft Excel',
      fromCache: false,
      conversionMs: 1800,
      category: 'spreadsheet',
    });

    render(
      <OfficePane
        filePath="D:\docs\metrics.xlsx"
        name="metrics.xlsx"
        language="xlsx"
        assetBaseUrl="http://127.0.0.1:9999/fs/tok"
      />
    );

    expect(await screen.findByText('FNO')).toBeTruthy();
    expect(mockPreparePdf).not.toHaveBeenCalled();

    // Switch worksheet tab
    fireEvent.click(screen.getByRole('button', { name: /消融实验/ }));
    expect(await screen.findByText('对照组')).toBeTruthy();

    // Switch to High-Fidelity PDF view on demand
    fireEvent.click(screen.getByRole('button', { name: /高清版式/ }));
    await waitFor(() => {
      expect(mockPreparePdf).toHaveBeenCalledWith('D:\\docs\\metrics.xlsx', false);
    });
    expect(await screen.findByTestId('mock-pdf-pane')).toBeTruthy();
  });
});
