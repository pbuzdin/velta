"""Tests for the v3 (group) PWA onboarding signer (#796)."""
import base64
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "relay-invite"))
import pwa_onboarding as p  # noqa: E402

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402

TOK = "eyJ2IjoxLCJpIjoiYWFhMTExIn0." + "A" * 42 + "w"
FP = "ab" * 20
GROUP = FP + "&v=3&x=grp123&i=inv456&s=auth789&a=bot%40relay.example.org&n=Bot&g=Group+A"
CANON = "https://i.delta.chat/#" + FP.upper() + "&v=3&x=grp123&i=inv456&s=auth789&a=bot%40relay.example.org&n=Bot&g=Group+A"
PROXY = "wss://proxy.example.org/vp-test"
RELAYS = {"alpha": "mail.example.org"}


def decode(link):
    envelope = link.split("#onboard=", 1)[1]
    payload, signature = envelope.split(".")
    raw = p.b64url_decode(payload)
    return raw, p.b64url_decode(signature), json.loads(raw)


class V3SignerTest(unittest.TestCase):
    def setUp(self):
        self.key = Ed25519PrivateKey.generate()

    def mint(self, **kw):
        return p.mint_pwa_invite(TOK, PROXY, RELAYS, self.key, "test", "https://velta.cc/web", **kw)

    def test_v2_is_unchanged_without_group(self):
        _, _, data = decode(self.mint())
        self.assertEqual(data["v"], 2)
        self.assertNotIn("g", data)
        self.assertNotIn("x", data)

    def test_v3_carries_group_and_optional_uses(self):
        raw, signature, data = decode(self.mint(group=GROUP))
        self.key.public_key().verify(signature, raw)
        self.assertEqual(data["v"], 3)
        self.assertEqual(data["g"], CANON)
        self.assertNotIn("x", data)
        _, _, data = decode(self.mint(group="https://i.delta.chat/#" + GROUP, uses=4))
        self.assertEqual(data["x"], 4)
        self.assertEqual(data["g"], CANON)

    def test_rejects_bad_group_or_uses(self):
        with self.assertRaises(ValueError):
            self.mint(uses=3)
        with self.assertRaises(ValueError):
            self.mint(group="nonsense")
        with self.assertRaises(ValueError):
            self.mint(group=FP + "&v=3&i=inv456&s=auth789")  # 1:1 invite
        for uses in (0, -2, True, "4"):
            with self.assertRaises(ValueError):
                self.mint(group=GROUP, uses=uses)

    def test_normalize_group_invite_forms(self):
        self.assertEqual(p.normalize_group_invite("#" + GROUP), CANON)
        self.assertEqual(p.normalize_group_invite("OPENPGP4FPR:" + GROUP.replace("&", "#", 1)), CANON)
        self.assertEqual(p.normalize_group_invite("https://velta.cc/join/?" + GROUP), CANON)
        with self.assertRaises(ValueError):
            p.normalize_group_invite("http://i.delta.chat/#" + GROUP)


if __name__ == "__main__":
    unittest.main()
