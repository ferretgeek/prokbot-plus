import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
// Grok Bot 1.11.1 universal helper: Swift Array<String> backing the stdio
// peer policy, one entry in each architecture. The UID/signature checks stay intact.
// The Apple Silicon and Intel downloads carry separately signed builds of the same
// universal helper, with the team at the same offsets.
const digests = new Set([
    '4df400af2c05b7681aee56fbc8e51e584342d46f1f9d73dca5529f1538175b3d', // darwin-arm64 DMG
    '5ef2f5071b04d569bb96a3c2535f6b98471b95012e3385dbb63ff6913b00f3a0', // darwin-x64 DMG
]);
const teamOffsets = [0x2abbb0, 0x79c480];
export async function patchNativeHelperTeam(filename, teamId) {
    if (!/^[A-Z0-9]{10}$/.test(teamId))
        throw new Error('Computer helper requires a certificate Team ID');
    const bytes = await readFile(filename);
    if (!digests.has(createHash('sha256').update(bytes).digest('hex')))
        throw new Error('Unsupported computer helper binary');
    for (const offset of teamOffsets) {
        if (bytes.subarray(offset, offset + 10).toString() !== 'DCNK4UB866' || bytes[offset + 15] !== 0xea)
            throw new Error('Computer helper peer policy fingerprint mismatch');
        bytes.write(teamId, offset, 'ascii');
    }
    await writeFile(filename, bytes);
    return { trustedTeam: teamId, architectures: ['x86_64', 'arm64'], sameUserRequired: true, signatureRequired: true };
}
