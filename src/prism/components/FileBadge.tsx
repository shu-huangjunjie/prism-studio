import React from 'react';
import { Code2, File as FileIcon, FileCode2, FileText } from 'lucide-react';
import type { DocKind } from '@/types';

export const SCRIPT_LANGUAGES = new Set([
  'python',
  'javascript',
  'typescript',
  'powershell',
  'batch',
  'shell',
  'rust',
  'cpp',
  'sql',
]);

export const CONFIG_LANGUAGES = new Set([
  'json',
  'toml',
  'yaml',
  'xml',
  'css',
  'csv',
  'log',
  'text',
]);

const CAD_3D_EXTS = new Set([
  'stl',
  'x_t',
  'x_b',
  'step',
  'stp',
  'igs',
  'iges',
  'obj',
  'ply',
  'fbx',
  'glb',
  'gltf',
  'dwg',
  'dxf',
  'sldprt',
  'sldasm',
  'prt',
  'vtk',
  'vtu',
  'vtp',
  'msh',
  'cas',
  'cgns',
]);

const DATA_ML_EXTS = new Set([
  'npz',
  'npy',
  'pt',
  'pth',
  'ckpt',
  'onnx',
  'safetensors',
  'joblib',
  'pkl',
  'pickle',
  'h5',
  'hdf5',
  'mat',
  'dat',
  'trn',
  'parquet',
  'feather',
  'nc',
]);

const ARCHIVE_EXTS = new Set([
  'zip',
  '7z',
  'rar',
  'tar',
  'gz',
  'bz2',
  'xz',
  'tgz',
  'whl',
]);

const EXECUTABLE_EXTS = new Set(['exe', 'dll', 'so', 'dylib', 'msi', 'lib', 'pdb']);

export function isConfigLanguage(lang?: string | null): boolean {
  return Boolean(lang && CONFIG_LANGUAGES.has(lang));
}

export function isScriptLanguage(lang?: string | null): boolean {
  if (!lang) return true;
  return SCRIPT_LANGUAGES.has(lang);
}

function formatShortExtLabel(raw: string): string {
  const clean = raw.replace(/^\.+/, '').toUpperCase();
  if (!clean || clean === 'FILE') return 'FILE';
  if (clean.length <= 4) return clean;
  if (clean === 'JOBLIB') return 'JBL';
  if (clean === 'PARQUET') return 'PRQ';
  if (clean === 'SLDPRT') return 'PRT';
  if (clean === 'SLDASM') return 'ASM';
  if (clean === 'SAFETENSORS') return 'SAFE';
  return clean.slice(0, 4);
}

interface FileBadgeProps {
  kind: Exclude<DocKind, 'folder'>;
  language?: string | null;
  name?: string;
}

