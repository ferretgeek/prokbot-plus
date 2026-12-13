from __future__ import annotations

import struct
from types import SimpleNamespace
import unittest

from ios.tools.hbc98.model import HBCFormatError, Section
from ios.tools.hbc98.opcodes import OpcodeSet
from ios.tools.hbc98.strings import (
    ascii_string_map, hbc_strings, matching_target_instruction_indexes,
    remap_untagged_string_operands, unique_string,
)

OPCODES = OpcodeSet.load_default()


def _string_file(entries: list[tuple[str, bool]], overflow: dict[int, tuple[int, int]] = None) -> SimpleNamespace:
    overflow, storage, locs = overflow or {}, bytearray(), []
    for text, utf16 in entries:
        locs.append((len(storage), len(text), utf16))
        storage.extend(text.encode('utf-16-le' if utf16 else 'utf-8'))
    ov_pos = {idx: pos for pos, idx in enumerate(overflow)}
    table = b''.join(struct.pack('<I', ((ov_pos[i] if i in overflow else off) << 1) | int(u16)
                                 | ((0xFF if i in overflow else ln) << 24)) for i, (off, ln, u16) in enumerate(locs))
    ov_data = b''.join(struct.pack('<II', off, ln) for off, ln in overflow.values())
    o_off = (115 + len(table) + 3) & ~3
    s_off = (o_off + 2 + len(ov_data) + 3) & ~3
    secs = {'small_string_table': Section('small_string_table', 112, b'abc', table),
            'overflow_string_table': Section('overflow_string_table', o_off, b'de', ov_data),
            'string_storage': Section('string_storage', s_off, b'f', bytes(storage))}
    data = bytearray(s_off + 1 + len(storage) + 32)
    for sec in secs.values():
        st = sec.offset + len(sec.padding)
        data[st:st + len(sec.data)] = sec.data
    return SimpleNamespace(header=SimpleNamespace(string_count=len(entries)), sections=secs, data=bytes(data))


def _insn(name: str, *values: int) -> bytes:
    w = {'Reg8': 1, 'UInt8': 1, 'UInt16': 2, 'UInt32': 4}
    return bytes([OPCODES.ids[name]]) + b''.join(v.to_bytes(w[o], 'little') for o, v in zip(OPCODES.operands(name), values))


class HBC98StringTests(unittest.TestCase):
    def test_decode_maps_remap_and_matching_indexes(self) -> None:
        f = _string_file([('alpha', False), ('你好', True), ('overflow', False)], {2: (9, 8)})
        entries = hbc_strings(f)
        self.assertEqual(([e.text for e in entries], entries[0].byte_length, entries[1].is_utf16, entries[2].storage_offset),
                         (['alpha', '你好', 'overflow'], 5, True, f.sections['string_storage'].offset + 10))
        oob = _string_file([('outside', False)])
        oob.sections = {**oob.sections, 'string_storage': Section('string_storage', oob.sections['string_storage'].offset, b'', b'')}
        with self.assertRaisesRegex(HBCFormatError, 'storage is outside the section'):
            hbc_strings(oob)
        u = _string_file([('only', False), ('dup', False), ('dup', False)])
        self.assertEqual(unique_string(u, 'only').index, 0)
        for text, pat in (('missing', 'found 0'), ('dup', 'found 2')):
            with self.assertRaisesRegex(ValueError, pat):
                unique_string(u, text)
        chars = ''.join(chr(c) for c in range(33, 127))
        self.assertEqual(len(ascii_string_map(_string_file([(c, False) for c in chars]))), 94)
        for bad in (chars[1:], chars + '!'):
            with self.assertRaisesRegex(ValueError, 'one table entry'):
                ascii_string_map(_string_file([(c, False) for c in bad]))
        src = _string_file([(s, False) for s in ('changes', 'stable', 'readCache', 'targetOnlyKey')])
        dst = _string_file([(s, False) for s in ('Balanced', 'stable', 'exclusive', 'EMPTY_LOG', 'changes', 'filler', 'readCache')])
        insns = [_insn('DefineOwnById', 0, 1, 0, i) for i in range(4)]
        res = remap_untagged_string_operands(src, dst, b''.join(insns) + _insn('Ret', 0), OPCODES, source_instruction_indexes={0, 1, 2})
        self.assertEqual(([(c.text, c.target_index) for c in res.changes],
                          [i.operands[3] for i in OPCODES.decode(res.body, 0, len(res.body))[:4]]),
                         ([('changes', 4), ('readCache', 6)], [4, 1, 6, 3]))
        with self.assertRaisesRegex(ValueError, 'missing target string'):
            remap_untagged_string_operands(_string_file([('missing', False)]), _string_file([('other', False)]),
                                           _insn('DefineOwnById', 0, 1, 0, 0), OPCODES)
        wide = remap_untagged_string_operands(_string_file([('wideKey', False)]),
                                              _string_file([('f', False)] * 65536 + [('wideKey', False)]),
                                              _insn('DefineOwnById', 0, 1, 0, 0) + _insn('Ret', 0), OPCODES)
        dec = OPCODES.decode(wide.body, 0, len(wide.body))
        self.assertEqual((dec[0].name, dec[0].operands[3], dec[1].name), ('DefineOwnByIdLong', 65536, 'Ret'))
        target = _string_file([('unused', False)])
        target.opcodes = OPCODES
        self.assertEqual(matching_target_instruction_indexes(
            target, _insn('DefineOwnById', 0, 1, 0, 0) + _insn('Ret', 0),
            _insn('DefineOwnById', 0, 1, 1, 7) + _insn('DefineOwnByIdLong', 0, 1, 0, 0) + _insn('Ret', 0)), frozenset({1, 2}))


if __name__ == '__main__':
    unittest.main()
