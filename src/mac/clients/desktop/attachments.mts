import { type FileHandle, open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { grokText } from './i18n.mjs';
import type { createAttachmentUploads } from './attachment-uploads.mjs';

type WithStaged = ReturnType<typeof createAttachmentUploads>['withStaged'];
type Attachment = { path: string; agentId?: string; suggestedName?: string };
type RemotePath = Pick<Attachment, 'path' | 'agentId'>;
type Chunk = { totalSize: number; resolvedName?: string; bytesBase64?: unknown };
type ReadChunk = (offset: number, length: number) => Promise<Buffer | null>;
type SaveInFolder = (folder: string, taken: Set<string>) => Promise<void>;
export type AttachmentBytes = (
  | { kind: 'too-large'; size: number }
  | { kind: 'bytes'; bytes: Uint8Array<ArrayBuffer>; size: number }
) & { resolvedName?: string };
type AttachmentText = { kind: 'text'; text: string; bytes: number; truncated: boolean };
export type Reads = {
  readAttachmentChunk: { args: RemotePath & { offset: number; length: number }; result: Chunk };
  readAttachmentText: { args: RemotePath; result: AttachmentText };
};
type HandlerOptions = {
  command<M extends keyof Reads>(method: M, args: Reads[M]['args'], signal: AbortSignal): Promise<Reads[M]['result'] | null>;
  chooseDestination(name: string): Promise<string | null>;
  chooseFolder?(): Promise<string | null>;
  showDownloadError(): unknown;
  withStaged?: WithStaged;
};
type Image = {
  toDataURL(): string;
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number }): Image;
};
export type MediaOptions = {
  withStaged: WithStaged;
  nativeImage: { createFromBuffer(bytes: Buffer): Image; createFromDataURL(url: string): Image };
  command(method: 'readAttachmentImage', args: { path: string; rendition: 'original' | 'preview' },
    signal: AbortSignal): Promise<{ dataUrl: string } | null>;
};

const CHUNK_BYTES = 4 * 1024 * 1024;
const PREVIEW_BYTES = 25 * 1024 * 1024;
const TEXT_HEAD_BYTES = 6 * 1024 * 1024;

// These are remote Host paths, never files to open on the client's filesystem.
// The Host runs on Linux, so file URLs use POSIX rules even when this client runs on Windows.
export function remoteAttachmentPath(source: unknown) {
  if (typeof source !== 'string' || !source || source.includes('\0')) return null;
  if (/^file:/i.test(source)) {
    try { return fileURLToPath(source, { windows: false }); } catch { return null; }
  }
  return /^[a-z][a-z\d+.-]*:/i.test(source) ? null : source;
}

function totalSize(chunk: Chunk) {
  if (!Number.isSafeInteger(chunk?.totalSize) || chunk.totalSize < 0)
    throw new Error(grokText('附件大小无效。', 'Invalid attachment size.'));
  return chunk.totalSize;
}

export function createAttachmentMediaResolver({ command, withStaged, nativeImage }: MediaOptions) {
  return async ({ source, rendition }: { source: string; rendition?: string }) => {
    const staged = await withStaged(source, async (file, size) => {
      if (size > PREVIEW_BYTES) throw new Error(grokText('附件过大，无法预览。', 'Attachment is too large to preview.'));
      return nativeImage.createFromBuffer(await localChunk(file, 0, size));
    });
    let dataUrl: string | undefined;
    if (staged) dataUrl = staged.toDataURL();
    else {
      const remote = remoteAttachmentPath(source);
      if (remote === null) throw new Error('Invalid attachment path');
      const result = await command('readAttachmentImage', { path: remote,
        rendition: rendition === 'original' ? 'original' : 'preview' }, AbortSignal.timeout(30000));
      dataUrl = result?.dataUrl;
    }
    if (!dataUrl || !/^data:image\/(png|jpeg|webp|gif);base64,/.test(dataUrl)) throw new Error('Unsupported attachment');
    const image = staged ?? nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) throw new Error('Invalid image attachment');
    const size = image.getSize();
    const width = Number(/^tile-(\d+)$/.exec(rendition ?? '')?.[1]);
    return { kind: 'image', src: width && size.width > width ? image.resize({ width }).toDataURL() : dataUrl, ...size };
  };
}

