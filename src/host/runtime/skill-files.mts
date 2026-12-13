import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { materializeSkills } from '../server/skills.mjs';
import { readJson } from '../server/storage.mjs';
import type { FileBox, FileLibrary, FileShell } from './cursor-plugin-files.mjs';

type Snapshot = Awaited<ReturnType<typeof materializeSkills>>;
type Turn = {
  preparing?: Promise<void>;
  managed?: { index: Pick<Snapshot, 'skills' | 'fetchedAt'>; paths: Map<string, string> };
};
type Options = {
  remoteBox?: FileBox & Required<Pick<FileBox, 'mcpResourceAccessor'>>;
  getAgentId?(): string;
};

const root = '/workspace/.grokbot-skills';
const quote = (value: unknown) => `'${String(value).replaceAll("'", "'\\''")}'`;
const checkFiles = `import sys,json,hashlib
from pathlib import Path
root=Path(sys.argv[1]); rows=json.loads(sys.argv[2]); missing=[]
if root.is_symlink(): raise ValueError('unexpected skills link')
root.mkdir(exist_ok=True)
for row in rows:
 p=root/row['path']
 for parent in reversed(p.parents):
  if parent==root or root in parent.parents:
   if parent.is_symlink(): raise ValueError('unexpected skills directory link')
   parent.mkdir(exist_ok=True)
 if p.is_symlink(): raise ValueError('unexpected skills file link')
 if not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest()!=row['sha256']: missing.append(row['path'])
print(json.dumps(missing))`;
const publishFile = `import sys,os,hashlib
from pathlib import Path
source=Path(sys.argv[1]);target=Path(sys.argv[2])
if source.is_symlink() or target.is_symlink() or any(p.is_symlink() for p in target.parents): raise ValueError('unexpected skills link')
if hashlib.sha256(source.read_bytes()).hexdigest()!=sys.argv[3]: raise ValueError('skill file checksum mismatch')
source.chmod(0o444);os.replace(source,target)`;
// Anchor the sweep to real directories, even if the workspace is changed while
// it runs. The fd-based rmtree must not follow links inside a retired tree.
const removeRetired = `import os,shutil,sys,json
retired=set(json.loads(sys.argv[2]))
flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
workspace=os.open(os.path.dirname(sys.argv[1]),flags)
try:
 fd=os.open(os.path.basename(sys.argv[1]),flags,dir_fd=workspace)
except FileNotFoundError:
 sys.exit(0)
if not shutil.rmtree.avoids_symlink_attacks: raise ValueError('unsafe rmtree')
with os.scandir(fd) as entries:
 for entry in entries:
  if entry.name in retired and entry.is_dir(follow_symlinks=False):
   shutil.rmtree(f'/proc/self/fd/{fd}/{entry.name}')`;

const skillTurn = new AsyncLocalStorage<Turn>();
const activeTurns = new Set<Turn>();
let sweep: Promise<void> | undefined;
let syncQueue = Promise.resolve();
let materialization: Promise<unknown> = Promise.resolve();
// Box directories this process already reclaimed. Uploading a version makes it
// eligible again; a failed cleanup waits before the next attempt.
const reclaimed = new Set<string>();
let cleanupRetryAt = 0;

/** The timer and turns must not replace the index out of publication order. */
export function refreshManagedSkills(
  data = process.env.GROKBOT_DATA_DIR ?? process.env.GROKBOT_STATE_DIR ?? '/research/state',
  host = process.env.SAND_DATA_ROOT ?? join(process.env.GROKBOT_STATE_DIR ?? '/research/state', 'host-data'),
) {
  const next = materialization.catch(() => {}).then(() => materializeSkills(data, host));
  materialization = next;
  return next;
}

/** All recovered Harness runs, including native subagents, share the Box workspace. */
export function wrapSkillTurns<A extends unknown[], B extends unknown[], R>(createRunShell: (...args: A) => { run(...args: B): Promise<R> }) {
  return (...args: A) => {
    const shell = createRunShell(...args);
    return { ...shell, async run(...runArgs: B) {
      const turn = {};
      activeTurns.add(turn);
      try {
        // A new run must not use an old prompt while a sweep is in progress.
        if (sweep) await sweep;
        return await skillTurn.run(turn, () => shell.run(...runArgs));
      } finally { activeTurns.delete(turn); }
    } };
  };
}

export function currentManagedSkills() { return skillTurn.getStore()?.managed; }

