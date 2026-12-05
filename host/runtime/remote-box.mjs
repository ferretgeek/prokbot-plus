import { posix } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Map a box daemon endpoint onto the split-mode execution gateway URL.
 *  Primary exec (1337) -> /exec, window router (1339) -> /windows,
 *  fork exec-daemons (14000+) -> /exec-fork/<index>. Local mode (no URL) is unchanged.
 */
export function executionGatewayBaseUrl(endpoint, env = process.env) {
  const root = env.GROKBOT_EXECUTION_URL?.trim().replace(/\/+$/, '');
  if (!root) return `http://${endpoint.host}:${endpoint.port}`;
  const port = Number(endpoint.port);
  if (port === 1339) return `${root}/windows`;
  if (port >= 14000 && port < 15000) return `${root}/exec-fork/${port - 14000}`;
  return `${root}/exec`;
}

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 12 * 1024;
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const reader = `import os,sys,json,base64,stat
p=sys.argv[1];offset=int(sys.argv[2])
with open(p,'rb') as f:
 s=os.fstat(f.fileno())
 if not stat.S_ISREG(s.st_mode): raise ValueError('not a regular file')
 if s.st_size>${MAX_FILE_BYTES}: raise ValueError('file exceeds download limit')
 f.seek(offset);chunk=f.read(${CHUNK_BYTES})
 print(json.dumps({'identity':[s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns],'data':base64.b64encode(chunk).decode()}))`;

/** Keep the original Exec/window protocol; replace assumptions about shared local files. */
export function installRemoteBoxAdapter(bindings, original, env = process.env, extraLoopbackClasses = []) {
  const host = env.GROKBOT_BOX_HOST?.trim();
  if (!host) return { mode: 'in-container' };
  if (!/^[A-Za-z0-9.-]+$/.test(host) && !/^\[[0-9a-f:]+\]$/i.test(host)) throw new Error('GROKBOT_BOX_HOST must be a hostname or IP address');
  const token = env.GROKBOT_BOX_TOKEN || 'local';
  const { LoopbackSandBox, buildHostShellArgs } = bindings;
  const { shellExecutorResource, BoxFileUnreadableError } = original;
  if (!LoopbackSandBox || !buildHostShellArgs || !shellExecutorResource) throw new Error('Remote Box dependencies are missing');
  class RemoteBox extends LoopbackSandBox {
    describe() { return { backend: 'remote-exec', host }; }
    async listBoundForkWindows() {
      return listLiveForkWindows(this);
    }
    async downloadFile(ctx, agentId, boxPath) {
      const resolved = posix.resolve('/workspace', boxPath);
      await this.assertFileReadAllowed(resolved);
      const { remoteAccessor } = await this.ensureReady(ctx, agentId);
      const shell = remoteAccessor.get(shellExecutorResource);
      const chunks = [];
      let identity, size = 0;
      do {
        ctx?.signal?.throwIfAborted();
        const result = await shell.execute(ctx, buildHostShellArgs({
          command: `python3 -c ${quote(reader)} ${quote(resolved)} ${size}`,
          name: 'python3', workingDirectory: '/workspace', toolCallId: `remote-file-${randomUUID()}`,
        }));
        if (result.result?.case !== 'success' || result.result.value.exitCode !== 0) {
          throw new BoxFileUnreadableError(`Remote file could not be read: ${resolved}`);
        }
        let part;
        try { part = JSON.parse(result.result.value.stdout); }
        catch { throw new Error('Remote file response was truncated or invalid'); }
        const stamp = JSON.stringify(part.identity);
        if (identity && identity !== stamp) throw new Error('Remote file changed during download');
        identity = stamp;
        const length = part.identity?.[2];
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_FILE_BYTES || typeof part.data !== 'string') {
          throw new Error('Invalid remote file metadata');
        }
        const chunk = Buffer.from(part.data, 'base64');
        if (chunk.length > CHUNK_BYTES || size + chunk.length > length || (!chunk.length && size < length)) {
          throw new Error('Invalid remote file chunk');
        }
        chunks.push(chunk); size += chunk.length;
        if (size === length) return Buffer.concat(chunks, size);
      } while (size <= MAX_FILE_BYTES);
      throw new Error('Remote file exceeds download limit');
    }
  }
  bindings.createSandBox = options => new RemoteBox({ ...options, host, authToken: token, homeDir: '/home/box' });

  const classes = [LoopbackSandBox, original?.LoopbackSandBox, ...(Array.isArray(extraLoopbackClasses) ? extraLoopbackClasses : [])];
  const patched = [];
  for (const cls of classes) {
    if (cls && !patched.includes(cls) && patchListBoundForkWindows(cls)) patched.push(cls);
  }
  console.error(`[sand-host] remote execution: patched fork-window listing on ${patched.length} SandBox class(es)`);

  const executionUrl = env.GROKBOT_EXECUTION_URL?.trim();
  bindings.formatSandBoxStartupSummary = () => `[sand-host] remote execution desktop: ${host}${executionUrl ? ` via ${executionUrl}` : ''}`;
  return { mode: 'remote-exec', host, maxDownloadBytes: MAX_FILE_BYTES };
}

async function listLiveForkWindows(box) {
  const first = 2;
  const last = 100;
  const timeoutMs = 800;
  const found = [];
  const batchSize = 20;
  const ping = box.pingBoxClassified?.bind(box);
  if (typeof ping !== 'function') return [];
  for (let start = first; start <= last; start += batchSize) {
    const chunk = [];
    for (let i = start; i < start + batchSize && i <= last; i++) {
      const endpoint = { host: box.host, port: 14000 + i, authToken: box.authToken };
      chunk.push(
        ping({ signal: AbortSignal.timeout(timeoutMs) }, endpoint, timeoutMs)
          .then(result => result?.outcome === 'ok' ? i : null)
          .catch(() => null),
      );
    }
    const hits = await Promise.all(chunk);
    for (const index of hits) if (index != null) found.push(index);
  }
  if (found.length) {
    console.error(`[sand-host] remote execution: ${found.length} live fork window(s)`);
  }
  return found.sort((a, b) => a - b);
}

function patchListBoundForkWindows(cls) {
  if (typeof cls !== 'function' || typeof cls.prototype !== 'object' || !cls.prototype) return false;
  cls.prototype.listBoundForkWindows = function listBoundForkWindows() {
    return listLiveForkWindows(this);
  };
  return true;
}
