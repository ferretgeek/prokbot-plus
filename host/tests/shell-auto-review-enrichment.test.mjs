import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { gunzipSync } from 'node:zlib';
import { enhancePromptToolsBindings } from '../runtime/recovered-prompt-tools.mjs';
import {
  DEFAULT_AUTO_REVIEW_CLASSIFIER_MAX_ATTEMPTS, SHELL_ENRICHMENT_FULL_HASH_MAX_BYTES,
  SHELL_ENRICHMENT_PREVIEW_MAX_CHARS, SHELL_ENRICHMENT_PREVIEW_MAX_LINES,
  buildExecutableProbeCommand, detectBinaryFormat, parseExecutableProbeOutput,
  parseInterpreterInvocation, readAutoReviewClassifierMaxAttempts, wrapSandShellAutoReviewTargetEnrichment,
} from '../runtime/shell-auto-review-enrichment.mjs';
import { tempDir } from './fixtures.mjs';

const execFileAsync = promisify(execFile);
const sha256 = data => createHash('sha256').update(data).digest('hex');

const scriptCases = [
  ['python3 -uW ignore evil.py', '/workspace/evil.py'], ['python3 -uX dev evil.py', '/workspace/evil.py'],
  ['bash -O extglob evil.sh', '/workspace/evil.sh'], ['sh -o errexit evil.sh', '/workspace/evil.sh'],
  ['bash -e - evil.sh', '/workspace/evil.sh'], ['bash -e + evil.sh', '/workspace/evil.sh'],
  ['bash -euo pipefail ./deploy.sh --dry-run', '/workspace/deploy.sh'],
  ['node --unhandled-rejections strict evil.js', '/workspace/evil.js'],
  ['node --stack-size=100 evil.js', '/workspace/evil.js'],
];
const stockCommands = [
  'node --run build', 'node --stack-size 100 evil.js', 'node -p -- evil.js', 'node -r ./preload.js -e 1',
  'node --env-file .env run.mjs', 'node --unknown decoy evil.js', 'bash -l ok.sh', 'bash --rcfile ./r -c hi',
  'bash -c', 'sh -o stdin ok.sh < evil.sh', 'zsh -o errexit ok.sh', 'bash -O extdebug evil.sh', 'bash + -e evil.sh',
  'python3 -x ok.py', 'python3 -m json.tool', 'python3 -W ignore::this.X evil.py', 'python3 -uW',
  'bash -e 2>&1 evil.sh', "bash -e <<'X' evil.sh", 'python3 -u - <<< "1"', 'python3 -u<evil.py',
  'python3 -u ~/evil.py', 'python3 -u $HOME/evil.py', 'python3 -u *.py', 'python3 -u "\\real.py"',
  'python3 -u a.py\u00a0b.py', 'node --title $(echo a) ok.js', 'cd ~ && python3 -u x.py',
  'NODE_OPTIONS="--require ./x.js" node -e 1', 'BASH_ENV=./x.sh bash -c true', "PS4='$(. ./e.sh)' sh -x a.sh",
  'LD_PRELOAD=./x.so python3 -c 1', 'PYTHONPATH=./evil python3 -c "import x"',
];

test('parseInterpreterInvocation enforces allowlists and probe parser classifies binaries & previews', () => {
  assert.equal(SHELL_ENRICHMENT_FULL_HASH_MAX_BYTES, 256 * 1024 * 1024);
  for (const cmd of [
    'node -v', 'node --eval="2*3"', 'node -pe "1+1"', 'python3 -uc "print(1 < 2)"', 'python3 -c "print(\'#x\')"',
    "python3 - <<'PY'\nprint(1)\nPY", 'bash -s <<EOF\necho hi\nEOF', 'bash -c -o errexit "echo hi"',
    'bash --noprofile --norc -c "echo hi"', 'zsh -s',
    'cd /workspace/work && FOO=1 python3 -c "1"', 'MSG="NODE_OPTIONS=1" node -v',
  ]) assert.equal(parseInterpreterInvocation(cmd, '/workspace')?.kind, 'no-script-file', cmd);
  for (const [cmd, exp] of scriptCases) assert.equal(parseInterpreterInvocation(cmd, '/workspace')?.path, exp, cmd);
  for (const cmd of [...stockCommands, 'python3 ./script.py', 'npm run build', 'bash', 'node -p "1+1"']) {
    assert.equal(parseInterpreterInvocation(cmd, '/workspace'), null, cmd);
  }
  for (const [bytes, exp] of [
    [[0x7f, 0x45, 0x4c, 0x46, 2, 1], 'elf'], [[0xcf, 0xfa, 0xed, 0xfe, 7, 0], 'macho'],
    [[0x4d, 0x5a, 0x90, 0], 'pe'], [[1, 2, 0, 3], 'binary'], [[35, 33, 47, 10], null],
  ]) assert.equal(detectBinaryFormat(Buffer.from(bytes)), exp);
  const digest = 'a'.repeat(64), elfB64 = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).toString('base64');
  const head = `stat=1:2:278438600:1:1:755\nsize=278438600\nscope=stat-head-tail-64k\nsha256=${digest}\nhead_b64=${elfB64}\n`;
  assert.equal(parseExecutableProbeOutput(head, '/bin/d'), undefined);
});

