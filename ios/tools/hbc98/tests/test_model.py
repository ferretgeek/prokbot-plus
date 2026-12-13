from __future__ import annotations

from dataclasses import replace
import hashlib
import struct
import unittest

from ios.tools.hbc98.audit import audit_hbc
from ios.tools.hbc98.model import (
    HAS_DEBUG_INFO, HAS_EXCEPTION_HANDLER, MAGIC, OVERFLOWED, VERSION,
    ExceptionHandler, FunctionEdit, FunctionHeader, FunctionMetadata, HBCFile, HBCFormatError,
    NewFunction, _FunctionState, _needs_function_info, align4, remap_exception_handlers,
)
from ios.tools.hbc98.opcodes import OpcodeSet
from ios.tools.hbc98.requirements import (
    BodyRequirements, body_requirements, hbc_metadata_issues,
    merge_replacement_metadata, metadata_mismatches, require_metadata,
)

OPCODES = OpcodeSet.load_default()


def _insn(name: str, *values: int) -> bytes:
    return bytes([OPCODES.ids[name]]) + b''.join(
        struct.pack('<B' if op in ('Reg8', 'UInt8', 'Addr8') else ('<H' if op == 'UInt16' else '<I'), val)
        for op, val in zip(OPCODES.operands(name), values, strict=True))


def _header(fn_count: int, switches: int = 0, dbg_off: int = 0) -> bytes:
    return struct.pack('<QI20s20IB15s', MAGIC, VERSION, b'\0' * 20, 0, 0, fn_count, *([0] * 12),
                       switches, 0, 0, 0, dbg_off, 0, b'\0' * 15)


def _finish(prefix: bytes) -> bytes:
    body = bytearray(prefix) + b'\0' * 16
    struct.pack_into('<I', body, 32, len(body) + 20)
    return bytes(body) + hashlib.sha1(body).digest()


def _small_fixture(body: bytes, *, fn_count: int = 1, switches: int = 0) -> bytes:
    off = 128 + 12 * fn_count
    info = align4(off + len(body))
    return _finish(_header(fn_count, switches, info) + struct.pack('<2I4B', off, len(body), 0, 0, 0, 0) * fn_count
                   + body + b'\0' * (info - off - len(body)))


def _full_header(offset: int, size: int, flags: int = 0, caches: tuple[int, int, int, int] = (0, 0, 0, 0)) -> bytes:
    return struct.pack('<8I', offset, 1, 0, size, 0, 2, 0, 4) + bytes([*caches, flags])


def _overflow_fixture(body: bytes, *, flags: int = 0, dbg_off: int = 7) -> tuple[bytes, int]:
    off, ptr = 140, align4(140 + len(body))
    info = bytearray(_full_header(off, len(body), flags))
    if flags & HAS_EXCEPTION_HANDLER:
        info.extend(b'\0' * (align4(len(info)) - len(info)) + struct.pack('<I3I', 1, 0, len(body), 0))
    if flags & HAS_DEBUG_INFO:
        info.extend(b'\0' * (align4(len(info)) - len(info)) + struct.pack('<I', dbg_off))
    dbg = align4(ptr + len(info))
    small = struct.pack('<2I4B', ptr & 0xFFFFFF, ((ptr >> 24) & 0xFF) << 14, 0, 0, 0, OVERFLOWED)
    return _finish(_header(1, 0, dbg) + small + body + b'\0' * (ptr - off - len(body)) + info + b'\0' * (dbg - ptr - len(info))), off


def _meta(**kw) -> FunctionMetadata:
    base = FunctionMetadata(0, 0, 0, 1, 0, 2, 0, 0, 0, 0, 0)
    return replace(base, **kw) if kw else base


def _edited(body: bytes, metadata: FunctionMetadata | None = None, additions: tuple[NewFunction, ...] = ()) -> HBCFile:
    f = HBCFile.parse(_small_fixture(b'\x00'))
    return HBCFile.parse(f.write(replacements={0: FunctionEdit(body=body, metadata=metadata or FunctionMetadata.from_header(f.function_headers[0]))},
                                 additions=additions))


