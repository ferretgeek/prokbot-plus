import { randomBytes } from "node:crypto";
import { type FileHandle, chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

type DirectoryOptions = {
  openFile?: (path: string, flags: 'r') => Promise<Pick<FileHandle, 'sync' | 'close'>>;
  platform?: NodeJS.Platform;
};

function hasCode(error: unknown, code: string) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export async function syncRenamedDirectory(directory: string, { openFile = open, platform = process.platform }: DirectoryOptions = {}) {
  const handle = await openFile(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    // Windows does not support fsync on directory handles. The file itself was
    // already synced before the rename, so retain the atomic replacement there.
    if (!(platform === "win32" && hasCode(error, "EPERM"))) throw error;
  } finally {
    await handle.close();
  }
}

export async function writePrivate(filename: string, text: string | Uint8Array) {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomBytes(8).toString("hex")}.tmp`;
  let file: FileHandle | null = null;
  try {
    file = await open(temporary, "wx", 0o600);
    await file.writeFile(text);
    await file.sync();
    await file.close();
    file = null;
    await rename(temporary, filename);
    await syncRenamedDirectory(dirname(filename));
  } finally {
    await file?.close();
    await rm(temporary, { force: true });
  }
}

export async function readJson(filename: string, fallback?: unknown): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filename, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return fallback;
    throw error;
  }
}

export class JsonStore<State extends { version: number }> {
  private tail: Promise<unknown> = Promise.resolve();
  declare value: State;
  constructor(readonly filename: string, private readonly initial: State) {}
  async load() {
    const stored = await readJson(this.filename, this.initial);
    if (!stored || typeof stored !== "object" || !("version" in stored) || stored.version !== 1)
      throw new Error("Unsupported stored state");
    // The store checks the envelope. Domain readers own the version-specific fields.
    this.value = stored as State;
    await chmod(this.filename, 0o600).catch((error) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
    return this;
  }
  async flush() { await this.tail; }
  mutate<T>(update: (next: State) => T | Promise<T>) {
    const pending = this.tail.then(async () => {
      const next = structuredClone(this.value);
      const result = await update(next);
      await writePrivate(this.filename, `${JSON.stringify(next)}\n`);
      this.value = next;
      return result;
    });
    this.tail = pending.catch(() => {});
    return pending;
  }
}