async function localChunk(file: FileHandle, offset: number, length: number) {
  const bytes = Buffer.alloc(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await file.read(bytes, done, length - done, offset + done);
    if (!bytesRead) throw new Error('Staged attachment changed');
    done += bytesRead;
  }
  return bytes;
}

// Host file names land in a folder the user picked; like the official 1.3.0 desktop, keep them
// inside that folder and valid on Windows, macOS and Linux.
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
export function downloadFileName(name: unknown) {
  const base = String(name ?? '').split(/[/\\]/).pop() ?? '';
  const text = Array.from(base, c => { const code = c.codePointAt(0) ?? 0; return code < 32 || code === 127 || '<>:"/\\|?*'.includes(c) ? ' ' : c; })
    .join('').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!text) return 'download';
  const dot = text.indexOf('.');
  const stem = dot === -1 ? text : text.slice(0, dot);
  return RESERVED_NAME.test(stem.trimEnd()) ? `${stem}_${text.slice(stem.length)}` : text;
}
export function copyFileName(name: string, copy: number) {
  if (copy <= 1) return name;
  const extension = path.extname(name);
  return `${extension ? name.slice(0, -extension.length) : name} (${copy})${extension}`;
}
const MAX_COPIES = 1000;

function logDownloadError(error: unknown) {
  console.error('[attachment-download]', (error as { message?: unknown }).message);
}

