import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Grok Bot 1.9.0 universal helper: Swift Array<String> backing the stdio
// peer policy, one entry in each architecture. The UID/signature checks stay intact.
// The Apple Silicon and Intel downloads carry separately signed builds of the same
// universal helper, with the team at the same offsets.
const digests = new Set([
  '9954ec175b35fbcf6de2a851565030467969fc68717d7f3687284056320fb332', // darwin-arm64 DMG
  '026b03124962e3fb50bb5d39886fa52dcf202eed10d98293e2e51c6d300f6d6b', // darwin-x64 DMG
]);
const teamOffsets = [0x289ad0, 0x7474c0];
export async function patchNativeHelperTeam(filename, teamId) {
  if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new Error('Computer helper requires a certificate Team ID');
  const bytes = await readFile(filename);
  if (!digests.has(createHash('sha256').update(bytes).digest('hex'))) throw new Error('Unsupported computer helper binary');
  for (const offset of teamOffsets) {
    if (bytes.subarray(offset, offset + 10).toString() !== 'DCNK4UB866' || bytes[offset + 15] !== 0xea)
      throw new Error('Computer helper peer policy fingerprint mismatch');
    bytes.write(teamId, offset, 'ascii');
  }
  await writeFile(filename, bytes);
  return { trustedTeam: teamId, architectures: ['x86_64', 'arm64'], sameUserRequired: true, signatureRequired: true };
}