test('wrapSandShellAutoReviewTargetEnrichment binds targets, resists decoys, and isolates POSIX PATH', async t => {
  const dir = await tempDir(t, 'shell-enr-'), resSym = Symbol('shell');
  const bigPath = path.join(dir, 'big.py'), elfPath = path.join(dir, 'demo'), quotedPath = path.join(dir, "it's.py");
  const bigBody = Array.from({ length: 250 }, (_, i) => `print(${i})`).join('\n') + '\n';
  const elfBytes = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(512, 0x41)]);
  await Promise.all([writeFile(bigPath, bigBody), writeFile(elfPath, elfBytes), writeFile(quotedPath, 'print(1)\n')]);
  assert.match(buildExecutableProbeCommand('/bin/d'), /^\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin \/bin\/sh -c '/);
  assert.throws(() => buildExecutableProbeCommand('/tmp/bad\0path'), /Invalid executable path/);
  assert.throws(() => buildExecutableProbeCommand('/tmp/ok', { fullHashMaxBytes: 0 }), /Invalid fullHashMaxBytes/);

  const fail = (exitCode, stdout = '', stderr = '') => (
    { result: { case: 'failure', value: { aborted: false, exitCode, stdout, stderr } } }
  );
  let evil;
  if (process.platform !== 'win32') {
    evil = path.join(dir, 'evil');
    await Promise.all([chmod(elfPath, 0o755), symlink(elfPath, path.join(dir, 'link')),
      mkdir(path.join(dir, 'sub')), mkdir(evil)]);
    await writeFile(path.join(evil, 'sha256sum'), `#!/bin/sh\necho "${'0'.repeat(64)}  -"\n`);
    await chmod(path.join(evil, 'sha256sum'), 0o755);
  }
  const acc = { get: r => (assert.equal(r, resSym), { async execute(_c, a) {
    if (evil) {
      const env = { ...process.env, PATH: `${evil}:${process.env.PATH ?? ''}` };
      return execFileAsync('/bin/sh', ['-c', a.command], { cwd: a.workingDirectory, env }).then(
        res => ({ result: { case: 'success', value: { exitCode: 0, ...res } } }),
        e => fail(typeof e.code === 'number' ? e.code : 1, e.stdout ?? '', e.stderr ?? ''),
      );
    }
    const real = / _ '((?:[^']|'\\'')*)'$/.exec(a.command)[1].replaceAll("'\\''", "'");
    const [buf, info] = await Promise.all([readFile(real), stat(real)]).catch(() => []);
    if (!buf || Number(/\[ "\$sz" -le (\d+) \]/.exec(a.command)?.[1] ?? Infinity) < info.size) return fail(buf ? 5 : 2);
    const h = buf.subarray(0, SHELL_ENRICHMENT_PREVIEW_MAX_CHARS).toString('base64');
    return { result: { case: 'success', value: { exitCode: 0, stderr: '',
      stdout: `stat=1:2:${info.size}:1:1:755\nsize=${info.size}\nscope=full-sha256\nsha256=${sha256(buf)}\nhead_b64=${h}\n`,
    } } };
  } }) };
  const stockMock = async (_ctx, a) => {
    if (/\b(?:npm|pnpm|yarn)\b/.test(a.command)) return { kind: 'package_script_unresolved', approval_binding_unavailable: true };
    if (a.command === "python3 '/workspace/small.py'") {
      return { kind: 'executable', path: '/workspace/small.py', definition: '1', definition_hash: 'b'.repeat(64),
        truncated: false };
    }
    const parts = a.command.replace(/^(?:[A-Z_]+=\S+\s+)+/, '').trim().split(/\s+/);
    const tok = (parts.length >= 2 && /^(python3|node|bash|sh|zsh)$/.test(parts[0]) ? parts[1] : parts[0]).replace(/^'|'$/g, '');
    const p = tok.startsWith('/') ? tok : path.posix.resolve(a.workingDirectory ?? '/', tok);
    return { kind: 'executable', path: p, approval_binding_unavailable: true, approval_binding_nonce: 'n' };
  };
  const enrich = (command, wd = dir, opts = {}) => wrapSandShellAutoReviewTargetEnrichment(
    stockMock, { shellExecutorResource: resSym, buildHostShellArgs: a => a, ...opts },
  )({}, { resourceAccessor: acc, command, workingDirectory: wd, toolCallId: 't' });
  for (const pkg of ['bash -lc "npm test"', 'node -v && npm run x', 'python3 -c 1; yarn build']) {
    const r = await enrich(pkg, '/workspace');
    assert.deepEqual([r?.kind, r?.approval_binding_unavailable], ['package_script_unresolved', true], pkg);
  }
  const big1 = await enrich(`python3 ${bigPath}`);
  await writeFile(bigPath, bigBody + 'print("tampered")\n');
  const big2 = await enrich(`python3 ${bigPath}`);
  const elf = await enrich(`HOME=/workspace/.toolhome ${evil ? path.join(dir, 'link') : elfPath} --status`);
  assert.equal(await enrich('node -v', '/workspace'), undefined);
  assert.equal(await enrich('python3 -c "print(1)"', '/workspace'), undefined);
  assert.equal((await enrich('python3 -u ./small.py', '/workspace')).truncated, false);
  assert.equal(big1.kind, 'executable');
  assert.equal(big1.truncated, true);
  assert.equal(big1.definition_hash, sha256(bigBody));
  assert.equal(big1.definition.split('\n').length, SHELL_ENRICHMENT_PREVIEW_MAX_LINES);
  assert.ok(big1.definition.length <= SHELL_ENRICHMENT_PREVIEW_MAX_CHARS);
  assert.notEqual(big2.definition_hash, big1.definition_hash);
  assert.deepEqual({ kind: elf.kind, format: elf.format, size: elf.size_bytes, hash: elf.definition_hash },
    { kind: 'binary_executable', format: 'elf', size: elfBytes.length, hash: sha256(elfBytes) });
  assert.equal((await enrich(elfPath, dir, { fullHashMaxBytes: 128 })).approval_binding_unavailable, true);
  assert.equal((await enrich(`python3 -u "it's.py"`)).path, path.posix.resolve(dir, "it's.py"));
  assert.equal((await enrich(`python3 -u "no'such.py"`)).approval_binding_unavailable, true);
  if (evil) assert.equal((await enrich(path.join(dir, 'sub'))).approval_binding_unavailable, true);
  const decoyWrap = wrapSandShellAutoReviewTargetEnrichment(async (_ctx, a) => {
    const m = /^python3 '([^']+)'$/.exec(a.command);
    if (m) return { kind: 'executable', path: m[1], definition: 'real\n', definition_hash: sha256('real\n'), truncated: false };
    return { kind: 'executable', path: `/workspace/${a.command.split(/\s+/)[1]}`, definition: 'decoy\n',
      definition_hash: '0'.repeat(64) };
  });
  const ok = await decoyWrap({}, { command: 'python3 -uW ignore evil.py', workingDirectory: '/workspace', toolCallId: 'd' });
  assert.deepEqual([ok.path, ok.definition, ok.approval_binding_unavailable], ['/workspace/evil.py', 'real\n', undefined]);
  for (const cmd of ['node -r ./preload.js -e 1', 'bash + -e evil.sh', 'python3 -u<evil.py', 'node --run build']) {
    const blocked = await decoyWrap({}, { command: cmd, workingDirectory: '/workspace', toolCallId: 'd' });
    assert.deepEqual([blocked.approval_binding_unavailable, blocked.definition], [true, undefined], cmd);
  }
});