def _creation(create: bytes, *, frame_size: int, callee_flags: int) -> HBCFile:
    load = _insn('LoadConstUndefined', 0)
    return _edited(load + create + _insn('Ret', 1), _meta(frame_size=frame_size, flags=0x06),
                   (NewFunction(body=load + _insn('Ret', 0), metadata=_meta(frame_size=1, flags=callee_flags)),))


def _missing_info(f: HBCFile, idx: int) -> HBCFile:
    hdrs = list(f.function_headers)
    hdrs[idx] = replace(hdrs[idx], flags=OVERFLOWED, full_header=None, full_header_offset=f.body_start)
    return replace(f, function_headers=tuple(hdrs))


class HBC98ModelTests(unittest.TestCase):
    def test_requirements_metadata_merge_and_audits(self) -> None:
        req = body_requirements(OPCODES, (
            _insn('GetByIdWithReceiverLong', 1, 2, 9, 3, 0) + _insn('GetById', 1, 2, 255, 0)
            + _insn('PutByIdStrictLong', 1, 2, 7, 0) + _insn('DefineOwnById', 1, 2, 10, 0)
            + _insn('PrivateIsIn', 1, 2, 3, 12) + _insn('GetOwnPrivateBySym', 1, 2, 14, 3)
            + _insn('CacheNewObject', 1, 2, 0, 4) + _insn('CacheNewObject', 1, 2, 0, 255)
            + _insn('LoadParamLong', 0, 200) + _insn('Ret', 0)
        ))
        self.assertEqual((req.read_cache_entries, req.write_cache_entries, req.private_name_cache_entries,
                          req.num_cache_new_object, req.max_load_param), (10, 11, 15, 5, 200))
        self.assertEqual(body_requirements(OPCODES, _insn('CacheNewObject', 1, 2, 0, 255) + _insn('Ret', 0)).num_cache_new_object, 0)
        short_req = BodyRequirements(max_register=5, read_cache_entries=4, write_cache_entries=3,
                                     private_name_cache_entries=2, num_cache_new_object=1)
        short_meta = _meta(frame_size=5, read_cache_size=3, write_cache_size=2, private_name_cache_size=1)
        self.assertEqual(len(metadata_mismatches(short_req, short_meta)), 5)
        with self.assertRaisesRegex(ValueError, 'metadata is too small'):
            require_metadata(short_req, short_meta, label='t')
        legacy = _meta(param_count=3, loop_depth=2, function_name=1, number_reg_count=4, non_pointer_reg_count=2,
                       frame_size=32, read_cache_size=12, write_cache_size=2,
                       flags=HAS_EXCEPTION_HANDLER | HAS_DEBUG_INFO | OVERFLOWED | 0x01)
        stock = _meta(function_name=77, frame_size=12, read_cache_size=2,
                      private_name_cache_size=1, num_cache_new_object=1, flags=0x02)
        merged = merge_replacement_metadata(
            legacy=legacy, stock=stock,
            requirements=BodyRequirements(max_register=29, read_cache_entries=8, write_cache_entries=3,
                                          private_name_cache_entries=2, num_cache_new_object=2),
            has_exception_section=False, has_debug_info=True)
        self.assertEqual((merged.param_count, merged.function_name, merged.frame_size, merged.read_cache_size,
                          merged.write_cache_size, merged.private_name_cache_size, merged.num_cache_new_object,
                          merged.flags, merged.fits_small(offset=0, bytecode_size=1)),
                         (3, 77, 32, 12, 3, 2, 2, 0x01 | HAS_DEBUG_INFO, False))
        with self.assertRaisesRegex(ValueError, 'frame_size 256'):
            merge_replacement_metadata(legacy=_meta(), stock=_meta(), requirements=BodyRequirements(max_register=255),
                                       has_exception_section=False, has_debug_info=False)
        self.assertEqual((_needs_function_info(_FunctionState(_meta(), b'\x00', 1, 0x02000000, (), None, False)),
                          _needs_function_info(_FunctionState(_meta(), b'\x00', 1, 0x01FFFFFF, (), None, False))),
                         (True, False))

        self.assertIn('read_cache_size 0 < required 4',
                      hbc_metadata_issues(_edited(_insn('GetById', 0, 1, 3, 0) + _insn('Ret', 0)))[0]['mismatches'])
        bad_jmp = audit_hbc(HBCFile.parse(_small_fixture(_insn('Jmp', 1) + _insn('Ret', 0))))
        self.assertIn('branch-target', {i['kind'] for i in bad_jmp.issues})
        with self.assertRaisesRegex(ValueError, 'audit issues'):
            bad_jmp.require_ok('t')
        cl = _insn('CreateClosure', 1, 0, 1)
        self.assertIn('closure-prohibit-call', {i['kind'] for i in audit_hbc(_creation(cl, frame_size=2, callee_flags=0x00)).issues})
        good_cl = _creation(cl, frame_size=2, callee_flags=0x05)
        self.assertNotIn('closure-prohibit-call', {i['kind'] for i in audit_hbc(good_cl).issues})
        base_cls = _creation(_insn('CreateBaseClass', 1, 2, 0, 1), frame_size=3, callee_flags=0x00)
        self.assertEqual({i['kind'] for i in audit_hbc(base_cls).issues}, {'function-name-index'})
        self.assertNotIn('closure-prohibit-call', {i['kind'] for i in audit_hbc(_missing_info(good_cl, 1)).issues})
        sf = _creation(_insn('CreateClosure', 1, 0, 2), frame_size=2, callee_flags=0x05)
        self.assertIn('function-count', {i['kind'] for i in audit_hbc(replace(sf, header=replace(sf.header, function_count=3))).issues})
        overlaps = lambda f: [i for i in audit_hbc(f).issues if i['kind'] == 'call-frame-overlap']
        for op, args, fs, flg, exp in (('Call1', (5, 6, 5), 14, 0x06, True), ('Call1', (6, 4, 3), 14, 0x06, False),
                                       ('Call', (14, 11, 5), 23, 0x06, True), ('Call', (14, 10, 5), 23, 0x06, False)):
            self.assertEqual(bool(overlaps(_edited(_insn(op, *args) + _insn('Ret', args[0]), _meta(frame_size=fs, flags=flg)))), exp)
        gc = _edited(_insn('Call1', 6, 4, 3) + _insn('Ret', 6), _meta(frame_size=14, flags=0x06))
        self.assertFalse(overlaps(_missing_info(gc, 0)))
        za = replace(gc.function_headers[0], index=1, bytecode_size=0, frame_size=0, flags=0x02, full_header=None, full_header_offset=None)
        self.assertFalse(overlaps(replace(gc, header=replace(gc.header, function_count=2),
                                          function_headers=(gc.function_headers[0], za),
                                          body_groups=(replace(gc.body_groups[0], function_indexes=(0, 1)),))))

    def test_round_trips_edits_exceptions_switches_and_tamper_rejection(self) -> None:
        raw_full = _full_header(0x1234, 0x5678, HAS_DEBUG_INFO, (0x12, 0x34, 0x56, 0x78))
        hdr = FunctionHeader.parse(raw_full, 0)
        self.assertEqual((hdr.encode(), FunctionMetadata.from_header(hdr).to_header(offset=0x1234, bytecode_size=0x5678).encode()), (raw_full, raw_full))
        small = _small_fixture(b'\x00')
        f = HBCFile.parse(small)
        self.assertEqual((f.body_groups[0].instructions[0].name, f.rebuild()), ('Unreachable', small))
        ov, off = _overflow_fixture(b'\x00', flags=HAS_EXCEPTION_HANDLER)
        ovf = HBCFile.parse(ov)
        self.assertEqual((next(iter(ovf.function_infos.values())).header.offset, ovf.rebuild()), (off, ov))

        orig = f.function_headers[0].offset
        self.assertEqual(HBCFile.parse(f.write(replacements={0: b'\x7d'})).function_headers[0].offset, orig)
        self.assertGreater(HBCFile.parse(f.write(replacements={0: b'\x7d\x00'})).function_headers[0].offset, orig)
        priv = _edited(_insn('PrivateIsIn', 0, 1, 2, 2) + _insn('Ret', 0), _meta(frame_size=3, private_name_cache_size=3))
        self.assertEqual((priv.function_headers[0].overflowed, hbc_metadata_issues(priv)), (True, ()))
        aliased = HBCFile.parse(HBCFile.parse(_small_fixture(b'\x00', fn_count=2)).write(
            replacements={0: FunctionEdit(body=b'\x7d\x00'), 1: FunctionEdit(body=b'\x7d\x00')}))
        self.assertEqual((len(aliased.body_groups), aliased.function_headers[0].offset), (1, aliased.function_headers[1].offset))

        t_dbg = HBCFile.parse(HBCFile.parse(_overflow_fixture(b'\x00', flags=HAS_EXCEPTION_HANDLER | HAS_DEBUG_INFO, dbg_off=7)[0]).write(replacements={0: b'\x7d\x00'}))
        t_info = t_dbg.function_infos[t_dbg.function_headers[0].full_header_offset]
        self.assertEqual((t_info.exception_handlers, t_info.debug_offset), ((ExceptionHandler(0, 1, 0),), 7))

        short = _insn('Unreachable') + _insn('LoadConstString', 0, 1) + _insn('Ret', 0)
        wide = _insn('Unreachable') + _insn('LoadConstStringLongIndex', 0, 70000) + _insn('Ret', 0)
        self.assertEqual(remap_exception_handlers((ExceptionHandler(1, 5, 0),), source_body=short, target_body=wide, opcodes=OPCODES), (ExceptionHandler(1, 7, 0),))
        with self.assertRaisesRegex(ValueError, 'start 2 is not an instruction boundary'):
            HBCFile.parse(_overflow_fixture(short, flags=HAS_EXCEPTION_HANDLER)[0]).write(replacements={
                0: FunctionEdit(body=short, exception_handlers=(ExceptionHandler(2, len(short), 0),), replace_exception_handlers=True)})

        appended = HBCFile.parse(f.write(additions=(NewFunction(body=b'\x7d\x00', metadata=_meta()),)))
        self.assertEqual((len(appended.function_headers), appended.body_for_function(1)), (2, b'\x7d\x00'))
        for kind in ('UIntSwitchImm', 'StringSwitchImm'):
            rel = align4(140 + OPCODES.instruction_size(kind)) - 140
            ops, tbl = ((struct.pack('<BIIII', 0, 0, rel, 0, 1), struct.pack('<Ii', 0, 0)) if kind == 'StringSwitchImm'
                        else (struct.pack('<BIII', 0, rel, 0, 0), struct.pack('<I', 0)))
            sw = _small_fixture((bytes([OPCODES.ids[kind]]) + ops).ljust(rel, b'\0') + tbl, switches=int(kind == 'StringSwitchImm'))
            sf = HBCFile.parse(sw)
            self.assertEqual((sf.body_groups[0].switch_tables[0].kind, sf.rebuild()), (kind, sw))
            if kind == 'StringSwitchImm':
                self.assertEqual(HBCFile.parse(sf.write(replacements={0: b'\x00'})).header.num_string_switch_imms, 0)

        tampered = bytearray(small)
        tampered[140] ^= 1
        with self.assertRaisesRegex(HBCFormatError, 'Footer SHA-1'):
            HBCFile.parse(bytes(tampered))
        unknown = _small_fixture(b'\xff')
        with self.assertRaisesRegex(HBCFormatError, 'unknown opcode 255'):
            HBCFile.parse(unknown)
        leg = HBCFile.parse(unknown, strict=True, allow_legacy=True)
        self.assertEqual((leg.validation.invalid_opcodes, leg.rebuild(), audit_hbc(leg).invalid_opcodes, hbc_metadata_issues(leg)[0]['kind']),
                         ([(140, 255)], unknown, 1, 'decode-error'))
        trunc = bytearray(small)
        struct.pack_into('<I', trunc, 40, 2)
        trunc[32:36] = struct.pack('<I', len(trunc))
        trunc[-20:] = hashlib.sha1(trunc[:-20]).digest()
        with self.assertRaises(HBCFormatError):
            HBCFile.parse(bytes(trunc))


if __name__ == '__main__':
    unittest.main()