export const FileBadge: React.FC<FileBadgeProps> = ({ kind, language, name }) => {
  if (kind === 'pdf') {
    return (
      <span className="shrink-0 px-1 py-0.2 rounded text-[9.5px] font-extrabold bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30 leading-tight">
        PDF
      </span>
    );
  }
  if (kind === 'html') {
    return <FileCode2 className="w-3.5 h-3.5 shrink-0 text-teal-600 dark:text-teal-400" />;
  }
  if (kind === 'markdown') {
    return <FileText className="w-3.5 h-3.5 shrink-0 text-blue-600 dark:text-blue-400" />;
  }
  if (kind === 'notebook') {
    return (
      <span className="shrink-0 px-1 py-0.2 rounded text-[9.5px] font-extrabold bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/35 leading-tight">
        NB
      </span>
    );
  }

  const dotIdx = name ? name.lastIndexOf('.') : -1;
  const ext = dotIdx > 0 && name ? name.slice(dotIdx + 1).toLowerCase() : '';
  const lang = (language || ext || '').toLowerCase();

  if (kind === 'image') {
    const imgLabel = formatShortExtLabel(ext || lang || 'IMG');
    return (
      <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 leading-tight">
        {imgLabel === 'JPEG' ? 'JPG' : imgLabel}
      </span>
    );
  }

  if (kind === 'video') {
    const label = formatShortExtLabel(ext || lang || 'VID');
    return (
      <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-pink-500/15 text-pink-700 dark:text-pink-300 border border-pink-500/30 leading-tight">
        {label}
      </span>
    );
  }

  if (kind === 'model3d') {
    const label = formatShortExtLabel(ext || lang || '3D');
    return (
      <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-violet-500/15 text-violet-700 dark:text-violet-300 border border-violet-500/30 leading-tight">
        {label}
      </span>
    );
  }

  if (kind === 'office') {
    const officeExt = ext || lang;
    if (
      [
        'ppt',
        'pptx',
        'pptm',
        'pps',
        'ppsx',
        'ppsm',
        'pot',
        'potx',
        'potm',
        'odp',
        'dps',
      ].includes(officeExt)
    ) {
      const label =
        officeExt === 'odp' ? 'ODP' : officeExt === 'dps' ? 'DPS' : 'PPT';
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/30 leading-tight">
          {label}
        </span>
      );
    }
    if (
      ['xls', 'xlsx', 'xlsm', 'xlsb', 'xlt', 'xltx', 'ods', 'et'].includes(
        officeExt
      )
    ) {
      const label =
        officeExt === 'ods' ? 'ODS' : officeExt === 'et' ? 'ET' : 'XLS';
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-green-500/15 text-green-700 dark:text-green-300 border border-green-500/30 leading-tight">
          {label}
        </span>
      );
    }
    const docLabel =
      officeExt === 'rtf'
        ? 'RTF'
        : officeExt === 'odt'
          ? 'ODT'
          : officeExt === 'wps'
            ? 'WPS'
            : 'DOC';
    return (
      <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30 leading-tight">
        {docLabel}
      </span>
    );
  }

  if (kind === 'file') {
    const fileExt = ext || (lang && lang !== 'file' ? lang : '');
    if (fileExt && CAD_3D_EXTS.has(fileExt)) {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-violet-500/15 text-violet-700 dark:text-violet-300 border border-violet-500/30 leading-tight">
          {formatShortExtLabel(fileExt)}
        </span>
      );
    }
    if (fileExt && DATA_ML_EXTS.has(fileExt)) {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/30 leading-tight">
          {formatShortExtLabel(fileExt)}
        </span>
      );
    }
    if (fileExt === 'doc' || fileExt === 'docx') {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30 leading-tight">
          DOC
        </span>
      );
    }
    if (fileExt === 'xls' || fileExt === 'xlsx') {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-green-500/15 text-green-700 dark:text-green-300 border border-green-500/30 leading-tight">
          XLS
        </span>
      );
    }
    if (fileExt === 'ppt' || fileExt === 'pptx') {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/30 leading-tight">
          PPT
        </span>
      );
    }
    if (fileExt && ARCHIVE_EXTS.has(fileExt)) {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 leading-tight">
          {formatShortExtLabel(fileExt)}
        </span>
      );
    }
    if (fileExt && EXECUTABLE_EXTS.has(fileExt)) {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-rose-500/12 text-rose-700 dark:text-rose-300 border border-rose-500/25 leading-tight">
          {formatShortExtLabel(fileExt)}
        </span>
      );
    }
    if (fileExt) {
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-slate-500/15 text-slate-600 dark:text-slate-300 border border-slate-500/30 leading-tight">
          {formatShortExtLabel(fileExt)}
        </span>
      );
    }
    return <FileIcon className="w-3.5 h-3.5 shrink-0 text-slate-500" />;
  }

  switch (lang) {
    case 'python':
    case 'py':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 leading-tight">
          PY
        </span>
      );
    case 'javascript':
    case 'js':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 leading-tight">
          JS
        </span>
      );
    case 'typescript':
    case 'ts':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-sky-500/15 text-sky-600 dark:text-sky-400 border border-sky-500/30 leading-tight">
          TS
        </span>
      );
    case 'rust':
    case 'rs':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-orange-500/15 text-orange-600 dark:text-orange-400 border border-orange-500/30 leading-tight">
          RS
        </span>
      );
    case 'powershell':
    case 'ps1':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border border-indigo-500/30 leading-tight">
          PS1
        </span>
      );
    case 'batch':
    case 'bat':
    case 'cmd':
    case 'shell':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-purple-500/15 text-purple-600 dark:text-purple-400 border border-purple-500/30 leading-tight">
          BAT
        </span>
      );
    case 'json':
    case 'jsonl':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-yellow-500/15 text-yellow-700 dark:text-yellow-400 border border-yellow-500/30 leading-tight">
          JSON
        </span>
      );
    case 'yaml':
    case 'yml':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-cyan-500/15 text-cyan-700 dark:text-cyan-400 border border-cyan-500/30 leading-tight">
          YML
        </span>
      );
    case 'toml':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-cyan-500/15 text-cyan-700 dark:text-cyan-400 border border-cyan-500/30 leading-tight">
          CFG
        </span>
      );
    case 'cpp':
    case 'c':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-blue-500/15 text-blue-700 dark:text-blue-400 border border-blue-500/30 leading-tight">
          C++
        </span>
      );
    case 'sql':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-pink-500/15 text-pink-700 dark:text-pink-400 border border-pink-500/30 leading-tight">
          SQL
        </span>
      );
    case 'csv':
    case 'tsv':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-teal-500/15 text-teal-700 dark:text-teal-300 border border-teal-500/30 leading-tight">
          {ext === 'tsv' ? 'TSV' : 'CSV'}
        </span>
      );
    case 'log':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-slate-500/15 text-slate-600 dark:text-slate-300 border border-slate-500/30 leading-tight">
          {ext === 'out' ? 'OUT' : ext === 'err' ? 'ERR' : 'LOG'}
        </span>
      );
    case 'css':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 leading-tight">
          CSS
        </span>
      );
    case 'xml':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/30 leading-tight">
          XML
        </span>
      );
    case 'text':
    case 'txt':
      return (
        <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-slate-500/15 text-slate-600 dark:text-slate-400 border border-slate-500/30 leading-tight">
          TXT
        </span>
      );
    default:
      if (ext) {
        return (
          <span className="shrink-0 px-1 rounded text-[9.5px] font-extrabold bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30 leading-tight">
            {formatShortExtLabel(ext)}
          </span>
        );
      }
      return <Code2 className="w-3.5 h-3.5 shrink-0 text-indigo-500" />;
  }
};
