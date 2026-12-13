import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HOST = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HOST / 'release'))
import bytepatch

spec = importlib.util.spec_from_file_location('patch_host', HOST / 'release' / 'patch-host.py')
patch_host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patch_host)


class PinnedPatchTests(unittest.TestCase):
    def test_patch_source_streaming_digest_manifest_and_recipes(self):
        raw = bytes(range(256)) * 8
        target = raw[:300] + b'project addition' + raw[500:]
        recipe = bytepatch.create(raw, target)
        with patch.object(bytepatch, 'digest', wraps=bytepatch.digest) as fp:
            src = bytepatch.PatchSource(raw)
            for _ in range(3):
                out = io.BytesIO()
                src.write_verified(recipe, out)
                self.assertEqual(out.getvalue(), target)
            self.assertEqual(sum(c.args == (raw,) for c in fp.call_args_list), 1)
        for bad in ({'sourceSha256': '0' * 64}, {'targetSha256': '0' * 64}, {'ops': [['copy', 0, len(raw) + 1]]}):
            with self.assertRaises(ValueError):
                src.write_verified({**recipe, **bad}, io.BytesIO())
        buf = bytearray(raw)
        cached, out = bytepatch.PatchSource(buf), io.BytesIO()
        buf[0] ^= 1
        cached.write_verified(recipe, out)
        self.assertEqual(out.getvalue(), target)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            blob, data = root / 'input.bin', raw * 2048
            blob.write_bytes(data)
            with patch.object(Path, 'read_bytes', side_effect=AssertionError('unbounded read')):
                self.assertEqual(bytepatch.file_digest(blob), hashlib.sha256(data).hexdigest())
            rel = root / 'release-reliability'
            rel.mkdir()
            (rel / 'module.mjs').write_bytes(b'prepared')
            (rel / 'manifest.json').write_text(json.dumps({
                'digest': 'a' * 64,
                'files': [{'name': 'module.mjs', 'sha256': hashlib.sha256(b'prepared').hexdigest()}],
            }))
            patch_host.verify_reliability_manifest(root)
            (rel / 'module.mjs').write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'Prepared reliability manifest mismatch: module.mjs'):
                patch_host.verify_reliability_manifest(root)

        stream_path = HOST / 'recipes/host/release-reliability__engine-tool-stream-executor.mjs.gbp.gz'
        adds = b''.join(base64.b64decode(op[1]) for op in bytepatch.load(stream_path)['ops'] if op[0] == 'add')
        self.assertTrue(b'await Promise.allSettled([stream1.throw(e), stream22.close()]' in adds
                        and b'.catch(() => interactionHandler.invocationId)' in adds)

        cfg = os.environ.get('PROKBOT_TEST_HOST_ARCHIVE')
        path = Path(cfg).expanduser() if cfg else HOST.parent / 'inputs/host/sand-host-bundle-d0a4baa.tgz'
        pinned_sha = 'b03894dc9a29eadc6ee1b7265424fe5695d77c5af0cdc022f27338cd69f73d0f'
        if cfg:
            self.assertTrue(path.is_file(), f'PROKBOT_TEST_HOST_ARCHIVE missing: {path}')
            self.assertEqual(bytepatch.file_digest(path), pinned_sha, f'PROKBOT_TEST_HOST_ARCHIVE SHA-256 mismatch: {path}')
        if path.is_file() and bytepatch.file_digest(path) == pinned_sha:
            with tarfile.open(path, 'r:gz') as archive:
                source = archive.extractfile('sand-host/host-main.cjs').read()
            tgt = bytepatch.apply(source, bytepatch.load(
                HOST / 'recipes/host/release-reliability__harness-turn-run-shell.mjs.gbp.gz'))
            self.assertEqual(bytepatch.digest(tgt), 'b402f015e19eae49b730ae202bd6dae3ddd16cc26f82b308a15fef87d13a48bd')


if __name__ == '__main__':
    unittest.main()
