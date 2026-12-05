import { readFile, writeFile, mkdir, mkdtemp, rename, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { seedDigest, sha256 } from './seed-manifest.mjs';

// These outputs are generated locally from the user's original Host.
export async function prepareHostReliability(stateDirectory) {
  const app = new URL('../../', import.meta.url);
  const seed = new URL('seed/release-reliability/', app);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', seed), 'utf8'));
  if (seedDigest(manifest) !== manifest.digest || manifest.status.digest !== manifest.digest) {
    throw new Error('Prepared runtime manifest identity mismatch');
  }
  for (const file of manifest.runtimeFiles) {
    if (sha256(await readFile(new URL(file.name, app))) !== file.sha256) {
      throw new Error('Prepared runtime dependency integrity failure: ' + file.name);
    }
  }
  const contents = new Map();
  for (const file of manifest.files) {
    const bytes = await readFile(new URL(file.name, seed));
    if (sha256(bytes) !== file.sha256) throw new Error('Prepared runtime integrity failure: ' + file.name);
    contents.set(file.name, bytes);
  }
  const libraryName = 'host-library-reliable.cjs';
  if (!contents.has(libraryName)) throw new Error('Prepared runtime library missing');
  const parent = join(stateDirectory, 'reliable-core');
  const directory = join(parent, manifest.digest.slice(0, 20));
  await mkdir(parent, { recursive: true });
  const existing = await lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing && !existing.isDirectory()) throw new Error('Invalid prepared runtime cache directory');
  if (!existing) {
    const scratch = await mkdtemp(join(parent, '.seed-'));
    try {
      for (const [name, bytes] of contents) {
        if (name !== libraryName) await writeFile(join(scratch, name), bytes);
      }
      try { await rename(scratch, directory); }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }
  for (const file of manifest.files) {
    if (file.name === libraryName) continue;
    const bytes = await readFile(join(directory, file.name)).catch(error => {
      throw new Error('Prepared runtime cache incomplete: ' + file.name, { cause: error });
    });
    if (sha256(bytes) !== file.sha256) throw new Error('Prepared runtime cache edited: ' + file.name);
  }
  const libraryPath = join(stateDirectory, libraryName);
  const temporary = await mkdtemp(join(stateDirectory, '.library-'));
  try {
    await writeFile(join(temporary, libraryName), contents.get(libraryName), { mode: 0o600 });
    await rename(join(temporary, libraryName), libraryPath);
  } finally { await rm(temporary, { recursive: true, force: true }); }
  await patchSplitModeSecretSync(libraryPath);
  return { directory, libraryPath, status: manifest.status };
}

/** Official recovered transport only maps EXECUTION_URL to /exec or /windows, so fork
 *  daemons (ports 14000-14999) were sent to the primary exec daemon in split mode. */
const ORIGINAL_TRANSPORT_BASE = `process.env.GROKBOT_EXECUTION_URL
      ? process.env.GROKBOT_EXECUTION_URL + (endpoint.port === 1339 ? '/windows' : '/exec')`;

const PATCHED_TRANSPORT_BASE = `process.env.GROKBOT_EXECUTION_URL
      ? process.env.GROKBOT_EXECUTION_URL.replace(/\\/+$/, '') + (endpoint.port === 1339 ? '/windows' : endpoint.port >= 14000 && endpoint.port < 15000 ? '/exec-fork/' + (endpoint.port - 14000) : '/exec')`;

const APPLY_LOOP_HEAD = `async runApplyLoop(ctx) {
    if (this.isApplying || this.isStopped) return;
    this.isApplying = true;`;

const APPLY_LOOP_HEAD_PATCHED = `async runApplyLoop(ctx) {
    if (this.isStopped) return;
    if (this.isApplying) {
      this.needsReapply = true;
      return;
    }
    this.isApplying = true;
    this.needsReapply = false;`;

const APPLY_LOOP_FINALLY = `    } finally {
      this.isApplying = false;
      this.notifyApplied();
    }
  }
  notifyApplied() {`;

const APPLY_LOOP_FINALLY_PATCHED = `    } finally {
      this.isApplying = false;
      this.notifyApplied();
      if (this.needsReapply && !this.isStopped) {
        this.needsReapply = false;
        void this.runApplyLoop(ctx);
      }
    }
  }
  notifyApplied() {`;

export function rewriteSplitModeSecretSyncSource(source) {
  let next = source;
  const statuses = {};

  if (next.includes('/exec-fork/')) statuses.transport = 'already-patched';
  else if (next.includes(ORIGINAL_TRANSPORT_BASE)) {
    next = next.replaceAll(ORIGINAL_TRANSPORT_BASE, PATCHED_TRANSPORT_BASE);
    statuses.transport = 'patched';
  } else if (next.includes('GROKBOT_EXECUTION_URL') && next.includes('endpoint.port === 1339')) {
    throw new Error('Could not patch split-mode execution gateway transport in the recovered Host library');
  } else {
    statuses.transport = 'skipped';
  }

  if (next.includes('this.needsReapply') && next.includes('void this.runApplyLoop(ctx)')) {
    statuses.applyLoop = 'already-patched';
  } else if (next.includes(APPLY_LOOP_HEAD) && next.includes(APPLY_LOOP_FINALLY)) {
    next = next.replace(APPLY_LOOP_HEAD, APPLY_LOOP_HEAD_PATCHED).replace(APPLY_LOOP_FINALLY, APPLY_LOOP_FINALLY_PATCHED);
    statuses.applyLoop = 'patched';
  } else if (next.includes('async runApplyLoop(ctx)')) {
    throw new Error('Could not patch BoxSecretsApplier.runApplyLoop in the recovered Host library');
  } else {
    statuses.applyLoop = 'skipped';
  }

  return { source: next, statuses };
}

async function patchSplitModeSecretSync(libraryPath) {
  const source = await readFile(libraryPath, 'utf8');
  const { source: next, statuses } = rewriteSplitModeSecretSyncSource(source);
  if (next !== source) await writeFile(libraryPath, next);
  return statuses;
}
