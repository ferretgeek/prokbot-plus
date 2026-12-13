"""Tiny, offline release fixtures. Run: python -I -B -S ci/test_release_packages.py"""
from contextlib import redirect_stderr, redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location('release_packages', Path(__file__).with_name('release-packages.py'))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


def packet(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name, data in files:
            z.writestr(zipfile.ZipInfo(name), data)
    return buf.getvalue()


def files_at(out): return {p.name: p.read_bytes() for p in out.iterdir()}
def checksum_lines(files):
    return b''.join(hashlib.sha256(d).hexdigest().encode() + b'  ' + n.encode() + b'\n'
                    for n, d in sorted(files.items()) if n.endswith('.zip'))


class Packages(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix='prokbot-release-fixture-')
        cls.addClassCleanup(temp.cleanup)
        cls.base = Path(temp.name).resolve()
        cls.repo = cls.base / 'public-source'
        cls.repo.mkdir()
        cls.real_git = staticmethod(r.git)
        g = lambda *a, **kw: r.git(cls.repo, *a, **kw)
        g('init', '-q', '--initial-branch=unborn', '--template=')
        g('config', 'core.fileMode', 'false')
        g('config', 'core.bigFileThreshold', '1')
        paths = set(r.COMMON[:-1] + r.TOOLS + r.EXECUTABLES) | {
            f'{n}/{leaf}' for n in ('host', 'windows', 'mac', 'linux', 'ios', 'android', 'web')
            for leaf in ('README.md', 'README.en.md', 'extra.fixture')
        } | {'docs/extra.fixture', 'ci/not-shipped', '.gitattributes', '.gitignore', 'windows/setup.bat'}
        policy = r.verifier()
        payloads = {n: f'{n}\n'.encode() for n in paths} | {n: b'synthetic helper ' + n.encode() for n in policy.HELPERS} | {
            '.gitattributes': b'* text=auto eol=lf\n*.bat text eol=crlf\n*.apk binary\n',
            '.gitignore': b'ignored.fixture\n', 'windows/setup.bat': b'@echo synthetic\r\n',
            policy.SHELL: packet([('AndroidManifest.xml', b'fixture')])}
        payloads[policy.MANIFEST] = json.dumps({'shell': {'path': policy.SHELL,
            'sha256': hashlib.sha256(payloads[policy.SHELL]).hexdigest()}}).encode()
        for n, data in payloads.items():
            (cls.repo / n).parent.mkdir(parents=True, exist_ok=True)
            (cls.repo / n).write_bytes(data)
        cls.pins = cls.base / 'public-helper-pins.txt'
        cls.pins.write_bytes(b''.join(hashlib.sha256(payloads[n]).hexdigest().encode() + b'  ' + n.encode() + b'\n'
                                      for n in sorted(policy.HELPERS)))
        g('add', '--', '.')
        g('update-index', '--chmod=+x', '--', *r.EXECUTABLES)
        tree = g('write-tree').strip().decode()
        hdr = dict(GIT_AUTHOR_NAME='F', GIT_AUTHOR_EMAIL='f@x.invalid', GIT_COMMITTER_NAME='F',
                   GIT_COMMITTER_EMAIL='f@x.invalid', GIT_AUTHOR_DATE='2001-02-03T04:05:06+00:00',
                   GIT_COMMITTER_DATE='2001-02-03T04:05:06+00:00')
        def commit(msg, *parents):
            kw = r.invocation(cls.repo, ('commit-tree', tree, *parents, '-m', msg))
            kw['env'].update(hdr)
            return subprocess.run(**kw, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, check=True).stdout.strip().decode()
        cls.sha, cls.other = commit('snapshot'), commit('unrelated')
        cls.tip = commit('later', '-p', cls.sha)
        (cls.repo / 'ignored.fixture').write_bytes(b'ignored')
        cls.payloads = payloads

    def setUp(self):
        self.index_before = (self.repo / '.git/index').read_bytes()
        tmp = tempfile.TemporaryDirectory(dir=self.base, prefix='case-')
        self.addCleanup(tmp.cleanup)
        self.out, self.tracking_tip = Path(tmp.name) / 'release', self.tip
        def fixture_git(repo, *args, **kw):
            if args == ('rev-parse', '--verify', 'HEAD^{commit}'):
                return self.sha.encode() + b'\n'
            if args == ('show-ref', '--verify', '--hash', 'refs/remotes/origin/main'):
                return self.tracking_tip.encode() + b'\n'
            if args[0] == 'status':
                return (self.real_git(repo, 'diff', '--cached', '--name-only', '-z', self.sha, '--')
                        + self.real_git(repo, 'diff-files', '--name-only', '-z')
                        + self.real_git(repo, 'ls-files', '-oz', '--exclude-standard'))
            return self.real_git(repo, *args, **kw)
        ctx = patch.object(r, 'git', side_effect=fixture_git)
        ctx.start()
        self.addCleanup(ctx.stop)

    def test_release_reproducibility_provenance_and_tamper_guards(self):
        with patch.dict(os.environ, TZ='EST5EDT', GIT_DIR='not-the-fixture'), redirect_stdout(io.StringIO()) as report:
            self.assertEqual(r.release(self.repo, self.sha, self.out, helper_sums=self.pins), self.tip)
        self.assertIn('verified packages=7', report.getvalue())
        data = files_at(self.out)
        expected = {'host': {'host'}, 'windows': {'windows', 'mac'}, 'mac': {'mac'},
                    'linux': {'linux', 'mac', 'host/bin/grokbot-tailcat', 'host/bin/linux-arm64/grokbot-tailcat'},
                    'ios': {'ios'}, 'android': {'android', 'windows', 'mac'}, 'web': {'web', 'android', 'windows', 'mac'}}
        common = {'LICENSE', 'NOTICE', 'README.md', 'README.en.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'docs'}
        self.assertEqual((set(data), data['SHA256SUMS.txt']),
                         ({f'prokbot-plus-{k}.zip' for k in expected} | {'SHA256SUMS.txt'}, checksum_lines(data)))
        for key, roots in expected.items():
            with zipfile.ZipFile(io.BytesIO(data[f'prokbot-plus-{key}.zip'])) as z:
                files = {n for n in z.namelist() if not n.endswith('/')}
                self.assertEqual((z.comment.decode(), files),
                                 (self.sha, {n for n in self.payloads if any(n == rt or n.startswith(rt + '/') for rt in common | roots)}))
                for n in files.intersection(r.EXECUTABLES):
                    self.assertEqual(z.getinfo(n).external_attr >> 16, 0o100755)
        other = self.out.with_name('second')
        with patch.dict(os.environ, TZ='JST-9'):
            r.release(self.repo, self.sha, other)
            r.release(self.repo, self.sha, self.out, verify_only=True)
        self.assertEqual((data, (self.repo / '.git/index').read_bytes()), (files_at(other), self.index_before))

        with zipfile.ZipFile(self.out / 'prokbot-plus-host.zip', 'a') as z:
            z.writestr('host/extra.txt', b'uncommitted')
        (self.out / r.SUMS).write_bytes(checksum_lines(files_at(self.out)))
        with self.assertRaisesRegex(r.ReleaseError, 'bytes differ'):
            r.release(self.repo, self.sha, self.out, verify_only=True)

        existing, bad_pins, pfail, col_out = (self.out.with_name(n) for n in ('existing', 'bad-pins.txt', 'pfail', 'col'))
        existing.mkdir()
        (existing / 'prokbot-plus-android.zip').write_bytes(b'owned')
        for verify, err in ((False, 'nothing was overwritten'), (True, 'exactly seven')):
            with self.assertRaisesRegex(r.ReleaseError, err):
                r.release(self.repo, self.sha, existing, verify_only=verify)
        bad_pins.write_bytes(b'0' * 64 + b'  host/bin/grokbot-tailcat\n')
        with redirect_stderr(io.StringIO()) as err, self.assertRaisesRegex(r.ReleaseError, 'content policy'):
            r.release(self.repo, self.sha, pfail, helper_sums=bad_pins)
        self.assertTrue('category=helper-digest' in err.getvalue() and not pfail.exists())
        col, orig = col_out / 'prokbot-plus-windows.zip', r.check_layout
        with patch.object(r, 'check_layout', side_effect=lambda *a: (orig(*a), col.write_bytes(b'foreign'))), \
             self.assertRaises(FileExistsError):
            r.release(self.repo, self.sha, col_out)
        self.assertEqual(files_at(col_out), {col.name: b'foreign'})

        fail = lambda err, commit=self.sha, ref='refs/remotes/origin/main': self.assertRaisesRegex(
            r.ReleaseError, err, r.release, self.repo, commit, self.out.with_name('x'), pushed_ref=ref)
        fail('full commit', 'HEAD')
        fail('at the requested commit', self.other)
        fail('remote-tracking', self.sha, 'refs/heads/main')
        self.tracking_tip = self.other
        fail('not proven reachable')
        self.tracking_tip = self.tip

        dirty, attrs = self.repo / 'untracked.fixture', self.repo / '.git/info/attributes'
        dirty.write_bytes(b'dirt')
        fail('not clean')
        dirty.unlink()
        self.real_git(self.repo, 'update-index', '--skip-worktree', '--', 'README.md')
        fail('certify a clean checkout')
        self.real_git(self.repo, 'update-index', '--no-skip-worktree', '--', 'README.md')
        attrs.parent.mkdir(exist_ok=True)
        attrs.write_bytes(b'* export-ignore\n')
        fail('override committed')
        attrs.unlink()

        recs = self.real_git(self.repo, 'ls-tree', '-rtz', self.sha, '--', *r.COMMON, *r.PACKAGES).split(b'\0')[:-1]
        for kind in ('missing', 'mode', 'disallowed'):
            tree = [(b'100644' + rec[6:] if kind == 'mode' and rec.endswith(b'\tmac/patchers/desktop/node_modules/.bin/asar') else rec)
                    for rec in recs if not (kind == 'missing' and rec.endswith(b'\twindows/patchers/desktop/original.mjs'))]
            if kind == 'disallowed':
                tree.append(b'100644 blob ' + b'0' * 40 + b'\tandroid/dist/other.apk')
            with patch.object(r, 'git', return_value=b'\0'.join(tree) + b'\0'), self.assertRaises(r.ReleaseError):
                r.inventory(self.repo, self.sha, r.verifier())
        for files, comment, exp, reason in (([('docs/tool', b'x')], self.tip, {'docs/tool': 0o100755}, 'commit comment'),
                                            ([('docs/tool', b'x')], self.sha, {'docs/tool': 0o100755}, 'member mode'),
                                            ([], self.sha, {'docs/tool': 0o100755}, 'missing committed')):
            buf = io.BytesIO(packet(files))
            with zipfile.ZipFile(buf, 'a') as z:
                z.comment = comment.encode()
            with self.assertRaisesRegex(r.ReleaseError, reason):
                r.check_layout(buf, self.out.with_suffix('.zip'), self.sha, exp)


if __name__ == '__main__':
    unittest.main()
