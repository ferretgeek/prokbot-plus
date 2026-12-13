import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
function hasCode(error, code) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
export async function syncRenamedDirectory(directory, { openFile = open, platform = process.platform } = {}) {
    const handle = await openFile(directory, "r");
    try {
        await handle.sync();
    }
    catch (error) {
        // Windows does not support fsync on directory handles. The file itself was
        // already synced before the rename, so retain the atomic replacement there.
        if (!(platform === "win32" && hasCode(error, "EPERM")))
            throw error;
    }
    finally {
        await handle.close();
    }
}
export async function writePrivate(filename, text) {
    await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${randomBytes(8).toString("hex")}.tmp`;
    let file = null;
    try {
        file = await open(temporary, "wx", 0o600);
        await file.writeFile(text);
        await file.sync();
        await file.close();
        file = null;
        await rename(temporary, filename);
        await syncRenamedDirectory(dirname(filename));
    }
    finally {
        await file?.close();
        await rm(temporary, { force: true });
    }
}
export async function readJson(filename, fallback) {
    try {
        return JSON.parse(await readFile(filename, "utf8"));
    }
    catch (error) {
        if (hasCode(error, "ENOENT"))
            return fallback;
        throw error;
    }
}
export class JsonStore {
    filename;
    initial;
    tail = Promise.resolve();
    constructor(filename, initial) {
        this.filename = filename;
        this.initial = initial;
    }
    async load() {
        const stored = await readJson(this.filename, this.initial);
        if (!stored || typeof stored !== "object" || !("version" in stored) || stored.version !== 1)
            throw new Error("Unsupported stored state");
        // The store checks the envelope. Domain readers own the version-specific fields.
        this.value = stored;
        await chmod(this.filename, 0o600).catch((error) => {
            if (!hasCode(error, "ENOENT"))
                throw error;
        });
        return this;
    }
    async flush() { await this.tail; }
    mutate(update) {
        const pending = this.tail.then(async () => {
            const next = structuredClone(this.value);
            const result = await update(next);
            await writePrivate(this.filename, `${JSON.stringify(next)}\n`);
            this.value = next;
            return result;
        });
        this.tail = pending.catch(() => { });
        return pending;
    }
}
