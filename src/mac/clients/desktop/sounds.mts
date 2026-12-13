import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';

const assets: Record<string, string> = {
  'ping-1-open-blip': 'tmp-1-open-blip-D1y74m9N.wav',
  'ping-2-tick': 'tmp-2-tick-DY1KrPne.wav',
  'ping-3-double-tick': 'tmp-3-double-tick-CdEXJqnB.wav',
  'ping-4-chime-a': 'tmp-4-chime-a-CH10PUxT.wav',
  'ping-5-chime-b': 'tmp-5-chime-b-B3aR0Am-.wav',
};
export const LINUX_SOUND_PLAYERS = ['pw-play', 'paplay', 'aplay'];

type Playback = { platform?: NodeJS.Platform; spawnImpl?: typeof spawn };
type PlayerOptions = Playback & { players?: readonly string[]; onChild?(child: ChildProcess): void };

export function spawnSoundPlayer(file: string, { platform = process.platform, spawnImpl = spawn, players = LINUX_SOUND_PLAYERS, onChild = () => {} }: PlayerOptions = {}) {
  if (platform === 'win32') {
    // Windows has no command-line player; the system SoundPlayer reads the path from the environment.
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '(New-Object System.Media.SoundPlayer $env:GROKBOT_SOUND_FILE).PlaySync()'],
      { stdio: 'ignore', windowsHide: true, env: { ...process.env, GROKBOT_SOUND_FILE: file } });
    onChild(child);
    return child;
  }
  if (platform === 'linux') {
    const startAt = (index: number) => {
      if (index >= players.length) return null;
      const child = spawnImpl(players[index], [file], { stdio: 'ignore' });
      onChild(child);
      child.once('error', (error: NodeJS.ErrnoException) => {
        if (error?.code === 'ENOENT') startAt(index + 1);
      });
      return child;
    };
    return startAt(0);
  }
  const child = spawnImpl('/usr/bin/afplay', [file], { stdio: 'ignore' });
  onChild(child);
  return child;
}

export async function createSounds(profile: string, payload: string, { platform = process.platform, spawnImpl = spawn }: Playback = {}) {
  const directory = path.join(profile, 'notification-sounds');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const filename of Object.values(assets)) {
    await writeFile(path.join(directory, filename), await readFile(path.join(payload, 'renderer/assets', filename)), { mode: 0o600 });
  }
  const children = new Set<ChildProcess>();
  const track = (child: ChildProcess) => {
    children.add(child);
    child.once('exit', () => children.delete(child));
    child.once('error', () => children.delete(child));
  };
  return {
    play(sound: string) {
      if (!assets[sound]) return;
      const file = path.join(directory, assets[sound]);
      spawnSoundPlayer(file, { platform, spawnImpl, onChild: track });
    },
    stop() { for (const child of children) child.kill(); children.clear(); },
  };
}
