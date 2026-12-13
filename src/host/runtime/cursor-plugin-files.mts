import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type materializeCursorPlugins,
  currentProcessIdentity,
  cursorPluginId,
  isProcessIdentityStale,
  PROCESS_INSTANCE_ID,
  resolveCursorPluginStateDir,
  withCursorPluginLeaseLock,
} from '../server/cursor-plugins.mjs';
import { readJson } from '../server/storage.mjs';
import { packagePath } from '../server/package-files.mjs';

// compose.memory.yaml mounts host-data/plugins read-only at this exact path on same-machine Boxes.
export const MOUNTED_PLUGINS_ROOT = '/data/runtime/host-data/plugins';
// Managed remote/unmounted mirror stays outside /workspace (like /home/box/.grokbot-apps).
export const BOX_PLUGINS_ROOT = '/home/box/.grokbot-plugins';

const RETIRED_BOX_PREFIX_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}-[0-9a-f]{12}$/;
const LEASE_HOLDER_KEY = `${process.pid}:${PROCESS_INSTANCE_ID}`;
const quote = (value: unknown) => `'${String(value).replaceAll("'", "'\\''")}'`;

const PY_DIR_HELPERS = `import os,stat,hashlib,json,shutil,sys
DIR_FLAGS=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
FILE_FLAGS=os.O_RDONLY|os.O_NOFOLLOW
def open_root(root_path, create=True):
 parent_fd=os.open(os.path.dirname(root_path), DIR_FLAGS)
 try:
  name=os.path.basename(root_path)
  if create:
   try: os.mkdir(name, 0o755, dir_fd=parent_fd)
   except FileExistsError: pass
  return os.open(name, DIR_FLAGS, dir_fd=parent_fd)
 finally:
  os.close(parent_fd)
def open_chain(root_fd, parts, create=False, writable=False):
 cur=os.dup(root_fd)
 try:
  for seg in parts:
   if seg in ('','.','..') or '/' in seg or '\\x00' in seg: raise ValueError('unsafe segment')
   if writable:
    try: os.fchmod(cur, 0o755)
    except OSError: pass
   if create:
    try: os.mkdir(seg, 0o755, dir_fd=cur)
    except FileExistsError: pass
   nxt=os.open(seg, DIR_FLAGS, dir_fd=cur)
   os.close(cur); cur=nxt
  if writable:
   try: os.fchmod(cur, 0o755)
   except OSError: pass
  return cur
 except Exception:
  os.close(cur); raise
def chmod_tree_fd(dir_fd, mode):
 try: os.fchmod(dir_fd, mode)
 except OSError: pass
 with os.scandir(dir_fd) as it:
  for entry in it:
   if entry.is_dir(follow_symlinks=False):
    sub=os.open(entry.name, DIR_FLAGS, dir_fd=dir_fd)
    try: chmod_tree_fd(sub, mode)
    finally: os.close(sub)
def prefix_fingerprint(dfd):
 entries=[]
 def walk(cur, rel):
  st=os.fstat(cur)
  if stat.S_IMODE(st.st_mode)!=0o555: return False
  entries.append(('d', rel, st.st_ino, st.st_ctime_ns))
  with os.scandir(cur) as it:
   for entry in sorted(it, key=lambda e: e.name):
    if entry.is_symlink(): return False
    child_rel=f'{rel}/{entry.name}' if rel else entry.name
    if entry.is_dir(follow_symlinks=False):
     sub=os.open(entry.name, DIR_FLAGS, dir_fd=cur)
     try:
      if not walk(sub, child_rel): return False
     finally: os.close(sub)
    else:
     ffd=os.open(entry.name, FILE_FLAGS, dir_fd=cur)
     try:
      fst=os.fstat(ffd)
      if not stat.S_ISREG(fst.st_mode) or stat.S_IMODE(fst.st_mode)!=0o444: return False
      entries.append(('f', child_rel, fst.st_ino, fst.st_size, fst.st_mtime_ns, fst.st_ctime_ns))
     finally: os.close(ffd)
  return True
 if not walk(dfd, ''): return None
 return hashlib.sha256(json.dumps(entries, separators=(',', ':')).encode('utf-8')).hexdigest()
`;

const quickCheckPrefixes = `${PY_DIR_HELPERS}
try:
 root_fd=open_root(sys.argv[1], create=False)
except (FileNotFoundError, NotADirectoryError, OSError):
 print(json.dumps({}))
 sys.exit(0)
try:
 prefixes=json.loads(sys.argv[2])
 out={}
 for prefix in prefixes:
  try:
   pfd=open_chain(root_fd, [prefix], create=False, writable=False)
  except (FileNotFoundError, NotADirectoryError, OSError):
   out[prefix]=None; continue
  try:
   out[prefix]=prefix_fingerprint(pfd)
  finally:
   os.close(pfd)
 print(json.dumps(out))
finally:
 os.close(root_fd)
`;

