#!/usr/bin/env python3
"""Sign self-contained Velta PWA onboarding invites (v2, or v3 with a group).

A v3 invite (#796) adds ``g``, a group SecureJoin invite, and optionally ``x``,
the advertised use limit shown to the user (display only; the real counters
live on the relay signup token or the group bot). A browser opening it creates
an account once, or skips signup when it already has one, and joins the group.

Veltar supplies its existing HMAC proxy token and private deployment values.
Only the Ed25519 public verification key is added to the PWA build.
"""
import argparse
import base64
import json
import os
import re
from pathlib import Path
from urllib.parse import parse_qsl, quote, unquote, urlsplit

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ID_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$")
HOST_RE = re.compile(r"^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{43}$")


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(value):
    return base64.urlsafe_b64decode(value + "=" * ((4 - len(value) % 4) % 4))


def public_key(private_key, key_id):
    if not ID_RE.fullmatch(key_id):
        raise ValueError("bad onboarding key id")
    raw = private_key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    return key_id + "=" + b64url(raw)


def _proxy_url(value):
    url = urlsplit(value)
    if url.scheme != "wss" or not url.hostname or url.username or url.password:
        raise ValueError("proxy must be a wss URL")
    if url.port or url.query or url.fragment:
        raise ValueError("proxy cannot have a custom port, query or fragment")
    return value


def _relays(values):
    relays = {}
    for relay_id, host in values.items():
        host = host.strip().lower().rstrip(".")
        if not ID_RE.fullmatch(relay_id) or not HOST_RE.fullmatch(host) or "." not in host:
            raise ValueError("bad onboarding relay")
        if re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}", host):
            raise ValueError("onboarding relays must be DNS names")
        relays[relay_id] = host
    if not relays:
        raise ValueError("at least one onboarding relay is required")
    return relays


FINGERPRINT_RE = re.compile(r"^[0-9A-Fa-f]{40}$")
MAX_GROUP_INVITE = 2048
MAX_USES = 1_000_000


def normalize_group_invite(value):
    """Return the canonical https://i.delta.chat/#… form of a group invite.

    Accepts the bare fragment (FINGERPRINT&v=3&x=…&s=…&g=…), a leading
    "#", a full https invite link, or OPENPGP4FPR: text. Rejects 1:1
    contact invites (no group id x / group name g) and anything without
    the SecureJoin auth code s.
    """
    if not isinstance(value, str):
        raise ValueError("bad group invite")
    s = value.strip()
    if not s or len(s) > MAX_GROUP_INVITE or re.search(r"[\s<>\"']", s):
        raise ValueError("bad group invite")
    if s.lower().startswith("openpgp4fpr:"):
        fp, _, rest = s[len("openpgp4fpr:"):].partition("#")
        form = fp + ("&" + rest if rest else "")
    elif re.match(r"^[a-z][a-z0-9+.-]*:", s, re.I):
        url = urlsplit(s)
        if url.scheme != "https":
            raise ValueError("group invite must be an https link or a fragment")
        form = re.sub(r"^#/?", "", url.fragment)
        if not FINGERPRINT_RE.fullmatch(form[:40]):
            form = url.query
            if form.lower().startswith("invite="):
                form = unquote(form[len("invite="):])
                form = re.sub(r"^https?://[^#\s]*?[#?]", "", form, flags=re.I)
    else:
        form = re.sub(r"^#/?", "", s)
    m = re.fullmatch(r"([0-9A-Fa-f]{40})(?:[&#]([\s\S]*))?", form)
    if not m:
        raise ValueError("bad group invite")
    fingerprint = m.group(1).upper()
    payload = m.group(2) or ""
    params = {}
    for key, val in parse_qsl(payload.replace("#", "&"), keep_blank_values=True):
        params[key.lower()] = val
    if not params.get("x") or not params.get("g") or not params.get("s"):
        raise ValueError("group invite must be a group SecureJoin invite (x=, g=, s=)")
    if payload.startswith("#"):
        payload = "&" + payload[1:]
    return "https://i.delta.chat/#" + fingerprint + ("&" + payload if payload else "")


def mint_pwa_invite(token, proxy, relays, private_key, key_id, pwa_url, group=None, uses=None):
    """Return a v2 URL, or a v3 URL when group is given.

    private_key is an Ed25519 private-key object. uses (display only)
    requires group.
    """
    if not TOKEN_RE.fullmatch(token):
        raise ValueError("bad HMAC proxy token")
    token_payload = json.loads(b64url_decode(token.split(".", 1)[0]))
    if token_payload.get("v") != 1:
        raise ValueError("unsupported proxy token")
    expiry = token_payload.get("e", 0)
    if not isinstance(expiry, int) or isinstance(expiry, bool) or expiry < 0:
        raise ValueError("bad proxy-token expiry")
    target = urlsplit(pwa_url)
    if target.scheme != "https" or not target.hostname or target.query or target.fragment:
        raise ValueError("PWA URL must be an HTTPS URL without query or fragment")
    payload = {
        "v": 2,
        "t": token,
        "p": _proxy_url(proxy),
        "r": _relays(relays),
        "e": expiry,
        "k": key_id,
    }
    if group is None and uses is not None:
        raise ValueError("--uses needs --group (a v3 group invite)")
    if group is not None:
        payload["v"] = 3
        payload["g"] = normalize_group_invite(group)
        if uses is not None:
            if not isinstance(uses, int) or isinstance(uses, bool) or uses < 1 or uses > MAX_USES:
                raise ValueError("uses must be a positive integer")
            payload["x"] = uses
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    envelope = b64url(raw) + "." + b64url(private_key.sign(raw))
    return pwa_url + "#onboard=" + quote(envelope, safe=".")


def load_private_key(path):
    with open(path, "rb") as handle:
        key = serialization.load_pem_private_key(handle.read(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError("onboarding key must be Ed25519")
    return key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("keygen", "public"):
        cmd = sub.add_parser(name)
        cmd.add_argument("key_id")
        cmd.add_argument("--private-key", required=True)
    mint = sub.add_parser("mint")
    mint.add_argument("--private-key", required=True)
    mint.add_argument("--key-id", required=True)
    mint.add_argument("--token", required=True)
    mint.add_argument("--proxy", required=True)
    mint.add_argument("--relay", action="append", required=True, metavar="ID=HOST")
    mint.add_argument("--pwa-url", required=True)
    mint.add_argument("--group", help="v3: group SecureJoin invite (fragment or https link) to join")
    mint.add_argument("--uses", type=int, help="v3: advertised use limit, for display only")
    args = parser.parse_args()

    if args.command == "keygen":
        path = Path(args.private_key)
        if path.exists():
            parser.error("private key already exists")
        key = Ed25519PrivateKey.generate()
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "xb") as handle:
            os.chmod(path, 0o600)
            handle.write(key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            ))
        print(public_key(key, args.key_id))
        return

    key = load_private_key(args.private_key)
    if args.command == "public":
        print(public_key(key, args.key_id))
        return
    relays = dict(item.split("=", 1) for item in args.relay)
    print(mint_pwa_invite(
        args.token, args.proxy, relays, key, args.key_id, args.pwa_url,
        group=args.group, uses=args.uses,
    ))


if __name__ == "__main__":
    main()
