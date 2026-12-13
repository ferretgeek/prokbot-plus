from __future__ import annotations

import base64
from collections.abc import Iterator
import hashlib
import json
from pathlib import Path
import struct
import unittest

from ios.release import bytepatch
from ios.tools.build_ios_126_recipe import build_gateway_body, inject_gateway
from ios.tools.hbc98.opcodes import OpcodeSet

OPCODES = OpcodeSet.load_default()
RECIPES_DIR = Path(__file__).resolve().parents[4] / 'ios' / 'recipes' / 'ios'


def gateway_additions(case: unittest.TestCase, directory: Path, expected_sha256: str) -> Iterator[tuple[int, bytes]]:
    gateway = bytepatch.load(directory / 'gateway-template.hbc.gbp.gz')
    meta_ops = bytepatch.load(directory / 'gateway-template.json.gbp.gz')['ops']
    case.assertEqual((gateway['targetSha256'], len(meta_ops), meta_ops[0][0]), (expected_sha256, 1, 'add'))
    case.assertEqual(json.loads(base64.b64decode(meta_ops[0][1], validate=True))['templateSha256'], expected_sha256)
    offset = 0
    for op in gateway['ops']:
        if op[0] == 'copy':
            offset += op[2]
        else:
            raw = base64.b64decode(op[1], validate=True)
            yield offset, raw
            offset += len(raw)


def _meta() -> dict[str, object]:
    names = ('NewObject', 'LoadConstString', 'LoadConstStringLongIndex', 'LoadConstUInt8',
             'Add', 'DefineOwnById', 'DefineOwnByIdLong', 'Ret')
    return {'opcodes': {n: OPCODES.ids[n] for n in names}, 'strings': {str(c): 1000 + c for c in range(33, 127)},
            'emptyString': 1100, 'urlKey': 1200, 'tokenKey': 1201, 'bodyOffset': 64, 'bodyCapacity': 512, 'bodyLengthOffset': 48}


class GatewayInjectionTests(unittest.TestCase):
    def test_body_ascii_injection_and_capacity(self) -> None:
        meta = _meta()
        meta['strings'].pop(str(ord('7')))
        body = build_gateway_body(meta, 'https://host.example/7', 'pair-ABC-9')
        names = [i.name for i in OPCODES.decode(body, 0, len(body))]
        self.assertEqual((names[0], names[-1], names.count('DefineOwnById')), ('NewObject', 'Ret', 2))
        self.assertIn('LoadConstUInt8', names)
        with self.assertRaisesRegex(ValueError, 'printable ASCII'):
            build_gateway_body(_meta(), 'https://例子.example', 'pair')

        tpl = bytearray(b'\xa5' * 1024)
        out, body = inject_gateway(bytes(tpl), _meta(), 'https://host.example', 'pair-ABC-9')
        self.assertEqual((len(out), out[64:64 + len(body)], struct.unpack_from('<I', out, 48)[0],
                          any(out[64 + len(body):64 + 512]), hashlib.sha1(out[:-20]).digest(), out[:48], out[52:64]),
                         (len(tpl), body, len(body), False, out[-20:], tpl[:48], tpl[52:64]))
        with self.assertRaisesRegex(ValueError, 'capacity is 8'):
            inject_gateway(bytes(1024), {**_meta(), 'bodyCapacity': 8}, 'https://host.example', 'pair')


if __name__ == '__main__':
    unittest.main()
