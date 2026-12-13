import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { installLocalPromptPolicy, VOICE_CALL_DIRECTIVE } from '../runtime/prompt-runtime.mjs';
import { promptId } from '../server/prompt-settings.mjs';
import { tempDir } from './fixtures.mjs';

async function withPrompt(t, opts, fn) {
  const dir = await tempDir(t, 'prompt-runtime-'), prev = globalThis.__grokbotPromptPolicy;
  if (opts.voice) await writeFile(join(dir, 'voice.json'), JSON.stringify(opts.voice));
  const runtime = await installLocalPromptPolicy(dir, {}, {
    pollMs: 60_000, memoryRoot: opts.memoryRoot, memoryMounts: Boolean(opts.memoryRoot),
  });
  try { return await fn({ dir, runtime, render: globalThis.__grokbotPromptPolicy.snapshot() }); }
  finally {
    await runtime.close();
    if (prev === undefined) delete globalThis.__grokbotPromptPolicy; else globalThis.__grokbotPromptPolicy = prev;
  }
}

test('memory directive attaches read-only mounts proactively within size limit and skips remote/automation', async t => {
  await withPrompt(t, { memoryRoot: '/data/runtime/host-data/' }, ({ render }) => {
    const parent = render('parent', 'Original'), nearLimit = `Memory\n${'x'.repeat(199_900)}`;
    assert.match(parent, /^Original\n\nMemory access is configured for this turn:/);
    assert.match(parent, /\/data\/runtime\/host-data\/agents[\s\S]*\/data\/runtime\/host-data\/user-memory/);
    assert.match(parent, /Use memory proactively[\s\S]*read-only[\s\S]*Do not repeat an earlier turn's "not mounted"/);
    assert.doesNotMatch(parent, /When asked to read, search, audit, clean, or summarize memory/);
    assert.deepEqual([render('automation', 'Auto'), render('parent', nearLimit)], ['Auto', nearLimit]);
  });
  await withPrompt(t, {}, ({ render }) => assert.equal(render('parent', 'Original'), 'Original'));
});

test('voice directive isolates snapshots, tolerates invalid JSON, and stacks after memory + custom prompt', async t => {
  await withPrompt(t, { voice: { enabled: true, tts: { apiKey: 'fixture' } } }, async ({ dir, runtime, render }) => {
    assert.deepEqual([render('parent', 'Original'), render('automation', 'Auto')],
      [`Original\n\n${VOICE_CALL_DIRECTIVE}`, 'Auto']);
    assert.match(VOICE_CALL_DIRECTIVE, /plain text and do not also put it in SendToUser/);
    for (const body of ['{"enabled":false}', '{']) {
      await writeFile(join(dir, 'voice.json'), body);
      await runtime.refresh();
      assert.match(render('parent', 'Original'), /Voice calls are enabled/);
      assert.equal(globalThis.__grokbotPromptPolicy.snapshot()('parent', 'Original'), 'Original');
    }
  });
  await withPrompt(t, { memoryRoot: '/data/runtime/host-data', voice: { enabled: true } }, async ({ dir, runtime }) => {
    await writeFile(join(dir, 'prompt-settings.json'), JSON.stringify({
      version: 1, entries: { [promptId('parent', 'Original')]: { revisions: [{ number: 1, content: 'Custom' }] } },
    }));
    await runtime.refresh();
    const out = globalThis.__grokbotPromptPolicy.snapshot()('parent', 'Original');
    assert.match(out, /^Custom\n\nMemory access is configured for this turn:[^\n]+\n\nVoice calls are enabled\./);
    assert.ok(out.endsWith(VOICE_CALL_DIRECTIVE));
  });
});