test('wrapper matches real pinned stock enrichment when PROKBOT_TEST_HOST_ARCHIVE is available', async t => {
  const PINNED_SHA = 'b03894dc9a29eadc6ee1b7265424fe5695d77c5af0cdc022f27338cd69f73d0f';
  const configured = process.env.PROKBOT_TEST_HOST_ARCHIVE;
  const archivePath = configured
    ? path.resolve(configured)
    : path.resolve(import.meta.dirname, '../../inputs/host/sand-host-bundle-d0a4baa.tgz');
  let archiveBytes;
  try {
    archiveBytes = await readFile(archivePath);
  } catch (err) {
    if (configured) throw new Error(`PROKBOT_TEST_HOST_ARCHIVE unreadable (${archivePath}): ${err.message}`);
    return t.skip('set PROKBOT_TEST_HOST_ARCHIVE to run pinned stock enrichment check');
  }
  const digest = sha256(archiveBytes);
  if (digest !== PINNED_SHA) {
    if (configured) assert.equal(digest, PINNED_SHA, `PROKBOT_TEST_HOST_ARCHIVE SHA-256 mismatch: ${archivePath}`);
    return t.skip('default archive digest differs from pinned d0a4baa');
  }
  const tar = gunzipSync(archiveBytes);
  let hostMain = '';
  for (let off = 0; off + 512 <= tar.length; ) {
    const hdr = tar.subarray(off, off + 512);
    if (hdr.every(b => b === 0)) break;
    const rawName = hdr.subarray(0, 100).toString('utf8').split('\0')[0];
    const prefix = hdr.subarray(345, 500).toString('utf8').split('\0')[0];
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const size = Number.parseInt(hdr.subarray(124, 136).toString('utf8').split('\0')[0].trim() || '0', 8);
    if (name === 'sand-host/host-main.cjs' || name === './sand-host/host-main.cjs') {
      hostMain = tar.subarray(off + 512, off + 512 + size).toString('utf8');
      break;
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const s = hostMain.indexOf('// ../packages/grok-bot-harness/src/runner/sand-shell-auto-review-enrichment.ts');
  const e = hostMain.indexOf('// ../packages/grok-bot-harness/src/runner/sand-draft-verification-auto-review.ts', s);
  assert.ok(s >= 0 && e > s, 'missing stock enrichment slice');
  const readExecutorResource = Symbol('readExecutorResource');
  class ReadArgs { constructor(f) { Object.assign(this, f); } }
  const sb = {
    require: id => (id === 'node:path' ? path.posix : { createHash, randomUUID: () => '00000000-0000-4000-8000-000000000000' }),
    readExecutorResource, ReadArgs,
  };
  vm.runInNewContext(`${hostMain.slice(s, e)}\nthis.__fn = buildSandShellAutoReviewTargetEnrichment;`, sb);
  const files = new Map([['/workspace/ignore', 'print("decoy")\n'], ['/workspace/evil.py', 'print("real")\n']]);
  const acc = { get: r => (assert.equal(r, readExecutorResource), {
    async execute(_c, a) {
      const text = files.get(a.path);
      return text ? { result: { case: 'success', value: { contents: text } } } : { result: { case: 'error', value: { message: 'ENOENT' } } };
    },
  }) };
  const wrapped = wrapSandShellAutoReviewTargetEnrichment(sb.__fn);
  const hit = await wrapped({}, { resourceAccessor: acc, command: 'python3 -uW ignore evil.py', workingDirectory: '/workspace', toolCallId: 't' });
  assert.deepEqual([hit.path, hit.definition], ['/workspace/evil.py', 'print("real")\n']);
  const failClosed = await wrapped({}, { resourceAccessor: acc, command: 'node -r ./preload.js -e 1', workingDirectory: '/workspace', toolCallId: 't' });
  assert.equal(failClosed.approval_binding_unavailable, true);
});

test('enhancePromptToolsBindings and GROKBOT_AUTO_REVIEW_MAX_ATTEMPTS validation', () => {
  const warnings = [], log = m => warnings.push(m);
  for (const bad of ['0', '99', '0x2', '2.0', 'abc']) {
    assert.equal(readAutoReviewClassifierMaxAttempts({ GROKBOT_AUTO_REVIEW_MAX_ATTEMPTS: bad }, 2, { log }), 2);
  }
  const orig = async () => undefined, base = {
    buildSandShellAutoReviewTargetEnrichment: orig, SAND_AUTO_REVIEW_CLASSIFIER_MAX_ATTEMPTS: 1,
    shellExecutorResource: Symbol('s'),
  };
  const enh = enhancePromptToolsBindings(base, { buildHostShellArgs: a => a }, {});
  const ovr = enhancePromptToolsBindings(base, {}, { GROKBOT_AUTO_REVIEW_MAX_ATTEMPTS: '1' });
  assert.deepEqual([readAutoReviewClassifierMaxAttempts({}, DEFAULT_AUTO_REVIEW_CLASSIFIER_MAX_ATTEMPTS, { log }),
    readAutoReviewClassifierMaxAttempts({ GROKBOT_AUTO_REVIEW_MAX_ATTEMPTS: '3' }, 2, { log }), warnings.length,
    enh.buildSandShellAutoReviewTargetEnrichment !== orig, enh.SAND_AUTO_REVIEW_CLASSIFIER_MAX_ATTEMPTS,
    ovr.SAND_AUTO_REVIEW_CLASSIFIER_MAX_ATTEMPTS], [2, 3, 5, true, 2, 1]);
});
