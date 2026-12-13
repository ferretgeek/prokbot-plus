// Build outside the release tree. Only explicitly managed outputs may be replaced.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const output = mkdtempSync(join(tmpdir(), 'prokbot-ts-'));
const write = process.argv.includes('--write');
try {
  // Browser type imports can emit shared .mts files. Keep the Node build authoritative.
  for (const config of ['tsconfig.browser.json', 'tsconfig.json']) {
    execFileSync(process.execPath, [tsc, '-p', config, '--noEmit', 'false', '--outDir', output], { stdio: 'inherit' });
  }
  const files = readdirSync(output, { recursive: true })
    .filter(file => file.endsWith('.js') || file.endsWith('.mjs'))
    .map(file => file.replaceAll('\\', '/'));
  // Host and desktop ship separately. Both need the same helper bytes in their own archive.
  const sources = new Map(files.map(file => [file, file]));
  for (const file of files) {
    if (file.startsWith('host/clients/shared/')) sources.set(file.replace(/^host\//, 'mac/'), file);
  }
  const managed = [...readFileSync('.gitattributes', 'utf8').matchAll(/^(\S+) linguist-generated=true$/gm)]
    .map(match => match[1]);
  for (const file of new Set([...sources.keys(), ...managed])) {
    if (!sources.has(file) || !managed.includes(file)) {
      throw new Error(`Missing TypeScript source or .gitattributes entry for ${file}`);
    }
    if (file.startsWith('host/runtime/reliability/') || file === 'host/runtime/codex-prompt.mjs') {
      throw new Error(`Cannot generate pinned runtime files: ${file}`);
    }
  }
  for (const [file, source] of sources) {
    const bytes = readFileSync(join(output, source));
    if (write) writeFileSync(file, bytes);
    else if (!bytes.equals(readFileSync(file))) throw new Error(`Stale ${file}. Run pnpm build:ts.`);
  }
  console.log(`${write ? 'Built' : 'Verified'} ${sources.size} generated files.`);
} finally {
  rmSync(output, { recursive: true, force: true });
}
