import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'release'))
import data_init


class DataInitTests(unittest.TestCase):
    def test_creates_five_trees_preserves_metadata_and_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'host-data'
            opts = {'trusted_root': root.parent, **({'uid': os.getuid(), 'gid': os.getgid()} if os.name == 'posix' else {})}
            profile = root / 'agents' / 'a1' / 'memory' / 'profile.md'
            profile.parent.mkdir(parents=True)
            profile.write_text('keep', encoding='utf-8')
            agents = root / 'agents'
            if os.name == 'posix':
                agents.chmod(0o711)
                os.utime(agents, ns=(1_700_000_000_000_000_000, 1_700_000_000_000_000_000))
            top_before, before = agents.stat(), profile.stat()
            first = data_init.initialise(root, **opts)
            self.assertEqual((set(first['created']), {p.name for p in root.iterdir()}),
                             (set(data_init.DATA_TREES) - {'agents'}, set(data_init.DATA_TREES)))
            self.assertEqual((profile.read_text(encoding='utf-8'), before.st_ino, before.st_mtime_ns),
                             ('keep', profile.stat().st_ino, profile.stat().st_mtime_ns))
            if os.name == 'posix':
                self.assertEqual((top_before.st_mode, top_before.st_mtime_ns), (agents.stat().st_mode, agents.stat().st_mtime_ns))
                self.assertTrue(all((root / t).stat().st_mode & 0o777 == 0o750 for t in set(data_init.DATA_TREES) - {'agents'}))
            second = data_init.initialise(root, **opts)
            self.assertEqual((second['created'], second['rootCreated']), ([], False))

            bad_root, outside = Path(tmp) / 'bad', Path(tmp) / 'outside'
            bad_root.mkdir()
            outside.mkdir()
            (bad_root / 'agents').write_text('x', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'not a directory'):
                data_init.initialise(bad_root, **opts)
            (bad_root / 'agents').unlink()
            (bad_root / 'agents').symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, 'symlink'):
                data_init.initialise(bad_root, **opts)
            (Path(tmp) / 'runtime').symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, 'symlink'):
                data_init.initialise(Path(tmp) / 'runtime' / 'host-data', **opts)
            self.assertEqual(list(outside.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
