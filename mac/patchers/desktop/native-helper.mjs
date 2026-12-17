import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Grok Bot 1.12.1 universal helper: Swift Array<String> backing the stdio
// peer policy, one entry in each architecture. The UID/signature checks stay intact.
// The Apple Silicon and Intel downloads carry separately signed builds of the same
// universal helper, with the team at the same offsets.
const digests = new Set([
  'e8c38d21c687f552cabc821d7fe496f3850cc446ec333fbf63b55ad631f02fe0', // darwin-arm64 DMG
  '3cffa24d25583af71c45a3202688693ef6099e3ed201cab84f5db4bdc7152b43', // darwin-x64 DMG
]);
const teamOffsets = [0x358b00, 0x9763c0];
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