const checkFromManifest = `${PY_DIR_HELPERS}
root_fd=open_root(sys.argv[1], create=True)
try:
 manifest_name=sys.argv[2]
 mfd=os.open(manifest_name, FILE_FLAGS, dir_fd=root_fd)
 try:
  os.unlink(manifest_name, dir_fd=root_fd)
 except FileNotFoundError:
  pass
 try:
  st=os.fstat(mfd)
  if not stat.S_ISREG(st.st_mode): raise ValueError('manifest not regular file')
  payload=json.loads(os.fdopen(os.dup(mfd),'rb').read().decode('utf-8'))
 finally:
  os.close(mfd)
 rows=payload.get('files', [])
 prefixes=payload.get('prefixes', [])
 missing=[]
 for row in rows:
  parts=row['path'].split('/')
  dirs,fname=parts[:-1],parts[-1]
  try:
   pfd=open_chain(root_fd, dirs, create=False, writable=False) if dirs else os.dup(root_fd)
  except FileNotFoundError:
   missing.append(row['path']); continue
  try:
   try:
    ffd=os.open(fname, FILE_FLAGS, dir_fd=pfd)
   except FileNotFoundError:
    missing.append(row['path']); continue
   try:
    st=os.fstat(ffd)
    if not stat.S_ISREG(st.st_mode): raise ValueError('plugin file not regular')
    h=hashlib.sha256()
    with os.fdopen(os.dup(ffd),'rb') as fh:
     while True:
      chunk=fh.read(65536)
      if not chunk: break
      h.update(chunk)
    if h.hexdigest()!=row['sha256']: missing.append(row['path'])
   finally:
    os.close(ffd)
  finally:
   os.close(pfd)
 unsealed=[]
 fingerprints={}
 for prefix in prefixes:
  try:
   pfd=open_chain(root_fd, [prefix], create=False, writable=False)
  except FileNotFoundError:
   continue
  try:
   fp=prefix_fingerprint(pfd)
   if fp is None: unsealed.append(prefix)
   else: fingerprints[prefix]=fp
  finally:
   os.close(pfd)
 print(json.dumps({'missing': missing, 'unsealed': unsealed, 'fingerprints': fingerprints}))
finally:
 os.close(root_fd)
`;

// Unlink the uploaded file immediately after opening its FD, verify SHA-256 on the unlinked FD,
// write verified bytes to an O_CREAT|O_EXCL|O_NOFOLLOW temp file inside the target dir FD,
// atomically replace, and confirm the final file's (st_dev, st_ino) matches the written FD.
const publishFile = `${PY_DIR_HELPERS}
root_fd=open_root(sys.argv[1], create=True)
try:
 src_name=sys.argv[2]; rel_path=sys.argv[3]; expected=sys.argv[4]; tmp_name=sys.argv[5]
 parts=rel_path.split('/'); dirs,fname=parts[:-1],parts[-1]
 sfd=os.open(src_name, FILE_FLAGS, dir_fd=root_fd)
 try:
  try: os.unlink(src_name, dir_fd=root_fd)
  except FileNotFoundError: pass
  st=os.fstat(sfd)
  if not stat.S_ISREG(st.st_mode): raise ValueError('staged file not regular')
  with os.fdopen(os.dup(sfd),'rb') as fh:
   data=fh.read()
  if hashlib.sha256(data).hexdigest()!=expected: raise ValueError('plugin file checksum mismatch')
 finally:
  os.close(sfd)
 pfd=open_chain(root_fd, dirs, create=True, writable=True)
 try:
  try:
   cur_st=os.lstat(fname, dir_fd=pfd)
   if stat.S_ISLNK(cur_st.st_mode) or stat.S_ISDIR(cur_st.st_mode):
    raise ValueError('unexpected target entry')
  except FileNotFoundError:
   pass
  tfd=os.open(tmp_name, os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW, 0o444, dir_fd=pfd)
  try:
   view=memoryview(data); written=0
   while written<len(view):
    written+=os.write(tfd, view[written:])
   os.fchmod(tfd, 0o444)
   tst=os.fstat(tfd)
  except Exception:
   try: os.unlink(tmp_name, dir_fd=pfd)
   except FileNotFoundError: pass
   raise
  finally:
   os.close(tfd)
  try:
   os.replace(tmp_name, fname, src_dir_fd=pfd, dst_dir_fd=pfd)
  except Exception:
   try: os.unlink(tmp_name, dir_fd=pfd)
   except FileNotFoundError: pass
   raise
  vfd=os.open(fname, FILE_FLAGS, dir_fd=pfd)
  try:
   vst=os.fstat(vfd)
   if (vst.st_dev, vst.st_ino)!=(tst.st_dev, tst.st_ino):
    raise ValueError('published plugin file inode mismatch')
  finally:
   os.close(vfd)
 finally:
  os.close(pfd)
finally:
 os.close(root_fd)
`;

const sealPrefixes = `${PY_DIR_HELPERS}
root_fd=open_root(sys.argv[1], create=False)
try:
 prefixes=json.loads(sys.argv[2])
 def seal_fd(dfd):
  with os.scandir(dfd) as it:
   for entry in it:
    if entry.is_symlink(): raise ValueError('unexpected symlink in plugin dir')
    if entry.is_dir(follow_symlinks=False):
     sub=os.open(entry.name, DIR_FLAGS, dir_fd=dfd)
     try: seal_fd(sub)
     finally: os.close(sub)
    else:
     ffd=os.open(entry.name, FILE_FLAGS, dir_fd=dfd)
     try: os.fchmod(ffd, 0o444)
     finally: os.close(ffd)
  os.fchmod(dfd, 0o555)
 fingerprints={}
 for prefix in prefixes:
  pfd=open_chain(root_fd, [prefix], create=False, writable=False)
  try:
   seal_fd(pfd)
   fingerprints[prefix]=prefix_fingerprint(pfd)
  finally: os.close(pfd)
 print(json.dumps({'fingerprints': fingerprints}))
finally:
 os.close(root_fd)
`;

