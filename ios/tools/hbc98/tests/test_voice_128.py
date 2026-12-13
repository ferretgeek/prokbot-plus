from __future__ import annotations

from types import SimpleNamespace
import unittest

from ios.release import bytepatch
from ios.tools import build_ios_128_recipe as v128
from ios.tools.hbc98.audit import CALLER_EXTRA_REGISTERS_AT_END
from ios.tools.hbc98.opcodes import OpcodeSet
from ios.tools.hbc98.requirements import body_requirements
from ios.tools.hbc98.tests.test_gateway import RECIPES_DIR


class RealtimeVoice128Tests(unittest.TestCase):
    def test_voice_helper_bodies_and_committed_gateway_pin(self):
        self.assertEqual((v128.CALLABLE_ARROW_FLAGS & 0x03, 44896 in v128.PORTED_FUNCTIONS, callable(v128.assert_realtime_voice_wired)),
                         (1, False, True))
        self.assertTrue({45621, 74307, 74308, 74310, 74311, 75297, 78752}.isdisjoint(v128.PORTED_FUNCTIONS.values()))
        opcodes = OpcodeSet.load_default()
        words = ('Object', 'values', 'forEach', 'enabled', 'fetch', 'then', 'catch', 'store', 'getString', 'true',
                 'subscribe', 'dispose', 'hangUp', 'write', 'grokbot', '.', 'voice', 'storage', 'service', 'host',
                 'subs', 'seq', 'pending', 'local', 'https://', '/', 'status')
        replaced, added = v128.build_realtime_voice_bodies(opcodes, tuple(SimpleNamespace(index=i, text=w) for i, w in enumerate(words)))
        self.assertEqual((replaced, len(added)), ({}, 8))
        fixed = {'Call1': 1, 'Call2': 2, 'Call3': 3, 'Call4': 4}
        for _, body in added.values():
            insns = opcodes.decode(body, 0, len(body))
            req = body_requirements(opcodes, body)
            frame = max(v128.VOICE_HELPER_MIN_FRAME_SIZE, req.frame_size + CALLER_EXTRA_REGISTERS_AT_END + 4)
            self.assertTrue(len(insns) > 3 and req.frame_size <= 16)
            valid = {ins.offset for ins in insns}
            for ins in insns:
                if ins.name.startswith('J'):
                    self.assertIn(ins.offset + ins.operands[0], valid)
                if ins.name in fixed:
                    limit = frame - (CALLER_EXTRA_REGISTERS_AT_END + fixed[ins.name])
                    self.assertTrue(all(r < limit for r in ins.operands[1:]))
        self.assertEqual((len(v128.EXPECTED_GATEWAY_128_SHA256),
                          bytepatch.load(RECIPES_DIR / 'gateway-template.hbc.gbp.gz')['targetSha256']),
                         (64, v128.EXPECTED_GATEWAY_128_SHA256))


if __name__ == '__main__':
    unittest.main()
