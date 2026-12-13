"""Synthetic-only, single-process regression tests. No files besides source are opened."""
import contextlib
import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import stat
import struct
import unittest
from unittest.mock import patch
import warnings
import zipfile

spec = importlib.util.spec_from_file_location('verify_release', Path(__file__).with_name('verify-release.py'))
v = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v)


def pack(entries=(), comment=b'', sink=None):
    sink = io.BytesIO() if sink is None else sink
    with zipfile.ZipFile(sink, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, data in entries:
            z.writestr(name, data)
        z.comment = comment
    return sink.getvalue()


def record(name, data): return hashlib.sha256(data).hexdigest().encode() + b'  ' + name.encode() + b'\n'
def manifest(apk, path=v.SHELL): return json.dumps({'shell': {'path': path, 'sha256': hashlib.sha256(apk).hexdigest()}}).encode()


def signed_layout(apk):
    end = apk.rindex(v.ZIP[1])
    cd, = struct.unpack_from('<I', apk, end + 16)
    block = struct.pack('<Q', 24) * 2 + b'APK Sig Block 42'
    res = bytearray(apk[:cd] + block + apk[cd:])
    struct.pack_into('<I', res, end + len(block) + 16, cd + len(block))
    return bytes(res)


class Cases(unittest.TestCase):
    def run_cli(self, packages, *, sums=None, rules=None, pin=None, helpers=None, args=(), names=None):
        names = names or [f'sample-{i}.zip' for i in range(len(packages))]
        files = dict(zip(names, packages))
        files['sums'] = b''.join(record(n, p) for n, p in files.items()) if sums is None else sums
        argv = ['--sums', 'sums']
        for flag, data in (('--sensitive-file', rules), ('--shell-manifest', pin), ('--helper-sums', helpers)):
            if data is not None:
                argv += [flag, flag[2:]]
                files[flag[2:]] = data
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = v.main(argv + list(args) + names, lambda p: io.BytesIO(files[str(p)]))
        return rc, out.getvalue(), err.getvalue()

    def ok(self, *packages, **kw): self.assertEqual(self.run_cli(packages, **kw), (0, f'verified packages={len(packages)}\n', ''))
    def bad(self, category, *packages, index=1, **kw): self.assertEqual(self.run_cli(packages, **kw), (1, '', f'category={category} package={index}\n'))

    def test_release_policy_checksums_pins_caps_and_corruption(self):
        a = pack([('docs/README.md', b'ex'), ('ios/recipes/p.gbp.gz', gzip.compress(b'p'))])
        b = pack([('android/shell/gradle/wrapper/gradle-wrapper.jar', pack([('T.class', b'x')]))])
        names = ['example one.zip', 'example-two.zip']
        sums = record(names[1], b).replace(b'  ', b' *').replace(b'\n', b'\r\n') + record(names[0], a).rstrip(b'\n')
        self.ok(a, b, names=names, sums=sums)
        self.bad('checksum-digest', a, b, names=names, sums=record(names[0], a) + record(names[1], a), index=2)
        for bad_sums, cat in ((record(names[0], a) * 2, 'checksum-set'), (record('../x.zip', b), 'unsafe-path'),
                              (b'bad\n', 'checksum-format')):
            self.bad(cat, a, b, sums=bad_sums, names=names, index=0)

        marker, rules = b' Test.[*]\x00\xffEND ', b' Test.[*]\x00\xffEND \r\n\r\nsecond\r'
        for bad_blob in (pack([('d', b'x' * 5 + marker)]), pack([('d', b'second\r')]), pack(comment=marker)):
            with patch.object(v, 'BLOCK', 11):
                self.bad('sensitive-bytes', bad_blob, rules=rules)
        with patch.object(v, 'BLOCK', 11):
            self.ok(pack([('d', marker.strip() + b' SECOND second')]), rules=rules)
            self.bad('private-key', pack([('k', b'12345678-----BEGIN OPENSSH PRIVATE KEY-----')]))
        self.ok(pack([('a', marker[:6]), ('b', marker[6:])]), rules=rules)
        ssh = b'openssh-key-v1\0'
        self.ok(pack([('parser', ssh + b' is public')]))
        self.bad('private-key', pack([('bin', ssh + struct.pack('>I', 4) + b'none' + struct.pack('>I', 4))]))

        for cat, bad_names in (
            ('private-path', ('.GiT/config', '.ssh/', '.env.local', 'team/access-notes.md', 'AuthKey_TEST.p8',
                              'android-signing.json', 'id_ed25519', '\u670d\u52a1\u5668\u8bbf\u95ee.txt')),
            ('client-program', ('payload.iPa', 'Payload/Fake.app/x', 'official/setup', 'client.DMG', 'resources/app.asar', 'client.exe')),
            ('apk', ('build/other.APK', 'android/dist/other.apk')),
            ('unsafe-path', ('../data', '/data', 'C:/data', 'dir\\data', 'alias.')),
        ):
            for n in bad_names:
                c = n.replace('\\', '~')
                self.bad(cat, pack([(c, b'')]).replace(c.encode(), n.encode()))
        for entry in (('x', b'MZfake'), ('d.a', b'\xca\xfe\xba\xbe\0\0\0\x02fake'),
                      ('d.img', b'prefixkoly\0\0\0\x04' + b'\0' * 504),
                      ('d.zip', pack([('Payload/A.app/Info.plist', b'')]))):
            self.bad('client-program', pack([entry]))
        self.ok(pack([('host/.env.example', b'template'), ('mac/clients/desktop/access.js', b'public')]))

        nested = pack([('o', gzip.compress(pack([('i', gzip.compress(b'x' * 40 + b'bound') + gzip.compress(b'ary'))])))])
        with patch.object(v, 'BLOCK', 13):
            self.bad('sensitive-bytes', nested, rules=b'boundary')
        with patch.object(v, 'MAX_DEPTH', 2):
            self.bad('input-limit', nested)

        apk = signed_layout(pack([('AndroidManifest.xml', b'f'), ('assets/x', gzip.compress(b'apk-only'))]))
        pin, pair, other = manifest(apk), [(v.MANIFEST, manifest(apk)), (v.SHELL, apk)], pack([('AndroidManifest.xml', b'other')])
        self.ok(pack(pair), pin=pin)
        for cat, blob, kw in (
            ('sensitive-bytes', pack(pair), {'pin': pin, 'rules': b'apk-only'}), ('shell-manifest', pack(pair), {}),
            ('shell-digest', pack([(v.SHELL, other), (v.MANIFEST, manifest(other))]), {'pin': pin}),
            ('apk', pack([('nested.zip', pack(pair))]), {'pin': pin}), ('apk', pack([('disguised', apk)]), {'pin': pin}),
        ):
            self.bad(cat, blob, **kw)

        helper, data = 'windows/dist/installer/grokbot-setup-stub.exe', b'MZfixture'
        pins = record(helper, data)
        self.ok(pack([(helper, data)]), helpers=pins)
        for cat, blob, kw in (('helper-digest', pack([(helper, data)]), {}),
                              ('helper-digest', pack([(helper, data + b'x')]), {'helpers': pins}),
                              ('client-program', pack([('nested', pack([(helper, data)]))]), {'helpers': pins})):
            self.bad(cat, blob, **kw)

        payload = b'x' * 2048
        blob = pack([('sample', payload)])
        for attr, limit in (('MAX_ZIP', len(blob)), ('MAX_MEMBER', len(payload)), ('MAX_DIRECTORY', 46 + len('sample'))):
            with patch.object(v, attr, limit - 1):
                self.bad('input-limit', blob)
        self.bad('empty-rules', blob, rules=b'\r\n', index=0)
        self.bad('input-limit', blob, args=['--budget-mib', '0'], index=0)

        link, alt = zipfile.ZipInfo('shortcut'), zipfile.ZipInfo('public-file')
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        hidden = struct.pack('<BI', 1, v.zlib.crc32(b'public-file')) + b'renamed'
        alt.extra = struct.pack('<HH', 0x7075, len(hidden)) + hidden
        enc = bytearray(pack([('p', b'f')]))
        for at in (6, enc.index(b'PK\x01\x02') + 8):
            struct.pack_into('<H', enc, at, 1)
        forged = bytearray(pack([('n', b'visible-hidden')]))
        cd = forged.index(b'PK\x01\x02')
        for off, val in ((22, 7), (cd + 24, 7), (14, v.zlib.crc32(b'visible')), (cd + 16, v.zlib.crc32(b'visible'))):
            struct.pack_into('<I', forged, off, val)
        for cat, bad_blob in (
            ('duplicate-entry', pack([('x', b'x'), ('X', b'y')])), ('unsafe-path', pack([(link, b'../public')])),
            ('unsafe-path', pack([(alt, b'x')])), ('zip-format', bytes(enc)), ('zip-format', bytes(forged)),
            ('zip-format', pack([('file', b'f')]) + b'trailing'),
            ('gzip-format', pack([('g.gz', gzip.compress(b'x')[:-4])])),
            ('unsupported-container', pack([('b', b'7z\xbc\xaf\x27\x1c' + b'x')])),
        ):
            self.bad(cat, bad_blob)

        empty, real_zip = pack(), zipfile.ZipFile
        class Pipe(io.BytesIO):
            seek = lambda self, *a: (_ for _ in ()).throw(io.UnsupportedOperation())
        self.ok(pack([('file', b'f')], sink=Pipe()))
        self.bad('arguments', empty, index=0, args=['--unexpected'])
        self.bad('invalid-input', empty, index=0, args=['--sums', 'missing'])
        with warnings.catch_warnings(), patch.object(v.zipfile, 'ZipFile', lambda *a, **kw: (warnings.warn('s'), real_zip(*a, **kw))[1]):
            warnings.simplefilter('always')
            self.ok(empty)


if __name__ == '__main__':
    unittest.main()
