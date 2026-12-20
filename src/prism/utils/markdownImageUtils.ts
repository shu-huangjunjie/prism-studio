export const PRISM_SIDEBAR_FILE_MIME = 'application/x-prism-file-path';

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|jfif|webp|gif|svg|bmp|avif|ico)$/i;

export interface MarkdownImageSnippetItem {
  alt: string;
  href: string;
}

export interface SidebarDraggedFilePayload {
  path: string;
  name: string;
  kind: string;
}

export function isImageFilePath(pathOrName: string): boolean {
  const clean = pathOrName.trim().split('?')[0].split('#')[0];
  return IMAGE_FILE_EXT_RE.test(clean);
}

export function encodeMarkdownImageHref(rawHref: string): string {
  const trimmed = rawHref.trim().replace(/\\/g, '/');
  if (/^(https?:|data:|blob:)/i.test(trimmed)) {
    return trimmed.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
  }
  return trimmed
    .replace(/%/g, '%25')
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

export function extractImageFilesFromDataTransfer(
  dataTransfer: DataTransfer | null | undefined
): File[] {
  if (!dataTransfer) return [];
  const results: File[] = [];
  const seen = new Set<string>();

  const pushIfImage = (file: File | null | undefined) => {
    if (!file) return;
    const isImg =
      (file.type && file.type.toLowerCase().startsWith('image/')) ||
      isImageFilePath(file.name || '');
    if (!isImg) return;
    const key = `${file.name}|${file.size}|${file.type}|${file.lastModified}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(file);
  };

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i++) {
      const item = dataTransfer.items[i];
      if (item.kind === 'file') {
        pushIfImage(item.getAsFile());
      }
    }
  }
  if (results.length === 0 && dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i++) {
      pushIfImage(dataTransfer.files[i]);
    }
  }
  return results;
}

export function parseSidebarDraggedFile(
  dataTransfer: DataTransfer | null | undefined
): SidebarDraggedFilePayload | null {
  if (!dataTransfer) return null;
  try {
    const raw = dataTransfer.getData(PRISM_SIDEBAR_FILE_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SidebarDraggedFilePayload>;
    if (typeof parsed.path === 'string' && parsed.path.trim()) {
      return {
        path: parsed.path,
        name: typeof parsed.name === 'string' ? parsed.name : '',
        kind: typeof parsed.kind === 'string' ? parsed.kind : 'file',
      };
    }
  } catch {
    // ignore malformed drag payload
  }
  return null;
}

export function extensionFromImageMime(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(';')[0].trim();
  if (lower === 'image/jpeg' || lower === 'image/jpg') return 'jpg';
  if (lower === 'image/webp') return 'webp';
  if (lower === 'image/gif') return 'gif';
  if (lower === 'image/svg+xml') return 'svg';
  if (lower === 'image/bmp') return 'bmp';
  if (lower === 'image/avif') return 'avif';
  return 'png';
}

export function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('无法读取图片二进制数据'));
    reader.readAsDataURL(blob);
  });
}

export interface FormattedImageInsertion {
  text: string;
  /** Offset relative to insertion start (`from`) where selection should start. */
  selectionStart: number;
  /** Offset relative to insertion start (`from`) where selection should end. */
  selectionEnd: number;
}

/**
 * Formats one or more Markdown image blocks (`![alt](href)`) with clean paragraph spacing
 * around the insertion range `(from, to)`. When inserting a single image over selected text,
 * reuses the selection as the figure caption; otherwise selects the default alt text so the
 * user can immediately type a caption or press Enter to move on.
 */
export function formatMarkdownImageInsertion(
  docText: string,
  from: number,
  to: number,
  items: MarkdownImageSnippetItem[]
): FormattedImageInsertion {
  if (items.length === 0) {
    return { text: '', selectionStart: 0, selectionEnd: 0 };
  }

  const selected = docText.slice(from, to).trim();
  const hasSingleLineSelectedCaption =
    items.length === 1 && selected.length > 0 && !selected.includes('\n');

  const blocks = items.map((item, idx) => {
    const rawAlt =
      idx === 0 && hasSingleLineSelectedCaption
        ? selected
        : (item.alt || '图片说明').trim();
    const safeAlt = rawAlt.replace(/[\r\n]+/g, ' ').replace(/\]/g, '\\]');
    return `![${safeAlt}](${item.href})`;
  });

  const before = docText.slice(0, from);
  const after = docText.slice(to);

  let lead = '';
  if (before.length > 0) {
    if (before.endsWith('\n\n')) {
      lead = '';
    } else if (before.endsWith('\n')) {
      // On an empty line right after a newline, no extra blank line needed
      lead = '';
    } else {
      lead = '\n\n';
    }
  }

  let trail = '\n';
  if (after.startsWith('\n\n')) {
    trail = '';
  } else if (after.startsWith('\n')) {
    trail = '\n';
  }

  const joined = blocks.join('\n\n');
  const text = `${lead}${joined}${trail}`;

  if (items.length === 1 && !hasSingleLineSelectedCaption) {
    const altStart = lead.length + 2; // right after "!["
    const firstBracketEnd = blocks[0].indexOf('](');
    const altLen = firstBracketEnd >= 2 ? firstBracketEnd - 2 : 0;
    return {
      text,
      selectionStart: altStart,
      selectionEnd: altStart + altLen,
    };
  }

  return {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  };
}
