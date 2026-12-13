import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const fixtureHref = new URL('./memory-extraction-fixture.mjs', import.meta.url).href;
function runChild(mode, policy, seed) {
  const result = spawnSync(process.execPath, [
    `--unhandled-rejections=${policy}`, '--input-type=module', '-e',
    'const f = await import(process.argv[1]); await f.run(...process.argv.slice(2));', fixtureHref, mode, seed,
  ], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, SAND_DISABLE_ANALYTICS: '1', SAND_DISABLE_TELEMETRY: '1' } });
  assert.ifError(result.error);
  return result;
}

const seedEnv = process.env.PROKBOT_TEST_HOST_SEED;
const sources = [['portable', ''], ...(seedEnv ? [['generated Host', seedEnv]] : [])];
for (const [source, seed] of sources) {
  test(`${source}: post-turn memory reset recovers safely while unrelated rejections stay fatal`, () => {
    const ok = runChild('recover', 'strict', seed);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /next memory saved; foreground and evidence errors preserved/);
    assert.equal(ok.stderr.match(/\[memory\]/g)?.length, 1, ok.stderr);
    assert.match(ok.stderr, /ECONNRESET/);
    assert.doesNotMatch(ok.stderr, /private provider detail|incomplete fact/);

    const bad = runChild('unrelated', 'throw', seed);
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stderr, /Error: unrelated rejection during memory extraction/);
    assert.doesNotMatch(bad.stdout, /next memory saved/);
  });
}
