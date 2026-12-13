from __future__ import annotations

import unittest

from ios.tools import build_ios_126_recipe as v126
from ios.tools import build_ios_127_recipe as v127
from ios.tools import build_ios_128_recipe as v128


class ChatAvatarMotionTests(unittest.TestCase):
    def test_release_avatar_motion_and_static_contracts(self):
        for mod, fn, static_idx, live_idx, has_motion in (
            (v126, 40727, 16147, 17658, True),
            (v127, 42779, 13630, 15025, True),
            (v128, 43388, 13623, 12891, False),
        ):
            with self.subTest(recipe=mod.__name__):
                self.assertEqual((mod.CHAT_AVATAR_FUNCTION, mod.CHAT_AVATAR_DEFAULT_STATIC_INDEX,
                                  mod.CHAT_AVATAR_LIVE_INDEX, mod.CHAT_AVATAR_LOAD_OFFSET),
                                 (fn, static_idx, live_idx, 52))
                self.assertEqual(hasattr(mod, 'enable_chat_avatar_motion'), has_motion)
                self.assertTrue(callable(mod.assert_chat_avatar_motion if has_motion else mod.assert_chat_avatar_static))


if __name__ == '__main__':
    unittest.main()