export function createAttachmentHandlers({ command, chooseDestination, chooseFolder = async () => null, showDownloadError, withStaged = async () => null }: HandlerOptions) {
  const request = <M extends keyof Reads>(method: M, args: Reads[M]['args']) => command(method, args, AbortSignal.timeout(30000));
  const scope = ({ path: source, agentId }: Partial<RemotePath>) => {
    const value = remoteAttachmentPath(source);
    return value === null ? null : { path: value, ...(agentId ? { agentId } : {}) };
  };
  async function readChunk(args: RemotePath, offset: number, length: number, expectedSize: number) {
    const chunk = await request('readAttachmentChunk', { ...args, offset, length });
    if (chunk === null) return null;
    if (totalSize(chunk) !== expectedSize || typeof chunk.bytesBase64 !== 'string')
      throw new Error(grokText('附件已改变，请重试。', 'The attachment changed. Try again.'));
    const bytes = Buffer.from(chunk.bytesBase64, 'base64');
    if (bytes.length === 0 || bytes.length > length)
      throw new Error(grokText('附件读取不完整，请重试。', 'Incomplete attachment. Try again.'));
    return bytes;
  }
  async function writeDownload(destination: string, size: number, read: ReadChunk) {
    const temporary = path.join(path.dirname(destination), `.grokbot-download-${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        for (let offset = 0; offset < size;) {
          const bytes = await read(offset, Math.min(CHUNK_BYTES, size - offset));
          if (bytes === null) throw new Error('Attachment not found');
          await file.writeFile(bytes);
          offset += bytes.length;
        }
        await file.sync();
      } finally { await file.close(); }
      await rename(temporary, destination);
    } finally { await rm(temporary, { force: true }).catch(() => {}); }
  }
  async function saveDownload(size: number, name: string, read: ReadChunk) {
    const destination = await chooseDestination(path.basename(name));
    if (!destination) return false;
    await writeDownload(destination, size, read);
    return true;
  }
  // A folder download never replaces a file: the next free "name (2).ext" is reserved first.
  async function saveIntoFolder(folder: string, name: string, size: number, read: ReadChunk, taken: Set<string>) {
    for (let copy = 1; copy <= MAX_COPIES; copy++) {
      const candidate = copyFileName(name, copy);
      if (taken.has(candidate.toLowerCase())) continue;
      taken.add(candidate.toLowerCase());
      const destination = path.join(folder, candidate);
      try { await (await open(destination, 'wx', 0o600)).close(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error; }
      try { await writeDownload(destination, size, read); return; }
      catch (error) { await rm(destination, { force: true }).catch(() => {}); throw error; }
    }
    throw new Error('No free file name');
  }
  // Checks one item before the folder is chosen and returns how to save it there.
  async function folderDownload(input: Attachment): Promise<SaveInFolder> {
    const suggested = typeof input?.suggestedName === 'string' ? input.suggestedName : '';
    if (await withStaged(input?.path, async () => true))
      return async (folder, taken) => {
        await withStaged(input.path, (file, size) => saveIntoFolder(folder,
          downloadFileName(suggested || input.path), size, (offset, length) => localChunk(file, offset, length), taken));
      };
    const args = scope(input ?? {});
    if (args === null) throw new Error('Invalid attachment path');
    const info = await request('readAttachmentChunk', { ...args, offset: 0, length: 0 });
    if (info === null) throw new Error('Attachment not found');
    const size = totalSize(info);
    return (folder, taken) => saveIntoFolder(folder, downloadFileName(suggested || info.resolvedName || args.path), size,
      (offset, length) => readChunk(args, offset, length, size), taken);
  }
  return {
    async readAttachmentText(input: Attachment): Promise<AttachmentText | null> {
      const staged = await withStaged(input.path, async (file, size): Promise<AttachmentText> => ({ kind: 'text',
        text: (await localChunk(file, 0, Math.min(size, TEXT_HEAD_BYTES))).toString('utf8'),
        bytes: size, truncated: size > TEXT_HEAD_BYTES }));
      if (staged !== null) return staged;
      const args = scope(input);
      return args === null ? null : request('readAttachmentText', args);
    },
    async readAttachmentBytes(input: Attachment & { maxBytes?: number }): Promise<AttachmentBytes | null> {
      const maxBytes = typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 0
        ? Math.min(Math.floor(input.maxBytes), PREVIEW_BYTES) : PREVIEW_BYTES;
      const staged = await withStaged(input.path, async (file, size): Promise<AttachmentBytes> => {
        if (size > maxBytes) return { kind: 'too-large', size };
        const text = /\.(?:md|markdown|txt|text)$/i.test(input.path);
        const bytes = await localChunk(file, 0, text ? Math.min(size, TEXT_HEAD_BYTES) : size);
        return { kind: 'bytes', bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), size };
      });
      if (staged !== null) return staged;
      const args = scope(input);
      if (args === null) return null;
      const info = await request('readAttachmentChunk', { ...args, offset: 0, length: 0 });
      if (info === null) return null;
      const size = totalSize(info);
      const name = info.resolvedName ? { resolvedName: info.resolvedName } : {};
      if (size > maxBytes) return { kind: 'too-large', size, ...name };
      const text = /\.(?:md|markdown|txt|text)$/i.test(info.resolvedName ?? args.path);
      const bytes = new Uint8Array(Math.min(size, text ? TEXT_HEAD_BYTES : maxBytes));
      for (let offset = 0; offset < bytes.length;) {
        const chunk = await readChunk(args, offset, Math.min(CHUNK_BYTES, bytes.length - offset), size);
        if (chunk === null) return null;
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return { kind: 'bytes', bytes, size, ...name };
    },
    async downloadAttachment(input: Attachment) {
      try {
        const local = await withStaged(input.path, (file, size) => saveDownload(size, input.suggestedName || input.path,
          (offset, length) => localChunk(file, offset, length)));
        if (local !== null) return local;
        const args = scope(input);
        if (args === null) throw new Error('Invalid attachment path');
        const info = await request('readAttachmentChunk', { ...args, offset: 0, length: 0 });
        if (info === null) throw new Error('Attachment not found');
        const size = totalSize(info);
        return await saveDownload(size, input.suggestedName || info.resolvedName || args.path,
          (offset, length) => readChunk(args, offset, length, size));
      } catch (error) {
        logDownloadError(error);
        await showDownloadError();
        return false;
      }
    },
    // 1.3.0 downloads several attachments of one message into a chosen folder. As in the
    // official client, items that fail are reported once and the others are still saved.
    async downloadAttachments({ downloads }: { downloads?: Attachment[] } = {}) {
      if (!Array.isArray(downloads) || downloads.length === 0) return false;
      let failed = false;
      const fail = (error: unknown) => { logDownloadError(error); failed = true; };
      const ready: SaveInFolder[] = [];
      for (const input of downloads) {
        try { ready.push(await folderDownload(input)); } catch (error) { fail(error); }
      }
      if (ready.length > 0) {
        let folder: string | null = null;
        let asked = true;
        try { folder = await chooseFolder(); } catch (error) { asked = false; fail(error); }
        if (asked && !folder) return false; // Cancelled: nothing to report.
        if (folder) {
          const taken = new Set<string>();
          for (const save of ready) {
            try { await save(folder, taken); } catch (error) { fail(error); }
          }
        }
      }
      if (!failed) return true;
      await showDownloadError();
      return false;
    },
  };
}
