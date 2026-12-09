import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withCursorPluginLeaseLock } from '../server/cursor-plugins.mjs';
import { readJson } from '../server/storage.mjs';
import { packageId, packagePath } from '../server/package-files.mjs';

// compose.memory.yaml mounts host-data/plugins read-only at this exact path on same-machine Boxes.
export const MOUNTED_PLUGINS_ROOT = '/data/runtime/host-data/plugins';
// Managed remote/unmounted mirror stays outside /workspace (like /home/box/.grokbot-apps).
export const BOX_PLUGINS_ROOT = '/home/box/.grokbot-plugins';

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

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
 def is_sealed(dfd):
  if stat.S_IMODE(os.fstat(dfd).st_mode)!=0o555: return False
  with os.scandir(dfd) as it:
   for entry in it:
    if entry.is_symlink(): raise ValueError('unexpected symlink in plugin dir')
    if entry.is_dir(follow_symlinks=False):
     sub=os.open(entry.name, DIR_FLAGS, dir_fd=dfd)
     try:
      if not is_sealed(sub): return False
     finally: os.close(sub)
    else:
     ffd=os.open(entry.name, FILE_FLAGS, dir_fd=dfd)
     try:
      if stat.S_IMODE(os.fstat(ffd).st_mode)!=0o444: return False
     finally: os.close(ffd)
  return True
 unsealed=[]
 for prefix in prefixes:
  try:
   pfd=open_chain(root_fd, [prefix], create=False, writable=False)
  except FileNotFoundError:
   continue
  try:
   if not is_sealed(pfd): unsealed.append(prefix)
  finally:
   os.close(pfd)
 print(json.dumps({'missing': missing, 'unsealed': unsealed}))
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
 for prefix in prefixes:
  pfd=open_chain(root_fd, [prefix], create=False, writable=False)
  try: seal_fd(pfd)
  finally: os.close(pfd)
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

const pluginTurn = new AsyncLocalStorage();
const pinnedPluginManifest = new AsyncLocalStorage();
const activePluginTurns = new Set();
const activeHostLeasesByDir = new Map();
const owners = new WeakMap();
let leaseQueue = Promise.resolve();
let publishedStoreQueue = Promise.resolve();
let sweep;
let cleanupRetryAt = 0;

export function withPinnedPluginManifest(manifest, callback) {
  return pinnedPluginManifest.run(manifest, callback);
}

export function currentPinnedPluginManifest() {
  return pinnedPluginManifest.getStore();
}

function defaultHostDataDir(env = process.env) {
  return resolve(env?.SAND_DATA_ROOT ?? join(env?.GROKBOT_STATE_DIR ?? '/research/state', 'host-data'));
}

