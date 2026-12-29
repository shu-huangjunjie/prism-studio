import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  BarChart3,
  Check,
  Code2,
  Download,
  ExternalLink,
  LineChart,
  Loader2,
  RefreshCw,
  Search,
  Table2,
  X,
} from 'lucide-react';
import {
  isTauriRuntime,
  openFileInSystem,
  pickSaveDocument,
  readMarkdownDocument,
  saveTextDocument,
} from '@/api/client';
import { FileBadge } from '@/components/FileBadge';
import { useExternalFileWatch } from '@/hooks/useExternalFileWatch';

const MAX_DISPLAY_ROWS = 2000;
const SERIES_COLORS = ['#2563eb', '#10b981', '#f59e0b', '#ec4899'];

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export function parseDelimitedText(text: string, delimiter: ',' | '\t'): ParsedTable {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
    } else if (ch === '"') {
      inQuotes = true;
      i += 1;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      field = '';
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
      }
      row = [];
      i += 1;
    } else {
      field += ch;
      i += 1;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((c) => c.length > 0)) {
      rows.push(row);
    }
  }

  if (rows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, truncated: false };
  }

  const headers = rows[0].map((h, idx) => h || `Col_${idx + 1}`);
  const body = rows.slice(1);
  const colCount = headers.length;
  const truncated = body.length > MAX_DISPLAY_ROWS;
  const normalized = body.slice(0, MAX_DISPLAY_ROWS).map((r) => {
    if (r.length === colCount) return r;
    const out = r.slice(0, colCount);
    while (out.length < colCount) out.push('');
    return out;
  });

  return {
    headers,
    rows: normalized,
    totalRows: body.length,
    truncated,
  };
}