const removeRetiredFromManifest = `${PY_DIR_HELPERS}
if not shutil.rmtree.avoids_symlink_attacks: raise ValueError('unsafe rmtree')
try:
 root_fd=open_root(sys.argv[1], create=False)
except FileNotFoundError:
 sys.exit(0)
try:
 manifest_name=sys.argv[2]
 mfd=os.open(manifest_name, FILE_FLAGS, dir_fd=root_fd)
 try:
  os.unlink(manifest_name, dir_fd=root_fd)
 except FileNotFoundError:
  pass
 try:
  st=os.fstat(mfd)
  if not stat.S_ISREG(st.st_mode): raise ValueError('retire manifest not regular file')
  retired=set(json.loads(os.fdopen(os.dup(mfd),'rb').read().decode('utf-8')))
 finally:
  os.close(mfd)
 with os.scandir(root_fd) as entries:
  for entry in entries:
   if entry.name in retired and entry.is_dir(follow_symlinks=False):
    sub=os.open(entry.name, DIR_FLAGS, dir_fd=root_fd)
    try: chmod_tree_fd(sub, 0o700)
    finally: os.close(sub)
    shutil.rmtree(f'/proc/self/fd/{root_fd}/{entry.name}')
finally:
 os.close(root_fd)
`;

const ensureRootDir = `${PY_DIR_HELPERS}
root_fd=open_root(sys.argv[1], create=True)
os.close(root_fd)
`;

type Snapshot = Awaited<ReturnType<typeof materializeCursorPlugins>>;
type Plugin = Snapshot['plugins'][number];
export type PluginManifest = {
  plugins: Plugin[];
  agents?: Snapshot['agents'];
  skillCache?: unknown;
};
type Paths = Map<string, { hostInstallPath: string; boxInstallPath: string; revision: string }>;
type Turn = {
  leasedHostRevisions: string[] | null;
  leasedHostDataDir: string | null;
  leasedStateDir: string | null;
  shadowedPluginSubagents?: Set<string>;
  cursorPluginsPreparing?: Promise<Paths>;
  cursorPlugins?: { index: unknown; paths: Paths; manifest: PluginManifest };
};
type Log = (message: string) => void;
type Directories = NonNullable<Parameters<typeof resolveCursorPluginStateDir>[0]>;
type LeaseOptions = Directories & { timeoutMs?: number; log?: Log };
type SyncOptions = Directories & { host?: string; manifest?: PluginManifest; turn?: Turn; forceVerify?: boolean; log?: Log };
export type FileShell = {
  execute(ctx: unknown, args: unknown): Promise<{ result?: { case: string; value: { exitCode: number; stdout: string } } }>;
};
type Accessor = { get(resource: unknown): FileShell };
export type FileBox = {
  describe?(): { host?: string };
  ensureReady(ctx: unknown, id?: string): Promise<{ remoteAccessor: Accessor }>;
  mcpResourceAccessor?(ctx: unknown): Promise<Accessor>;
  uploadFile(ctx: unknown, id: string | undefined, path: string, bytes: Buffer): Promise<unknown>;
};
export type FileLibrary = {
  createContext(): { withCancel(): [unknown, (error?: Error) => void] };
  getComputerRecoveryBindings(): {
    shellExecutorResource: unknown;
    buildHostShellArgs(input: { command: string; name: string; workingDirectory: string; toolCallId: string }): unknown;
  };
};
type BoxOptions = { remoteBox?: FileBox; getAgentId?(): string };
type Published = { boxes: Record<string, string[]> };
type Verified = { manifestKey?: string; statFingerprint: string };
type Holder = { revisions: string[]; pid?: unknown };
type Fields = Record<string, unknown>;
const pluginTurn = new AsyncLocalStorage<Turn>();
const pinnedPluginManifest = new AsyncLocalStorage<PluginManifest | undefined>();
const activePluginTurns = new Set<Turn>();
const activeHostLeasesByStateDir = new Map<string, Map<string, number>>();
const leaseFlushRetryTimers = new Map<string, NodeJS.Timeout>();
const owners = new WeakMap<FileBox, Promise<Paths>>();
const verifiedPrefixesByBox = new WeakMap<FileBox, Map<string, Verified>>();
let leaseQueue = Promise.resolve();
let publishedStoreQueue = Promise.resolve();
let sweep: Promise<void> | undefined;
let cleanupRetryAt = 0;

export function withPinnedPluginManifest<T>(manifest: PluginManifest | undefined, callback: () => T) {
  return pinnedPluginManifest.run(manifest, callback);
}

export function currentPinnedPluginManifest() {
  return pinnedPluginManifest.getStore();
}

function defaultHostDataDir(env = process.env) {
  return resolve(env?.SAND_DATA_ROOT ?? join(env?.GROKBOT_STATE_DIR ?? '/research/state', 'host-data'));
}

function resolveStateDir({ stateDir, dataDir, hostDataDir, env = process.env }: Directories = {}) {
  return resolveCursorPluginStateDir({ stateDir, dataDir, hostDataDir, env });
}

async function writeAtomicJson(destination: string, payload: unknown, mode = 0o600) {
  await mkdir(join(destination, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode });
  await chmod(temporary, mode);
  await rename(temporary, destination);
}