export async function prepareTurnSkills(options: Options, library: FileLibrary) {
  const turn = skillTurn.getStore();
  if (!turn || !activeTurns.has(turn)) return;
  if (turn.preparing) return turn.preparing;
  turn.preparing = syncQueue.catch(() => {}).then(async () => {
    if (!activeTurns.has(turn)) return;
    const snapshot = await refreshManagedSkills();
    const { skills, fetchedAt } = snapshot;
    const paths = await syncSkillFiles(options, library, snapshot, turn);
    turn.managed = { index: { skills, fetchedAt }, paths };
  });
  syncQueue = turn.preparing;
  await turn.preparing;
}

/** Copy the files from the selected Host versions, not a second catalog read. */
async function syncSkillFiles(options: Options, library: FileLibrary, { skills, files, versionsDir }: Snapshot, turn: Turn) {
  const box = options.remoteBox;
  if (!box) return new Map<string, string>();
  for (const file of files) reclaimed.delete(file.path.slice(0, file.path.indexOf('/')));
  const [ctx, cancel] = library.createContext().withCancel();
  const timer = setTimeout(() => cancel(new Error('Skill synchronization timed out')), files.length ? 60_000 : 5_000);
  let shell: FileShell;
  const { shellExecutorResource, buildHostShellArgs } = library.getComputerRecoveryBindings();
  const run = async (command: string) => {
    const result = await shell.execute(ctx, buildHostShellArgs({ command, name: 'python3', workingDirectory: '/workspace', toolCallId: `skills-sync-${randomUUID()}` }));
    if (result.result?.case !== 'success' || result.result.value.exitCode !== 0) throw new Error('Skill synchronization failed on the execution node');
    return result.result.value.stdout;
  };
  try {
    if (files.length) {
      const connection = await box.ensureReady(ctx, options.getAgentId?.());
      shell = connection.remoteAccessor.get(shellExecutorResource);
      const missing = new Set<unknown>(JSON.parse(await run(`python3 -c ${quote(checkFiles)} ${quote(root)} ${quote(JSON.stringify(files.map(({ path, sha256 }) => ({ path, sha256 }))))}`)));
      for (const file of files.filter(file => missing.has(file.path))) {
        const temporary = `${root}/.upload-${randomUUID()}`;
        await box.uploadFile(ctx, options.getAgentId?.(), temporary, await readFile(file.filename));
        await run(`python3 -c ${quote(publishFile)} ${quote(temporary)} ${quote(`${root}/${file.path}`)} ${quote(file.sha256)}`);
      }
    }
    if (activeTurns.size === 1 && activeTurns.has(turn)) {
      sweep = Promise.resolve().then(async () => {
        // The Host retains every materialized version, including legacy copies.
        // Names in the Box alone are not evidence that a directory is ours.
        const published = await readdir(versionsDir, { withFileTypes: true }).catch(error => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        // Keep both the turn's selection and skills enabled during its upload.
        const dataDir = process.env.GROKBOT_DATA_DIR;
        if (dataDir === undefined) throw new Error('Missing GROKBOT_DATA_DIR for Box cleanup');
        const latest = await readJson(join(dataDir, 'skill-catalog.json'), { skills: [] }) as {
          skills: { id: string; enabled: boolean }[];
        };
        const keep = new Set([...skills.map(skill => skill.id), ...latest.skills.filter(skill => skill.enabled).map(skill => skill.id)]);
        const retired = published.filter(entry => {
          const match = /^([a-z][a-z0-9-]{0,63})-[0-9a-f]{12}$/.exec(entry.name);
          return entry.isDirectory() && match && !keep.has(match[1]);
        }).map(entry => entry.name).filter(name => !reclaimed.has(name));
        if (!retired.length || Date.now() < cleanupRetryAt || !activeTurns.has(turn)) return;
        // Empty catalogs still retire files, but need not start a desktop.
        shell ??= (await box.mcpResourceAccessor(ctx)).get(shellExecutorResource);
        if (activeTurns.has(turn)) {
          await run(`python3 -c ${quote(removeRetired)} ${quote(root)} ${quote(JSON.stringify(retired))}`);
          for (const name of retired) reclaimed.add(name);
        }
      }).catch(() => {
        cleanupRetryAt = Date.now() + 5 * 60_000;
        console.error('[skills] Box cleanup deferred');
      }).finally(() => { sweep = undefined; });
      await sweep;
    }
    return new Map(skills.map(skill => [skill.id, `${root}/${basename(dirname(skill.filePath))}/SKILL.md`]));
  } finally { clearTimeout(timer); cancel(); }
}