async function writeAtomicJson(destination, payload, mode = 0o600) {
  await mkdir(join(destination, '..'), { recursive: true, mode: 0o755 });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode });
  await chmod(temporary, mode);
  await rename(temporary, destination);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function verifyRevisionDirsExist(hostDataDir, revKeys) {
  const base = join(resolve(hostDataDir), 'plugins', 'cursor-plugins');
  for (const revKey of revKeys) {
    const [id, rev12, ...extra] = String(revKey).split('/');
    if (!id || !rev12 || extra.length) throw new Error(`Invalid plugin revision lease key: ${revKey}`);
    const dirPath = join(base, packageId(id), packagePath(rev12));
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Plugin revision directory unavailable for lease: ${revKey}`);
    }
  }
}

async function flushActiveHostLeasesLocked(hostDataDir, verifyRevKeys = []) {
  const key = resolve(hostDataDir);
  if (verifyRevKeys.length) await verifyRevisionDirsExist(key, verifyRevKeys);
  const path = join(key, 'plugin-skills', 'active-leases.json');
  const existing = await readJson(path, null);
  const holders = {};
  if (existing && typeof existing === 'object') {
    if (existing.holders && typeof existing.holders === 'object') {
      for (const [pidKey, list] of Object.entries(existing.holders)) {
        const pid = Number(pidKey);
        if (!isPidAlive(pid) || !Array.isArray(list)) continue;
        holders[String(pid)] = [...new Set(list.filter(item => typeof item === 'string' && item))].sort();
      }
    } else if (Array.isArray(existing.revisions) && isPidAlive(existing.pid)) {
      holders[String(existing.pid)] = [...new Set(existing.revisions.filter(item => typeof item === 'string' && item))].sort();
    }
  }
  const counts = activeHostLeasesByDir.get(key);
  const ownRevisions = counts ? [...counts.keys()].sort() : [];
  if (ownRevisions.length) holders[String(process.pid)] = ownRevisions;
  else delete holders[String(process.pid)];
  const merged = [...new Set(Object.values(holders).flat())].sort();
  await writeAtomicJson(path, { version: 2, pid: process.pid, holders, revisions: merged }, 0o600);
}

/**
 * Acquire ref-counted Host revision leases under the cross-process lease lock shared with
 * admin materializer pruning. Verifies every revision directory still exists on disk before
 * recording the lease and fails closed on any verification or persistence error.
 */
export async function acquireHostLeases(hostDataDir, revKeys) {
  const uniqueKeys = [...new Set((revKeys ?? []).filter(item => typeof item === 'string' && item))];
  if (!uniqueKeys.length) return;
  const dirKey = resolve(hostDataDir);
  const op = leaseQueue.catch(() => {}).then(() =>
    withCursorPluginLeaseLock(dirKey, async () => {
      let counts = activeHostLeasesByDir.get(dirKey);
      if (!counts) {
        counts = new Map();
        activeHostLeasesByDir.set(dirKey, counts);
      }
      for (const key of uniqueKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
      try {
        await flushActiveHostLeasesLocked(dirKey, uniqueKeys);
      } catch (error) {
        for (const key of uniqueKeys) {
          const count = counts.get(key) ?? 0;
          if (count <= 1) counts.delete(key);
          else counts.set(key, count - 1);
        }
        if (counts.size === 0) activeHostLeasesByDir.delete(dirKey);
        throw error;
      }
    }),
  );
  leaseQueue = op.catch(() => {});
  return op;
}

/** Release ref-counted Host revision leases under the cross-process lease lock. */
export async function releaseHostLeases(hostDataDir, revKeys) {
  const uniqueKeys = [...new Set((revKeys ?? []).filter(item => typeof item === 'string' && item))];
  if (!uniqueKeys.length) return;
  const dirKey = resolve(hostDataDir);
  const op = leaseQueue.catch(() => {}).then(() =>
    withCursorPluginLeaseLock(dirKey, async () => {
      const counts = activeHostLeasesByDir.get(dirKey);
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
      if (counts.size === 0) activeHostLeasesByDir.delete(dirKey);
      if (changed) await flushActiveHostLeasesLocked(dirKey);
    }),
  );
  leaseQueue = op.catch(() => {});
  return op.catch(() => {});
}

function boxKeyFor(box, env = process.env) {
  const described = box?.describe?.();
  if (typeof described?.host === 'string' && described.host.trim()) return `remote:${described.host.trim()}`;
  if (typeof env?.GROKBOT_EXECUTION_URL === 'string' && env.GROKBOT_EXECUTION_URL.trim()) {
    return `url:${env.GROKBOT_EXECUTION_URL.trim()}`;
  }
  return 'default';
}

function mutateBoxPublished(hostDataDir, mutator) {
  const storePath = join(hostDataDir, 'plugin-skills', 'box-published.json');
  const next = publishedStoreQueue.catch(() => {}).then(async () => {
    const state = await readJson(storePath, { version: 1, boxes: {} });
    if (!state.boxes || typeof state.boxes !== 'object') state.boxes = {};
    const result = await mutator(state.boxes);
    await writeAtomicJson(storePath, { version: 1, boxes: state.boxes }, 0o600);
    return result;
  });
  publishedStoreQueue = next;
  return next;
}

/** True when the execution desktop reads host-data/plugins through the read-only mount. */
export function pluginsMountedOnBox(pluginsRoot, env = process.env) {
  return env?.GROKBOT_HOST_MEMORY_MOUNTS === '1'
    && !env?.GROKBOT_EXECUTION_URL
    && resolve(pluginsRoot) === MOUNTED_PLUGINS_ROOT;
}

/** Deterministic Box-readable install root for a materialized Cursor plugin. */
export function resolvePluginBoxInstallPath(plugin, { hostDataDir, env = process.env } = {}) {
  const hostInstallPath = resolve(plugin.installPath);
  const pluginsRoot = join(resolve(hostDataDir ?? defaultHostDataDir(env)), 'plugins');
  if (pluginsMountedOnBox(pluginsRoot, env)) return hostInstallPath;
  const prefix = packagePath(`${packageId(plugin.id)}-${String(plugin.revision).slice(0, 12)}`);
  return `${BOX_PLUGINS_ROOT}/${prefix}`;
}

/** Track all Harness runs (parent turns and subagents) so Box sweeps and Host lease releases wait until completion. */
export function wrapCursorPluginTurns(createRunShell) {
  return (...args) => {
    const shell = createRunShell(...args);
    return {
      ...shell,
      async run(...runArgs) {
        const turn = { leasedHostRevisions: null, leasedHostDataDir: null };
        activePluginTurns.add(turn);
        try {
          if (sweep) await sweep;
          return await pluginTurn.run(turn, () => shell.run(...runArgs));
        } finally {
          activePluginTurns.delete(turn);
          if (turn.leasedHostRevisions?.length && turn.leasedHostDataDir) {
            await releaseHostLeases(turn.leasedHostDataDir, turn.leasedHostRevisions);
          }
        }
      },
    };
  };
}

export function currentCursorPlugins() {
  return pluginTurn.getStore()?.cursorPlugins;
}

export function recordShadowedPluginSubagents(keys) {
  const turn = pluginTurn.getStore();
  if (!turn) return;
  turn.shadowedPluginSubagents = new Set(keys);
}

export function isPluginSubagentShadowedInTurn(key) {
  return Boolean(key && pluginTurn.getStore()?.shadowedPluginSubagents?.has(key));
}

async function readVerifiedHostFile(installPath, relativePath, expectedSha256) {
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
 * O_CREAT|O_EXCL|O_NOFOLLOW inode-verified publish, 0555/0444 sealing, and per-Box
 * persisted published-version tracking for reliable idle-only reclamation.
 */
export async function syncCursorPluginFiles(
  options,
  library,
  {
    host = defaultHostDataDir(),
    env = process.env,
    turn = pluginTurn.getStore(),
    manifest: preloadedManifest,
  } = {},
) {
  const box = options?.remoteBox;
  if (!host || !box) return new Map();
  const hostDataDir = resolve(host);
  const manifestPath = join(hostDataDir, 'plugin-skills', 'cursor-plugins-manifest.json');
  const manifest = preloadedManifest ?? await readJson(manifestPath, { plugins: [] });
  const activePlugins = manifest.plugins ?? [];
  const paths = new Map();

  const revKeys = activePlugins.map(plugin => `${plugin.id}/${String(plugin.revision).slice(0, 12)}`);
  if (turn && activePluginTurns.has(turn) && revKeys.length && !turn.leasedHostRevisions) {
    // Register Host revision leases for BOTH mounted and remote turns (FileSkillStore reads Host files).
    // Fail closed if lease persistence fails so an unprotected snapshot is never published to the turn.
    await acquireHostLeases(hostDataDir, revKeys);
    turn.leasedHostRevisions = revKeys;
    turn.leasedHostDataDir = hostDataDir;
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
    const activePrefixes = [];
    for (const plugin of activePlugins) {
      const id = packageId(plugin.id);
      const rev12 = String(plugin.revision).slice(0, 12);
      const prefix = packagePath(`${id}-${rev12}`);
      const hostInstallPath = resolve(plugin.installPath);
      const boxInstallPath = `${BOX_PLUGINS_ROOT}/${prefix}`;
      activePrefixes.push(prefix);
      paths.set(id, { hostInstallPath, boxInstallPath, revision: plugin.revision });
      for (const file of plugin.files ?? []) {
        const rel = packagePath(file.path);
        files.push({
          prefix,
          hostInstallPath,
          relativePath: rel,
          boxRelativePath: `${prefix}/${rel}`,
          sha256: file.sha256,
        });
      }
    }

    const soleActiveTurn = () => (!turn && activePluginTurns.size === 0)
      || (turn && activePluginTurns.size === 1 && activePluginTurns.has(turn));
    const canSweep = soleActiveTurn();

    // Read previously published prefixes for this Box from persistent Host state (survives Host GC).
    const publishedStore = await readJson(join(hostDataDir, 'plugin-skills', 'box-published.json'), { version: 1, boxes: {} });
    const knownForBox = new Set(Array.isArray(publishedStore.boxes?.[boxKey]) ? publishedStore.boxes[boxKey] : []);

    if (!files.length && (!canSweep || knownForBox.size === 0)) return paths;

    const [ctx, cancel] = library.createContext().withCancel();
    const timer = setTimeout(() => cancel(new Error('Cursor plugin synchronization timed out')), files.length ? 120_000 : 10_000);
    const { shellExecutorResource, buildHostShellArgs } = library.getComputerRecoveryBindings();
    let shell;
    const run = async command => {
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
      if (files.length) {
        // Record intent before uploading so interrupted uploads are still tracked for reclamation.
        await mutateBoxPublished(hostDataDir, boxes => {
          const next = new Set(Array.isArray(boxes[boxKey]) ? boxes[boxKey] : []);
          for (const prefix of activePrefixes) next.add(prefix);
          boxes[boxKey] = [...next].sort();
        });
        const connection = await box.ensureReady(ctx, options.getAgentId?.());
        shell = connection.remoteAccessor.get(shellExecutorResource);
        await run(`python3 -c ${quote(ensureRootDir)} ${quote(BOX_PLUGINS_ROOT)}`);
        const manifestName = `.manifest-${randomUUID()}.json`;
        const manifestPayload = {
          files: files.map(({ boxRelativePath, sha256 }) => ({ path: boxRelativePath, sha256 })),
          prefixes: activePrefixes,
        };
        await box.uploadFile(ctx, options.getAgentId?.(), `${BOX_PLUGINS_ROOT}/${manifestName}`, Buffer.from(JSON.stringify(manifestPayload)));
        const checkResult = JSON.parse(await run(
          `python3 -c ${quote(checkFromManifest)} ${quote(BOX_PLUGINS_ROOT)} ${quote(manifestName)}`,
        ));
        const missing = new Set(Array.isArray(checkResult?.missing) ? checkResult.missing : []);
        const prefixesToSeal = new Set(Array.isArray(checkResult?.unsealed) ? checkResult.unsealed : []);
        for (const file of files) {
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
          await run(`python3 -c ${quote(sealPrefixes)} ${quote(BOX_PLUGINS_ROOT)} ${quote(JSON.stringify([...prefixesToSeal]))}`);
        }
      }

      if (canSweep && Date.now() >= cleanupRetryAt) {
        const runSweep = async () => {
          const latest = await readJson(manifestPath, { plugins: [] });
          const currentStore = await readJson(join(hostDataDir, 'plugin-skills', 'box-published.json'), { version: 1, boxes: {} });
          const publishedForBox = Array.isArray(currentStore.boxes?.[boxKey]) ? currentStore.boxes[boxKey] : [];
          const keep = new Set([
            ...activePrefixes,
            ...(latest.plugins ?? []).map(p => `${p.id}-${String(p.revision).slice(0, 12)}`),
          ]);
          const retired = publishedForBox.filter(name => /^[a-z][a-z0-9-]{0,63}-[0-9a-f]{12}$/.test(name) && !keep.has(name));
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
          await mutateBoxPublished(hostDataDir, boxes => {
            const remaining = (Array.isArray(boxes[boxKey]) ? boxes[boxKey] : []).filter(name => !retiredSet.has(name));
            if (remaining.length) boxes[boxKey] = remaining;
            else delete boxes[boxKey];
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

/**
 * Pin ONE single-generation plugin snapshot (skillCache + Box paths) per turn.
 * Repeated resolveRules() calls in the same turn return the pinned snapshot instead of overwriting it.
 */
export async function prepareTurnCursorPlugins(
  options,
  library,
  { host = defaultHostDataDir(), env = process.env } = {},
) {
  const turn = pluginTurn.getStore();
  if (turn && activePluginTurns.has(turn)) {
    if (turn.cursorPluginsPreparing) return turn.cursorPluginsPreparing;
    const hostDataDir = resolve(host);
    turn.cursorPluginsPreparing = (async () => {
      const manifest = currentPinnedPluginManifest()
        ?? await readJson(join(hostDataDir, 'plugin-skills', 'cursor-plugins-manifest.json'), { plugins: [] });
      const index = manifest.skillCache ?? await readJson(join(hostDataDir, 'plugin-skills', 'cache.json'), null);
      const paths = await syncCursorPluginFiles(options, library, { host: hostDataDir, env, turn, manifest });
      turn.cursorPlugins = { index, paths, manifest };
      return paths;
    })().catch(async error => {
      if (turn.leasedHostRevisions?.length && turn.leasedHostDataDir) {
        const leased = turn.leasedHostRevisions;
        const dir = turn.leasedHostDataDir;
        turn.leasedHostRevisions = null;
        turn.leasedHostDataDir = null;
        await releaseHostLeases(dir, leased);
      }
      delete turn.cursorPluginsPreparing;
      throw error;
    });
    return turn.cursorPluginsPreparing;
  }
  return syncCursorPluginFiles(options, library, { host: resolve(host), env, turn });
}