function parseFiniteNum(v: string): number | null {
  if (!v) return null;
  const n = Number(v.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

export interface CsvPreviewPaneProps {
  filePath: string;
  name: string;
  isActive?: boolean;
  externalCheckTick?: number;
  onSwitchToCodeEditor: () => void;
}

export const CsvPreviewPane: React.FC<CsvPreviewPaneProps> = ({
  filePath,
  name,
  isActive = true,
  externalCheckTick = 0,
  onSwitchToCodeEditor,
}) => {
  const isTsv = name.toLowerCase().endsWith('.tsv');
  const [rawText, setRawText] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [subView, setSubView] = useState<'table' | 'chart'>('table');
  const [query, setQuery] = useState('');
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  // Chart settings
  const [chartType, setChartType] = useState<'line' | 'scatter' | 'bar'>('line');
  const [xCol, setXCol] = useState<number>(-1); // -1 = row index
  const [yCols, setYCols] = useState<number[]>([]);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const loadCsv = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const doc = await readMarkdownDocument(filePath);
        setRawText(doc.content || '');
        setError(null);
        if (silent) {
          setCopiedNotice('数据已同步更新');
          window.setTimeout(() => setCopiedNotice(null), 2000);
        }
      } catch (err) {
        if (!silent) {
          setError(String(err));
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [filePath]
  );

  useEffect(() => {
    void loadCsv(false);
  }, [loadCsv]);

  useExternalFileWatch({
    filePath,
    enabled: true,
    isActive,
    externalCheckTick,
    allowEmpty: true,
    onExternalChange: () => {
      void loadCsv(true);
    },
  });

  const table = useMemo(
    () => parseDelimitedText(rawText, isTsv ? '\t' : ','),
    [isTsv, rawText]
  );

  // Detect numeric columns automatically
  const numericCols = useMemo(() => {
    const out: number[] = [];
    const sample = table.rows.slice(0, 60);
    if (sample.length === 0) return out;
    for (let c = 0; c < table.headers.length; c++) {
      let valid = 0;
      let nonEmpty = 0;
      for (const r of sample) {
        if (r[c]) {
          nonEmpty += 1;
          if (parseFiniteNum(r[c]) !== null) valid += 1;
        }
      }
      if (nonEmpty > 0 && valid / nonEmpty >= 0.7) {
        out.push(c);
      }
    }
    return out;
  }, [table]);

  useEffect(() => {
    if (numericCols.length === 0) {
      setXCol(-1);
      setYCols([]);
      return;
    }
    if (numericCols.length >= 2) {
      setXCol(numericCols[0]);
      setYCols(numericCols.slice(1, 3));
    } else {
      setXCol(-1);
      setYCols([numericCols[0]]);
    }
  }, [numericCols]);

  const filteredSortedRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = table.rows.map((cells, idx) => ({ idx, cells }));
    if (q) {
      list = list.filter((item) =>
        item.cells.some((c) => c.toLowerCase().includes(q))
      );
    }
    if (sortCol !== null) {
      list = [...list].sort((a, b) => {
        const av = a.cells[sortCol] ?? '';
        const bv = b.cells[sortCol] ?? '';
        const an = parseFiniteNum(av);
        const bn = parseFiniteNum(bv);
        const cmp =
          an !== null && bn !== null ? an - bn : av.localeCompare(bv, 'zh-CN');
        return sortAsc ? cmp : -cmp;
      });
    }
    return list;
  }, [query, sortAsc, sortCol, table.rows]);

  const chartData = useMemo(() => {
    if (yCols.length === 0 || table.rows.length === 0) return null;
    const maxPts = 500;
    const stride = Math.max(1, Math.floor(table.rows.length / maxPts));
    const series = yCols.map((colIdx, sIdx) => {
      const pts: Array<{ x: number; y: number }> = [];
      let sum = 0;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < table.rows.length; i += stride) {
        const r = table.rows[i];
        const yv = parseFiniteNum(r[colIdx]);
        if (yv === null) continue;
        const xv = xCol >= 0 ? parseFiniteNum(r[xCol]) : i + 1;
        if (xv === null) continue;
        pts.push({ x: xv, y: yv });
        sum += yv;
        if (yv < minY) minY = yv;
        if (yv > maxY) maxY = yv;
      }
      return {
        colIdx,
        name: table.headers[colIdx] || `Col_${colIdx + 1}`,
        color: SERIES_COLORS[sIdx % SERIES_COLORS.length],
        pts,
        min: Number.isFinite(minY) ? minY : 0,
        max: Number.isFinite(maxY) ? maxY : 0,
        mean: pts.length > 0 ? sum / pts.length : 0,
      };
    });

    const allPts = series.flatMap((s) => s.pts);
    if (allPts.length === 0) return null;
    let xMin = Infinity;
    let xMax = -Infinity;
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const p of allPts) {
      if (p.x < xMin) xMin = p.x;
      if (p.x > xMax) xMax = p.x;
      if (p.y < yMin) yMin = p.y;
      if (p.y > yMax) yMax = p.y;
    }
    if (xMin === xMax) {
      xMin -= 1;
      xMax += 1;
    }
    if (yMin === yMax) {
      yMin -= 1;
      yMax += 1;
    }
    const yPad = (yMax - yMin) * 0.08;
    return {
      series,
      xMin,
      xMax,
      yMin: yMin - yPad,
      yMax: yMax + yPad,
    };
  }, [table.headers, table.rows, xCol, yCols]);

  const handleExportSvg = async () => {
    if (!svgRef.current) return;
    const xml = new XMLSerializer().serializeToString(svgRef.current);
    const norm = filePath.replace(/\//g, '\\');
    const idx = norm.lastIndexOf('\\');
    const dir = idx > 0 ? norm.slice(0, idx) : '';
    const stem = name.replace(/\.[^.]+$/, '');
    if (isTauriRuntime()) {
      const target = await pickSaveDocument(dir, `${stem}_chart.svg`);
      if (!target) return;
      await saveTextDocument(target, xml);
      setCopiedNotice('已导出 SVG 矢量图表');
      window.setTimeout(() => setCopiedNotice(null), 2000);
    }
  };

  const toggleYCol = (col: number) => {
    setYCols((prev) => {
      if (prev.includes(col)) {
        return prev.length > 1 ? prev.filter((c) => c !== col) : prev;
      }
      return [...prev, col].slice(0, 4);
    });
  };

  return (
    <div
      data-csv-pane="true"
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--dp-surface)' }}
    >
      {/* Top Bar */}
      <div
        className="min-h-9 px-3 py-1 border-b flex flex-wrap items-center justify-between gap-2 text-xs shrink-0 select-none"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
          color: 'var(--dp-text-secondary)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <FileBadge kind="code" language="csv" name={name} />
          <span className="font-semibold truncate" style={{ color: 'var(--dp-text)' }}>
            {name}
          </span>
          <span className="text-[11px] font-mono opacity-70 shrink-0">
            {table.totalRows.toLocaleString()} 行 × {table.headers.length} 列
          </span>
        </div>

        {/* Mode Switcher */}
        <div
          className="flex items-center p-0.5 rounded-lg border shrink-0"
          style={{
            backgroundColor: 'var(--dp-surface)',
            borderColor: 'var(--dp-border-strong)',
          }}
        >
          <button
            type="button"
            onClick={() => setSubView('table')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold transition ${
              subView === 'table'
                ? 'bg-teal-600 text-white'
                : 'hover:bg-black/5 dark:hover:bg-white/10'
            }`}
          >
            <Table2 className="w-3 h-3" />
            <span>数据表格</span>
          </button>
          <button
            type="button"
            onClick={() => setSubView('chart')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold transition ${
              subView === 'chart'
                ? 'bg-blue-600 text-white'
                : 'hover:bg-black/5 dark:hover:bg-white/10'
            }`}
          >
            <LineChart className="w-3 h-3" />
            <span>快速绘图</span>
          </button>
          <button
            type="button"
            onClick={onSwitchToCodeEditor}
            className="flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium hover:bg-black/5 dark:hover:bg-white/10 transition"
          >
            <Code2 className="w-3 h-3" />
            <span>源码编辑</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {copiedNotice && (
            <span className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
              <Check className="w-3 h-3" />
              {copiedNotice}
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadCsv()}
            title="重新读取最新数据"
            className="p-1 rounded border hover:opacity-85"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {isTauriRuntime() && (
            <button
              type="button"
              onClick={() => void openFileInSystem(filePath)}
              title="在 Excel / 默认程序中打开"
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-700 text-white font-semibold"
            >
              <ExternalLink className="w-3 h-3" />
              <span className="hidden sm:inline">Excel 打开</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Area */}
      {loading ? (
        <div
          className="flex-1 flex items-center justify-center gap-2 text-xs"
          style={{ color: 'var(--dp-text-muted)' }}
        >
          <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
          <span>正在解析数据表格...</span>
        </div>
      ) : error ? (
        <div className="p-6 text-xs text-rose-500">读取失败：{error}</div>
      ) : subView === 'table' ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div
            className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-xs shrink-0"
            style={{ borderColor: 'var(--dp-border)' }}
          >
            <span style={{ color: 'var(--dp-text-muted)' }}>
              {table.truncated
                ? `展示前 ${MAX_DISPLAY_ROWS.toLocaleString()} / 共 ${table.totalRows.toLocaleString()} 行`
                : `共 ${filteredSortedRows.length.toLocaleString()} 行`}
              （点击表头排序，点击单元格复制）
            </span>
            <div
              className="flex items-center gap-1.5 px-2 py-1 rounded-lg border"
              style={{
                backgroundColor: 'var(--dp-sidebar)',
                borderColor: 'var(--dp-border-strong)',
              }}
            >
              <Search className="w-3 h-3 opacity-60" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选数据行..."
                className="w-40 bg-transparent outline-none text-[11.5px]"
                style={{ color: 'var(--dp-text)' }}
              />
              {query && (
                <button type="button" onClick={() => setQuery('')}>
                  <X className="w-3 h-3 opacity-60" />
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-auto">
            <table className="border-collapse text-xs w-max min-w-full">
              <thead className="sticky top-0 z-10">
                <tr
                  style={{
                    backgroundColor: 'var(--dp-sidebar)',
                    color: 'var(--dp-text)',
                  }}
                >
                  <th
                    className="sticky left-0 z-20 px-2.5 py-1.5 text-center font-mono text-[10.5px] border-b border-r w-12"
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border)',
                      color: 'var(--dp-text-muted)',
                    }}
                  >
                    #
                  </th>
                  {table.headers.map((h, cIdx) => (
                    <th
                      key={`${h}-${cIdx}`}
                      onClick={() => {
                        if (sortCol === cIdx) setSortAsc((v) => !v);
                        else {
                          setSortCol(cIdx);
                          setSortAsc(true);
                        }
                      }}
                      className="px-2.5 py-1.5 text-left font-semibold border-b border-r cursor-pointer hover:bg-blue-500/10 whitespace-nowrap"
                      style={{ borderColor: 'var(--dp-border)' }}
                    >
                      <span className="inline-flex items-center gap-1">
                        <span>{h}</span>
                        <ArrowUpDown className="w-3 h-3 opacity-45" />
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filteredSortedRows.map(({ idx, cells }) => (
                  <tr
                    key={idx}
                    className="hover:bg-blue-500/5 transition-colors"
                  >
                    <td
                      className="sticky left-0 px-2.5 py-1 text-center font-mono text-[10.5px] border-b border-r"
                      style={{
                        backgroundColor: 'var(--dp-sidebar)',
                        borderColor: 'var(--dp-border)',
                        color: 'var(--dp-text-muted)',
                      }}
                    >
                      {idx + 1}
                    </td>
                    {cells.map((val, cIdx) => (
                      <td
                        key={cIdx}
                        onClick={() => {
                          if (!val) return;
                          void navigator.clipboard?.writeText(val);
                          setCopiedNotice(`已复制: ${val.slice(0, 18)}`);
                          window.setTimeout(() => setCopiedNotice(null), 1300);
                        }}
                        className="px-2.5 py-1 border-b border-r font-mono text-[11.5px] max-w-[300px] truncate cursor-pointer"
                        style={{
                          borderColor: 'var(--dp-border)',
                          color: 'var(--dp-text)',
                        }}
                      >
                        {val}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        /* Chart Quick View */
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
          {numericCols.length === 0 ? (
            <div
              className="p-10 text-center text-xs"
              style={{ color: 'var(--dp-text-muted)' }}
            >
              当前表格未检测到数值列，暂无法绘制曲线图。
            </div>
          ) : (
            <div className="max-w-5xl mx-auto space-y-4">
              {/* Chart Controls */}
              <div
                className="rounded-xl border p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                style={{
                  backgroundColor: 'var(--dp-sidebar)',
                  borderColor: 'var(--dp-border)',
                }}
              >
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5">
                    <span className="font-semibold">X 轴：</span>
                    <select
                      value={xCol}
                      onChange={(e) => setXCol(Number(e.target.value))}
                      className="px-2 py-1 rounded-lg border text-xs outline-none"
                      style={{
                        backgroundColor: 'var(--dp-surface)',
                        borderColor: 'var(--dp-border-strong)',
                        color: 'var(--dp-text)',
                      }}
                    >
                      <option value={-1}>行号 (Index)</option>
                      {numericCols.map((c) => (
                        <option key={c} value={c}>
                          {table.headers[c]}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold">Y 轴（最多 4 列）：</span>
                    {numericCols.map((c) => {
                      const activeIdx = yCols.indexOf(c);
                      const active = activeIdx >= 0;
                      return (
                        <button
                          key={c}
                          type="button"
                          onClick={() => toggleYCol(c)}
                          className={`px-2 py-0.5 rounded-lg border text-[11px] font-medium transition ${
                            active ? 'text-white border-transparent' : 'hover:opacity-85'
                          }`}
                          style={
                            active
                              ? {
                                  backgroundColor:
                                    SERIES_COLORS[activeIdx % SERIES_COLORS.length],
                                }
                              : {
                                  backgroundColor: 'var(--dp-surface)',
                                  borderColor: 'var(--dp-border-strong)',
                                }
                          }
                        >
                          {table.headers[c]}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['line', '折线图'],
                      ['scatter', '散点图'],
                      ['bar', '柱状图'],
                    ] as const
                  ).map(([t, label]) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setChartType(t)}
                      className={`px-2 py-1 rounded-lg border text-[11px] font-semibold ${
                        chartType === t
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'hover:opacity-85'
                      }`}
                      style={
                        chartType === t
                          ? undefined
                          : {
                              backgroundColor: 'var(--dp-surface)',
                              borderColor: 'var(--dp-border-strong)',
                            }
                      }
                    >
                      {label}
                    </button>
                  ))}
                  {isTauriRuntime() && (
                    <button
                      type="button"
                      onClick={() => void handleExportSvg()}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold"
                    >
                      <Download className="w-3 h-3" />
                      <span>导出 SVG</span>
                    </button>
                  )}
                </div>
              </div>

              {/* SVG Plot */}
              {chartData && (
                <>
                  <div
                    className="rounded-2xl border p-4"
                    style={{
                      backgroundColor: 'var(--dp-sidebar)',
                      borderColor: 'var(--dp-border)',
                    }}
                  >
                    <svg
                      ref={svgRef}
                      viewBox="0 0 820 380"
                      className="w-full h-auto"
                      xmlns="http://www.w3.org/2000/svg"
                    >
                      {/* Gridlines */}
                      {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                        const y = 30 + (1 - t) * 295;
                        const yVal = chartData.yMin + t * (chartData.yMax - chartData.yMin);
                        return (
                          <g key={t}>
                            <line
                              x1={70}
                              y1={y}
                              x2={790}
                              y2={y}
                              stroke="currentColor"
                              strokeOpacity={0.12}
                              strokeDasharray="3 3"
                            />
                            <text
                              x={62}
                              y={y + 4}
                              textAnchor="end"
                              fontSize="10"
                              fill="currentColor"
                              opacity={0.65}
                            >
                              {yVal.toPrecision(4)}
                            </text>
                          </g>
                        );
                      })}

                      {/* X-axis ticks */}
                      {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                        const x = 70 + t * 720;
                        const xVal = chartData.xMin + t * (chartData.xMax - chartData.xMin);
                        return (
                          <text
                            key={t}
                            x={x}
                            y={346}
                            textAnchor="middle"
                            fontSize="10"
                            fill="currentColor"
                            opacity={0.65}
                          >
                            {Number.isInteger(xVal) ? xVal : xVal.toPrecision(4)}
                          </text>
                        );
                      })}

                      {/* Axes */}
                      <line x1={70} y1={30} x2={70} y2={325} stroke="currentColor" strokeOpacity={0.35} />
                      <line x1={70} y1={325} x2={790} y2={325} stroke="currentColor" strokeOpacity={0.35} />

                      {/* Series */}
                      {chartData.series.map((s) => {
                        const mapX = (x: number) =>
                          70 + ((x - chartData.xMin) / (chartData.xMax - chartData.xMin)) * 720;
                        const mapY = (y: number) =>
                          325 - ((y - chartData.yMin) / (chartData.yMax - chartData.yMin)) * 295;

                        if (chartType === 'bar') {
                          const barW = Math.max(
                            2,
                            Math.min(18, 680 / Math.max(1, s.pts.length * chartData.series.length))
                          );
                          return (
                            <g key={s.colIdx}>
                              {s.pts.slice(0, 120).map((p, idx) => {
                                const px = mapX(p.x) - barW / 2;
                                const py = mapY(p.y);
                                return (
                                  <rect
                                    key={idx}
                                    x={px}
                                    y={py}
                                    width={barW}
                                    height={Math.max(1, 325 - py)}
                                    fill={s.color}
                                    opacity={0.78}
                                  />
                                );
                              })}
                            </g>
                          );
                        }

                        if (chartType === 'scatter') {
                          return (
                            <g key={s.colIdx}>
                              {s.pts.map((p, idx) => (
                                <circle
                                  key={idx}
                                  cx={mapX(p.x)}
                                  cy={mapY(p.y)}
                                  r={3}
                                  fill={s.color}
                                  opacity={0.85}
                                >
                                  <title>{`${s.name}: (${p.x}, ${p.y})`}</title>
                                </circle>
                              ))}
                            </g>
                          );
                        }

                        const pathD = s.pts
                          .map(
                            (p, idx) =>
                              `${idx === 0 ? 'M' : 'L'}${mapX(p.x).toFixed(1)},${mapY(p.y).toFixed(1)}`
                          )
                          .join(' ');
                        return (
                          <path
                            key={s.colIdx}
                            d={pathD}
                            fill="none"
                            stroke={s.color}
                            strokeWidth={2}
                            strokeLinejoin="round"
                            strokeLinecap="round"
                          />
                        );
                      })}
                    </svg>
                  </div>

                  {/* Summary Stats Cards */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                    {chartData.series.map((s) => (
                      <div
                        key={s.colIdx}
                        className="rounded-xl border p-3 text-xs space-y-1"
                        style={{
                          backgroundColor: 'var(--dp-sidebar)',
                          borderColor: 'var(--dp-border)',
                        }}
                      >
                        <div className="flex items-center gap-1.5 font-bold">
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: s.color }}
                          />
                          <BarChart3 className="w-3.5 h-3.5 opacity-60" />
                          <span className="truncate">{s.name}</span>
                        </div>
                        <div
                          className="grid grid-cols-3 gap-1 font-mono text-[11px]"
                          style={{ color: 'var(--dp-text-secondary)' }}
                        >
                          <div>
                            <div className="text-[10px] opacity-65">Min</div>
                            <div>{s.min.toPrecision(4)}</div>
                          </div>
                          <div>
                            <div className="text-[10px] opacity-65">Mean</div>
                            <div>{s.mean.toPrecision(4)}</div>
                          </div>
                          <div>
                            <div className="text-[10px] opacity-65">Max</div>
                            <div>{s.max.toPrecision(4)}</div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default CsvPreviewPane;