async function isRevisionDirPresent(hostDataDir: string, revKey: string) {
  const [id, rev12, ...extra] = String(revKey).split('/');
  if (!id || !rev12 || extra.length) return false;
  try {
    const dirPath = join(resolve(hostDataDir), 'plugins', 'cursor-plugins', cursorPluginId(id), packagePath(rev12));
    const info = await lstat(dirPath);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

export async function allRevisionDirsExist(hostDataDir: string, revKeys: string[]) {
  for (const revKey of revKeys ?? []) {
    if (!await isRevisionDirPresent(hostDataDir, revKey)) return false;
  }
  return true;
}

async function verifyRevisionDirsExist(hostDataDir: string, revKeys: string[]) {
  const base = join(resolve(hostDataDir), 'plugins', 'cursor-plugins');
  for (const revKey of revKeys) {
    const [id, rev12, ...extra] = String(revKey).split('/');
    if (!id || !rev12 || extra.length) throw new Error(`Invalid plugin revision lease key: ${revKey}`);
    const dirPath = join(base, cursorPluginId(id), packagePath(rev12));
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Plugin revision directory unavailable for lease: ${revKey}`);
    }
  }
}

async function flushActiveHostLeasesLocked(hostDataDir: string, stateDir: string, verifyRevKeys: string[] = []) {
  const resolvedHost = resolve(hostDataDir);
  const resolvedState = resolve(stateDir);
  if (verifyRevKeys.length) await verifyRevisionDirsExist(resolvedHost, verifyRevKeys);
  const path = join(resolvedState, 'active-leases.json');
  const existing = await readJson(path, null) as Fields | null;
  const holders: Record<string, Holder> = {};
  if (existing && typeof existing === 'object') {
    if (existing.holders && typeof existing.holders === 'object') {
      for (const [holderKey, entry] of Object.entries(existing.holders as Fields)) {
        if (Array.isArray(entry)) {
          const pid = Number(holderKey);
          if (isProcessIdentityStale({ pid })) continue;
          const revs = [...new Set(entry.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0))].sort();
          if (revs.length) holders[holderKey] = { pid, revisions: revs };
        } else if (entry && typeof entry === 'object' && 'revisions' in entry && Array.isArray(entry.revisions)) {
          if (isProcessIdentityStale(entry)) continue;
          const revs = [...new Set(entry.revisions.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0))].sort();
          if (revs.length) holders[holderKey] = { ...entry, revisions: revs };
        }
      }
    } else if (Array.isArray(existing.revisions) && !isProcessIdentityStale(existing)) {
      const revs = [...new Set(existing.revisions.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0))].sort();
      if (revs.length) holders[String(existing.pid)] = { pid: existing.pid, revisions: revs };
    }
  }
  const counts = activeHostLeasesByStateDir.get(resolvedState);
  const ownRevisions = counts ? [...counts.keys()].sort() : [];
  if (ownRevisions.length) {
    holders[LEASE_HOLDER_KEY] = { ...currentProcessIdentity(), revisions: ownRevisions };
  } else {
    Reflect.deleteProperty(holders, LEASE_HOLDER_KEY);
  }
  const merged = [...new Set(Object.values(holders).flatMap(entry => entry.revisions ?? []))].sort();
  await writeAtomicJson(path, { version: 3, ...currentProcessIdentity(), holders, revisions: merged }, 0o600);
}

function scheduleLeaseFlushRetry(hostDataDir: string, stateDir: string, log: Log = console.warn) {
  const resolvedState = resolve(stateDir);
  if (leaseFlushRetryTimers.has(resolvedState)) return;
  const timer = setTimeout(() => {
    leaseFlushRetryTimers.delete(resolvedState);
    const op = leaseQueue.catch(() => {}).then(() =>
      withCursorPluginLeaseLock(resolvedState, () => flushActiveHostLeasesLocked(hostDataDir, resolvedState)),
    );
    leaseQueue = op.catch(error => {
      log(`[cursor-plugins] retry flushing released host leases failed: ${(error as { message?: unknown }).message}`);
    });
  }, 1000);
  timer.unref();
  leaseFlushRetryTimers.set(resolvedState, timer);
}

/**
 * Acquire ref-counted Host revision leases under the cross-process lease lock shared with
 * admin materializer pruning. Verifies every revision directory still exists on disk before
 * recording the lease and fails closed on any verification or persistence error.
 */
export async function acquireHostLeases(
  hostDataDir: string,
  revKeys: string[],
  { stateDir, dataDir, env = process.env, timeoutMs }: LeaseOptions = {},
) {
  const uniqueKeys = [...new Set((revKeys ?? []).filter(item => typeof item === 'string' && item))];
  if (!uniqueKeys.length) return;
  const resolvedHost = resolve(hostDataDir);
  const resolvedState = resolveStateDir({ stateDir, dataDir, hostDataDir: resolvedHost, env });
  const op = leaseQueue.catch(() => {}).then(() =>
    withCursorPluginLeaseLock(resolvedState, async () => {
      let counts = activeHostLeasesByStateDir.get(resolvedState);
      if (!counts) {
        counts = new Map();
        activeHostLeasesByStateDir.set(resolvedState, counts);
      }
      for (const key of uniqueKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
      try {
        await flushActiveHostLeasesLocked(resolvedHost, resolvedState, uniqueKeys);
      } catch (error) {
        for (const key of uniqueKeys) {
          const count = counts.get(key) ?? 0;
          if (count <= 1) counts.delete(key);
          else counts.set(key, count - 1);
        }
        if (counts.size === 0) activeHostLeasesByStateDir.delete(resolvedState);
        throw error;
      }
    }, timeoutMs ? { timeoutMs } : undefined),
  );
  leaseQueue = op.catch(() => {});
  return op;
}

/**
 * Release ref-counted Host revision leases. Decrements in-memory refcounts before acquiring
 * the cross-process lock so a transient lock timeout never leaks a revision permanently;
 * schedules an unref'd flush retry if persistence fails.
 */
export async function releaseHostLeases(
  hostDataDir: string,
  revKeys: string[],
  { stateDir, dataDir, env = process.env, timeoutMs, log = console.warn }: LeaseOptions = {},
) {
  const uniqueKeys = [...new Set((revKeys ?? []).filter(item => typeof item === 'string' && item))];
  if (!uniqueKeys.length) return;
  const resolvedHost = resolve(hostDataDir);
  const resolvedState = resolveStateDir({ stateDir, dataDir, hostDataDir: resolvedHost, env });
  const op = leaseQueue.catch(() => {}).then(async () => {
    const counts = activeHostLeasesByStateDir.get(resolvedState);
    if (!counts) return;
    let changed = false;
    for (const key of uniqueKeys) {
      const count = counts.get(key) ?? 0;
      if (count <= 1) {
        if (counts.delete(key)) changed = true;
      } else {
        counts.set(key, count - 1);
      }
    }
    if (counts.size === 0) activeHostLeasesByStateDir.delete(resolvedState);
    if (!changed) return;
    try {
      await withCursorPluginLeaseLock(
        resolvedState,
        () => flushActiveHostLeasesLocked(resolvedHost, resolvedState),
        timeoutMs ? { timeoutMs } : undefined,
      );
    } catch (error) {
      log(`[cursor-plugins] failed to flush released host leases: ${(error as { message?: unknown }).message}`);
      scheduleLeaseFlushRetry(resolvedHost, resolvedState, log);
    }
  });
  leaseQueue = op.catch(() => {});
  return op;
}

function boxKeyFor(box: FileBox, env = process.env) {
  const described = box?.describe?.();
  if (typeof described?.host === 'string' && described.host.trim()) return `remote:${described.host.trim()}`;
  if (typeof env?.GROKBOT_EXECUTION_URL === 'string' && env.GROKBOT_EXECUTION_URL.trim()) {
    return `url:${env.GROKBOT_EXECUTION_URL.trim()}`;
  }
  return 'default';
}

function mutateBoxPublished(stateDir: string, mutator: (boxes: Published['boxes']) => void) {
  const storePath = join(resolve(stateDir), 'box-published.json');
  const next = publishedStoreQueue.catch(() => {}).then(async () => {
    const state = await readJson(storePath, { version: 1, boxes: {} }) as Published;
    if (!state.boxes || typeof state.boxes !== 'object') state.boxes = {};
    const result = await mutator(state.boxes);
    await writeAtomicJson(storePath, { version: 1, boxes: state.boxes }, 0o600);
    return result;
  });
  publishedStoreQueue = next;
  return next;
}

/** True when the execution desktop reads host-data/plugins through the read-only mount. */
export function pluginsMountedOnBox(pluginsRoot: string, env = process.env) {
  return env?.GROKBOT_HOST_MEMORY_MOUNTS === '1'
    && !env?.GROKBOT_EXECUTION_URL
    && resolve(pluginsRoot) === MOUNTED_PLUGINS_ROOT;
}

/** Deterministic Box-readable install root for a materialized Cursor plugin. */
export function resolvePluginBoxInstallPath(plugin: Pick<Plugin, 'id' | 'revision' | 'installPath'>, { hostDataDir, env = process.env }: Directories = {}) {
  const hostInstallPath = resolve(plugin.installPath);
  const pluginsRoot = join(resolve(hostDataDir ?? defaultHostDataDir(env)), 'plugins');
  if (pluginsMountedOnBox(pluginsRoot, env)) return hostInstallPath;
  const prefix = packagePath(`${cursorPluginId(plugin.id)}-${String(plugin.revision).slice(0, 12)}`);
  return `${BOX_PLUGINS_ROOT}/${prefix}`;
}

/** Track all Harness runs (parent turns and subagents) so Box sweeps and Host lease releases wait until completion. */
export function wrapCursorPluginTurns<A extends unknown[], B extends unknown[], R>(
  createRunShell: (...args: A) => { run(...args: B): Promise<R> },
) {
  return (...args: A) => {
    const shell = createRunShell(...args);
    return {
      ...shell,
      async run(...runArgs: B) {
        const turn: Turn = { leasedHostRevisions: null, leasedHostDataDir: null, leasedStateDir: null };
        activePluginTurns.add(turn);
        try {
          if (sweep) await sweep;
          return await pluginTurn.run(turn, () => shell.run(...runArgs));
        } finally {
          activePluginTurns.delete(turn);
          if (turn.leasedHostRevisions?.length && turn.leasedHostDataDir) {
            await releaseHostLeases(turn.leasedHostDataDir, turn.leasedHostRevisions, {
              stateDir: turn.leasedStateDir ?? undefined,
            });
          }
        }
      },
    };
  };
}

export function currentCursorPlugins() {
  return pluginTurn.getStore()?.cursorPlugins;
}

export function recordShadowedPluginSubagents(keys: Iterable<string>) {
  const turn = pluginTurn.getStore();
  if (!turn) return;
  turn.shadowedPluginSubagents = new Set(keys);
}

export function isPluginSubagentShadowedInTurn(key: string) {
  return Boolean(key && pluginTurn.getStore()?.shadowedPluginSubagents?.has(key));
}

async function readVerifiedHostFile(installPath: string, relativePath: string, expectedSha256: string) {
  const realRoot = await realpath(installPath);
  const target = join(realRoot, ...packagePath(relativePath).split('/'));
  const realTarget = await realpath(target);
  if (realTarget !== target || !realTarget.startsWith(`${realRoot}/`)) {
    throw new Error(`Refusing plugin file outside install root: ${relativePath}`);
  }
  const handle = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Plugin entry is not a regular file: ${relativePath}`);
    const bytes = await handle.readFile();
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== expectedSha256) throw new Error(`Plugin file changed during sync: ${relativePath}`);
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Expose materialized .cursor-plugin directory trees to the execution Box read-only.
 * Same-machine deployments with compose.memory.yaml reuse the read-only host-data/plugins mount
 * and hold Host active-leases for the turn; remote or unmounted Boxes sync into
 * /home/box/.grokbot-plugins via uploaded manifests, unlinked-FD SHA-256 verification,
 * O_CREAT|O_EXCL|O_NOFOLLOW inode-verified publish, 0555/0444 sealing, per-Box revision
 * caching (skipping re-hashing and disk writes when active revisions are already verified),
 * and persisted published-version tracking for idle-only reclamation.
 */
export async function syncCursorPluginFiles(
  options: BoxOptions,
  library: FileLibrary,
  {
    host = defaultHostDataDir(),
    dataDir,
    stateDir,
    env = process.env,
    turn = pluginTurn.getStore(),
    manifest: preloadedManifest,
    forceVerify = false,
  }: SyncOptions = {},
): Promise<Paths> {
  const box = options?.remoteBox;
  if (!host || !box) return new Map();
  const hostDataDir = resolve(host);
  const resolvedState = resolveStateDir({ stateDir, dataDir, hostDataDir, env });
  const manifestPath = join(resolvedState, 'cursor-plugins-manifest.json');
  const manifest = preloadedManifest ?? await readJson(manifestPath, { plugins: [] }) as PluginManifest;
  const activePlugins = manifest.plugins ?? [];
  const paths: Paths = new Map();

  const revKeys = activePlugins.map(plugin => `${plugin.id}/${String(plugin.revision).slice(0, 12)}`);
  if (turn && activePluginTurns.has(turn) && revKeys.length && !turn.leasedHostRevisions) {
    // Register Host revision leases for BOTH mounted and remote turns (FileSkillStore reads Host files).
    await acquireHostLeases(hostDataDir, revKeys, { stateDir: resolvedState });
    turn.leasedHostRevisions = revKeys;
    turn.leasedHostDataDir = hostDataDir;
    turn.leasedStateDir = resolvedState;
  }

  if (pluginsMountedOnBox(join(hostDataDir, 'plugins'), env)) {
    for (const plugin of activePlugins) {
      const hostInstallPath = resolve(plugin.installPath);
      paths.set(plugin.id, { hostInstallPath, boxInstallPath: hostInstallPath, revision: plugin.revision });
    }
    return paths;
  }

  const boxKey = boxKeyFor(box, env);
  const prior = owners.get(box) ?? Promise.resolve();
  const pending = prior.catch(() => {}).then(async () => {
    const files = [];
    const activePrefixes: string[] = [];
    const manifestKeyByPrefix = new Map<string, string>();
    for (const plugin of activePlugins) {
      const id = cursorPluginId(plugin.id);
      const rev12 = String(plugin.revision).slice(0, 12);
      const prefix = packagePath(`${id}-${rev12}`);
      const hostInstallPath = resolve(plugin.installPath);
      const boxInstallPath = `${BOX_PLUGINS_ROOT}/${prefix}`;
      activePrefixes.push(prefix);
      paths.set(id, { hostInstallPath, boxInstallPath, revision: plugin.revision });
      const prefixEntries = [];
      for (const file of plugin.files ?? []) {
        const rel = packagePath(file.path);
        const boxRelativePath = `${prefix}/${rel}`;
        prefixEntries.push(`${rel}:${file.sha256}`);
        files.push({
          prefix,
          hostInstallPath,
          relativePath: rel,
          boxRelativePath,
          sha256: file.sha256,
        });
      }
      prefixEntries.sort();
      manifestKeyByPrefix.set(prefix, createHash('sha256').update(prefixEntries.join('\n')).digest('hex'));
    }

    const soleActiveTurn = () => (!turn && activePluginTurns.size === 0)
      || (turn && activePluginTurns.size === 1 && activePluginTurns.has(turn));
    const canSweep = soleActiveTurn();

    const publishedStorePath = join(resolvedState, 'box-published.json');
    const publishedStore = await readJson(publishedStorePath, { version: 1, boxes: {} }) as Published;
    const knownForBox = new Set(Array.isArray(publishedStore.boxes?.[boxKey]) ? publishedStore.boxes[boxKey] : []);
    const verifiedForBox = verifiedPrefixesByBox.get(box);
    const cachedPrefixes = [];
    const unverifiedPrefixes: string[] = [];
    for (const prefix of activePrefixes) {
      const entry = !forceVerify && verifiedForBox ? verifiedForBox.get(prefix) : undefined;
      if (entry && entry.manifestKey === manifestKeyByPrefix.get(prefix) && typeof entry.statFingerprint === 'string' && entry.statFingerprint) {
        cachedPrefixes.push(prefix);
      } else {
        unverifiedPrefixes.push(prefix);
      }
    }
    const activePrefixSet = new Set(activePrefixes);
    const hasPotentialRetired = canSweep
      && Date.now() >= cleanupRetryAt
      && [...knownForBox].some(name => RETIRED_BOX_PREFIX_PATTERN.test(name) && !activePrefixSet.has(name));

    if (cachedPrefixes.length === 0 && unverifiedPrefixes.length === 0 && !hasPotentialRetired) {
      return paths;
    }

    const [ctx, cancel] = library.createContext().withCancel();
    const timer = setTimeout(() => cancel(new Error('Cursor plugin synchronization timed out')), files.length ? 120_000 : 10_000);
    const { shellExecutorResource, buildHostShellArgs } = library.getComputerRecoveryBindings();
    // Each run follows ensureShell() or the sweep's resource lookup.
    let shell: FileShell;
    const ensureShell = async () => {
      if (shell) return shell;
      const connection = await box.ensureReady(ctx, options.getAgentId?.());
      shell = connection.remoteAccessor.get(shellExecutorResource);
      return shell;
    };
    const run = async (command: string) => {
      const result = await shell.execute(ctx, buildHostShellArgs({
        command,
        name: 'python3',
        workingDirectory: '/workspace',
        toolCallId: `cursor-plugins-sync-${randomUUID()}`,
      }));
      if (result.result?.case !== 'success' || result.result.value.exitCode !== 0) {
        throw new Error('Cursor plugin synchronization failed on the execution node');
      }
      return result.result.value.stdout;
    };

    try {
      // Cheap per-turn integrity probe for cached prefixes: verifies 0555/0444 sealing and
      // inode/size/mtime/ctime fingerprint without reading file contents or rewriting metadata.
      if (cachedPrefixes.length) {
        await ensureShell();
        const quickResult: Fields = JSON.parse(await run(
          `python3 -c ${quote(quickCheckPrefixes)} ${quote(BOX_PLUGINS_ROOT)} ${quote(JSON.stringify(cachedPrefixes))}`,
        ));
        for (const prefix of cachedPrefixes) {
          const expected = verifiedForBox?.get(prefix)?.statFingerprint;
          if (!expected || quickResult?.[prefix] !== expected) {
            verifiedForBox?.delete(prefix);
            unverifiedPrefixes.push(prefix);
          }
        }
      }

      const unverifiedSet = new Set(unverifiedPrefixes);
      const filesToCheck = files.filter(file => unverifiedSet.has(file.prefix));

      if (filesToCheck.length) {
        const needsPublishedRecord = unverifiedPrefixes.some(prefix => !knownForBox.has(prefix));
        if (needsPublishedRecord) {
          // Record intent before uploading so interrupted uploads are still tracked for reclamation.
          await mutateBoxPublished(resolvedState, boxes => {
            const next = new Set(Array.isArray(boxes[boxKey]) ? boxes[boxKey] : []);
            for (const prefix of unverifiedPrefixes) next.add(prefix);
            boxes[boxKey] = [...next].sort();
          });
        }
        await ensureShell();
        await run(`python3 -c ${quote(ensureRootDir)} ${quote(BOX_PLUGINS_ROOT)}`);
        const manifestName = `.manifest-${randomUUID()}.json`;
        const manifestPayload = {
          files: filesToCheck.map(({ boxRelativePath, sha256 }) => ({ path: boxRelativePath, sha256 })),
          prefixes: unverifiedPrefixes,
        };
        await box.uploadFile(ctx, options.getAgentId?.(), `${BOX_PLUGINS_ROOT}/${manifestName}`, Buffer.from(JSON.stringify(manifestPayload)));
        const checkResult: { missing?: unknown; unsealed?: unknown; fingerprints?: Fields } = JSON.parse(await run(
          `python3 -c ${quote(checkFromManifest)} ${quote(BOX_PLUGINS_ROOT)} ${quote(manifestName)}`,
        ));
        const missing = new Set(Array.isArray(checkResult?.missing) ? checkResult.missing : []);
        const prefixesToSeal = new Set(Array.isArray(checkResult?.unsealed) ? checkResult.unsealed : []);
        const fingerprints = { ...(checkResult?.fingerprints && typeof checkResult.fingerprints === 'object' ? checkResult.fingerprints : {}) };
        for (const file of filesToCheck) {
          if (!missing.has(file.boxRelativePath)) continue;
          const bytes = await readVerifiedHostFile(file.hostInstallPath, file.relativePath, file.sha256);
          const stagingName = `.upload-${randomUUID()}`;
          const targetTmpName = `.pub-${randomUUID()}`;
          await box.uploadFile(ctx, options.getAgentId?.(), `${BOX_PLUGINS_ROOT}/${stagingName}`, bytes);
          await run(
            `python3 -c ${quote(publishFile)} ${quote(BOX_PLUGINS_ROOT)} ${quote(stagingName)} ${quote(file.boxRelativePath)} ${quote(file.sha256)} ${quote(targetTmpName)}`,
          );
          prefixesToSeal.add(file.prefix);
        }
        if (prefixesToSeal.size) {
          const sealResult: { fingerprints?: Fields } = JSON.parse(await run(
            `python3 -c ${quote(sealPrefixes)} ${quote(BOX_PLUGINS_ROOT)} ${quote(JSON.stringify([...prefixesToSeal]))}`,
          ));
          if (sealResult?.fingerprints && typeof sealResult.fingerprints === 'object') {
            Object.assign(fingerprints, sealResult.fingerprints);
          }
        }
        let verified = verifiedPrefixesByBox.get(box);
        if (!verified) {
          verified = new Map();
          verifiedPrefixesByBox.set(box, verified);
        }
        for (const prefix of unverifiedPrefixes) {
          if (typeof fingerprints[prefix] === 'string' && fingerprints[prefix]) {
            verified.set(prefix, {
              manifestKey: manifestKeyByPrefix.get(prefix),
              statFingerprint: fingerprints[prefix],
            });
          } else {
            verified.delete(prefix);
          }
        }
      }

      if (hasPotentialRetired) {
        const runSweep = async () => {
          const latest = await readJson(manifestPath, { plugins: [] }) as PluginManifest;
          const currentStore = await readJson(publishedStorePath, { version: 1, boxes: {} }) as Published;
          const publishedForBox = Array.isArray(currentStore.boxes?.[boxKey]) ? currentStore.boxes[boxKey] : [];
          const keep = new Set([
            ...activePrefixes,
            ...(latest.plugins ?? []).map(p => `${p.id}-${String(p.revision).slice(0, 12)}`),
          ]);
          const retired = publishedForBox.filter(name => RETIRED_BOX_PREFIX_PATTERN.test(name) && !keep.has(name));
          if (!retired.length) return;
          if (!soleActiveTurn()) return;
          if (!shell) {
            const accessor = box.mcpResourceAccessor
              ? await box.mcpResourceAccessor(ctx)
              : (await box.ensureReady(ctx, options.getAgentId?.())).remoteAccessor;
            shell = accessor.get(shellExecutorResource);
          }
          if (!soleActiveTurn()) return;
          await run(`python3 -c ${quote(ensureRootDir)} ${quote(BOX_PLUGINS_ROOT)}`);
          const retireManifestName = `.retire-${randomUUID()}.json`;
          await box.uploadFile(ctx, options.getAgentId?.(), `${BOX_PLUGINS_ROOT}/${retireManifestName}`, Buffer.from(JSON.stringify(retired)));
          await run(`python3 -c ${quote(removeRetiredFromManifest)} ${quote(BOX_PLUGINS_ROOT)} ${quote(retireManifestName)}`);
          const retiredSet = new Set(retired);
          const verified = verifiedPrefixesByBox.get(box);
          if (verified) {
            for (const name of retired) verified.delete(name);
          }
          await mutateBoxPublished(resolvedState, boxes => {
            const remaining = (Array.isArray(boxes[boxKey]) ? boxes[boxKey] : []).filter(name => !retiredSet.has(name));
            if (remaining.length) boxes[boxKey] = remaining;
            else Reflect.deleteProperty(boxes, boxKey);
          });
        };
        sweep = runSweep().catch(() => {
          cleanupRetryAt = Date.now() + 5 * 60_000;
          console.error('[cursor-plugins] Box cleanup deferred');
        }).finally(() => { sweep = undefined; });
        await sweep;
      }

      return paths;
    } finally {
      clearTimeout(timer);
      cancel();
    }
  });
  owners.set(box, pending);
  return pending;
}

const emptySkillCache = () => ({ fetchedAt: Date.now(), currentUserId: null, skills: [], authBlocked: [] });

async function readManifestWithFallback(hostDataDir: string, resolvedState: string, pinned: PluginManifest | undefined) {
  const manifestPath = join(resolvedState, 'cursor-plugins-manifest.json');
  if (pinned) {
    const revKeys = (pinned.plugins ?? [])
      .filter(p => p?.id && p?.revision)
      .map(p => `${p.id}/${String(p.revision).slice(0, 12)}`);
    if (!revKeys.length || await allRevisionDirsExist(hostDataDir, revKeys)) {
      return pinned;
    }
  }
  return await readJson(manifestPath, { plugins: [] }) as PluginManifest;
}

/**
 * Pin ONE single-generation plugin snapshot (skillCache + Box paths) per turn.
 * Repeated resolveRules() calls in the same turn return the pinned snapshot instead of overwriting it.
 * Plugin sync is best-effort: if leasing or Box sync fails, logs the error, releases any leases,
 * hides plugin skills for this turn, and allows the Bot turn to proceed normally.
 */
export async function prepareTurnCursorPlugins(
  options: BoxOptions,
  library: FileLibrary,
  {
    host = defaultHostDataDir(),
    dataDir,
    stateDir,
    env = process.env,
    log = console.warn,
  }: SyncOptions = {},
): Promise<Paths> {
  const turn = pluginTurn.getStore();
  const hostDataDir = resolve(host);
  const resolvedState = resolveStateDir({ stateDir, dataDir, hostDataDir, env });
  if (turn && activePluginTurns.has(turn)) {
    if (turn.cursorPluginsPreparing) return turn.cursorPluginsPreparing;
    turn.cursorPluginsPreparing = (async () => {
      try {
        const manifest = await readManifestWithFallback(hostDataDir, resolvedState, currentPinnedPluginManifest());
        const index = manifest.skillCache ?? await readJson(join(hostDataDir, 'plugin-skills', 'cache.json'), null);
        const paths = await syncCursorPluginFiles(options, library, {
          host: hostDataDir,
          dataDir,
          stateDir: resolvedState,
          env,
          turn,
          manifest,
        });
        turn.cursorPlugins = { index, paths, manifest };
        return paths;
      } catch (error) {
        if (turn.leasedHostRevisions?.length && turn.leasedHostDataDir) {
          const leased = turn.leasedHostRevisions;
          const dir = turn.leasedHostDataDir;
          const leaseState = turn.leasedStateDir;
          turn.leasedHostRevisions = null;
          turn.leasedHostDataDir = null;
          turn.leasedStateDir = null;
          await releaseHostLeases(dir, leased, { stateDir: leaseState ?? undefined, log });
        }
        log(`[cursor-plugins] skipping plugin skills for this turn: ${(error as { message?: unknown }).message}`);
        const degraded: NonNullable<Turn['cursorPlugins']> = { index: emptySkillCache(), paths: new Map(), manifest: { plugins: [] } };
        turn.cursorPlugins = degraded;
        return degraded.paths;
      }
    })();
    return turn.cursorPluginsPreparing;
  }
  try {
    return await syncCursorPluginFiles(options, library, { host: hostDataDir, dataDir, stateDir: resolvedState, env, turn });
  } catch (error) {
    log(`[cursor-plugins] skipping plugin skills: ${(error as { message?: unknown }).message}`);
    return new Map();
  }
}
