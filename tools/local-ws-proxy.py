#!/usr/bin/env python3
"""Local WebSocket proxy for the Velta PWA on the same device (#795, phase 1).

Runs the same bridge as tools/deploy-ws-proxy.sh (extracted from that
script), but straight on this machine, without nginx or TLS:

  python3 tools/local-ws-proxy.py [--port 8641] --allow MAIL_HOST[,MAIL_HOST...]
                                  [--origin https://velta.cc] [--state-dir DIR]
  python3 tools/local-ws-proxy.py invite [NAME] [--expires 30d|2027-01-31] [--uses N]
  python3 tools/local-ws-proxy.py invite --list | --revoke ID

It listens on 127.0.0.1 only, so only browsers on this device can reach it.
Every WebSocket handshake must carry an invite token (subprotocol
"tok.<token>"), exactly like a deployed proxy. On first start a secret and
one invite are created in the state dir (default: the per-user config dir,
~/.config/velta/local-ws-proxy on Linux), and the invite link is printed:
open or paste it in the PWA, or add ws://127.0.0.1:PORT under
Settings -> WebSocket relays.

Requires python3 and the "websockets" package (pip install websockets).
LAN access is not part of this tool yet.
"""
import argparse
import os
import secrets
import sys
from pathlib import Path
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
DEPLOY = HERE / "deploy-ws-proxy.sh"
DEFAULT_PORT = 8641
MARKER = "cat > \"$LIB/bridge.py\" <<'PY'\n"


def default_state_dir():
    if sys.platform == "win32":
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    elif sys.platform == "darwin":
        base = str(Path.home() / "Library" / "Application Support")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "velta" / "local-ws-proxy"


def bridge_source(deploy=DEPLOY):
    """The bridge.py embedded in tools/deploy-ws-proxy.sh."""
    text = Path(deploy).read_text()
    start = text.find(MARKER)
    if start < 0:
        raise SystemExit(f"cannot find the bridge in {deploy}")
    body = text[start + len(MARKER):]
    end = body.find("\nPY\n")
    if end < 0:
        raise SystemExit(f"cannot find the end of the bridge in {deploy}")
    return body[:end + 1]


def is_loopback_bind(addr):
    import ipaddress
    if addr == "localhost":
        return True
    try:
        return ipaddress.ip_address(addr).is_loopback
    except ValueError:
        return False


def prepare_state(state_dir):
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(state_dir, 0o700)
    secret = state_dir / "secret"
    if not secret.exists() or secret.stat().st_size == 0:
        fd = os.open(secret, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_hex(32) + "\n")
    os.chmod(secret, 0o600)
    revoked = state_dir / "revoked"
    if not revoked.exists():
        revoked.touch(0o600)
    bridge = state_dir / "bridge.py"
    src = bridge_source()
    if not bridge.exists() or bridge.read_text() != src:
        bridge.write_text(src)
    return state_dir


def bridge_env(state_dir, port, allow):
    env = dict(os.environ)
    env.update(
        AUTH="1",
        SECRET_FILE=str(state_dir / "secret"),
        REVOKED_FILE=str(state_dir / "revoked"),
        STATE_DIRECTORY=str(state_dir),
        RELAYS_FILE=str(state_dir / "relays.json"),
        ALLOW_HOSTS=",".join(allow),
        LISTEN_PORT=str(port),
    )
    return env


def load_bridge(state_dir):
    import importlib.util
    spec = importlib.util.spec_from_file_location("velta_ws_bridge", state_dir / "bridge.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def invite_link(port, token, name=""):
    url = f"ws://127.0.0.1:{port}"
    return "velta://ws?u=" + quote(url, safe="") + ("&n=" + quote(name, safe="") if name else "") + "&t=" + token


def mint(state_dir, port, name="", expires="", uses=""):
    b = load_bridge(state_dir)
    key = b.load_secret(str(state_dir / "secret"))
    exp = b.parse_expiry(expires)
    cap = int(uses) if uses else 0
    iid = secrets.token_hex(6)
    tok = b.mint(key, iid, name, exp, cap)
    log = state_dir / "invites.tsv"
    with open(log, "a") as f:
        f.write(f"{iid}\t{name}\t{exp}\t{cap}\n")
    os.chmod(log, 0o600)
    return iid, tok


def list_invites(state_dir):
    revoked = set()
    try:
        revoked = {l.strip() for l in open(state_dir / "revoked") if l.strip()}
    except OSError:
        pass
    try:
        rows = [l.rstrip("\n").split("\t") for l in open(state_dir / "invites.tsv") if l.strip()]
    except OSError:
        rows = []
    print("id\tname\tstatus")
    for r in rows:
        iid, name = (r + ["", ""])[:2]
        print(f"{iid}\t{name}\t{'revoked' if iid in revoked else 'active'}")


def port_file(state_dir):
    return state_dir / "port"


def saved_port(state_dir):
    try:
        return int(port_file(state_dir).read_text().strip())
    except (OSError, ValueError):
        return DEFAULT_PORT


async def serve_loopback(bridge, port):
    import asyncio
    import socket
    hosts = ["127.0.0.1"]
    if socket.has_ipv6:
        try:
            probe = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            probe.bind(("::1", 0))
            probe.close()
            hosts.append("::1")
        except OSError:
            pass
    if bridge.AUTH:
        bridge.KEY = bridge.load_secret()
        bridge.USES = bridge.Uses(bridge.USES_FILE)
    async with bridge.websockets.serve(bridge.handler, hosts, port, max_size=2**20, ping_interval=30,
                                       process_request=bridge.process_request, subprotocols=[bridge.SUBPROTOCOL],
                                       select_subprotocol=bridge.select_subprotocol):
        await asyncio.Future()


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    ap = argparse.ArgumentParser(prog="local-ws-proxy.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", nargs="?", default="serve", choices=["serve", "invite"])
    ap.add_argument("name", nargs="?", default="")
    ap.add_argument("--port", type=int, default=None)
    ap.add_argument("--bind", default="127.0.0.1", help="must be a loopback address (default 127.0.0.1)")
    ap.add_argument("--allow", default="", help="comma-separated mail hosts the proxy may reach (required to serve)")
    ap.add_argument("--state-dir", default=None)
    ap.add_argument("--expires", default="")
    ap.add_argument("--uses", default="")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--revoke", default="")
    ap.add_argument("--new-invite", action="store_true", help="mint a fresh invite on start")
    a = ap.parse_args(argv)

    if not is_loopback_bind(a.bind) or a.bind not in ("127.0.0.1", "localhost"):
        print(f"refusing to bind {a.bind}: the local proxy listens on 127.0.0.1 only", file=sys.stderr)
        return 2
    state_dir = prepare_state(a.state_dir or default_state_dir())
    port = a.port or saved_port(state_dir)
    if not 1 <= port <= 65535:
        print("--port must be 1..65535", file=sys.stderr)
        return 2

    if a.command == "invite":
        if a.list:
            list_invites(state_dir)
            return 0
        if a.revoke:
            if not a.revoke.isalnum():
                print("--revoke needs an invite id (see invite --list)", file=sys.stderr)
                return 2
            with open(state_dir / "revoked", "a") as f:
                f.write(a.revoke + "\n")
            print(f"Revoked {a.revoke}.")
            return 0
        iid, tok = mint(state_dir, port, a.name, a.expires, a.uses)
        print(invite_link(port, tok, a.name))
        print(f"invite id: {iid}", file=sys.stderr)
        return 0

    allow = [h.strip().lower().rstrip(".") for h in a.allow.split(",") if h.strip()]
    if not allow:
        print("--allow MAIL_HOST[,MAIL_HOST...] is required: the proxy only reaches listed mail hosts", file=sys.stderr)
        return 2
    try:
        import websockets  # noqa: F401
    except ImportError:
        print("the python 'websockets' package is required: pip install websockets", file=sys.stderr)
        return 1
    port_file(state_dir).write_text(str(port))
    log = state_dir / "invites.tsv"
    if a.new_invite or not log.exists() or not log.read_text().strip():
        iid, tok = mint(state_dir, port, "local")
        print("Invite link for the Velta PWA (keep it private):")
        print(invite_link(port, tok))
    print(f"Local WebSocket proxy on ws://127.0.0.1:{port} (this device only), invite required.")
    print(f"Allowed mail hosts: {', '.join(allow)}")
    print(f"State: {state_dir}")
    print("Add it in the PWA under Settings -> WebSocket relays, or open the invite link. Ctrl+C stops it.", flush=True)
    env = bridge_env(state_dir, port, allow)
    # Run the bridge in-process and bind loopback only: 127.0.0.1, plus ::1
    # when the system has IPv6, because "localhost" may resolve to ::1 first.
    import asyncio
    os.environ.update(env)
    bridge = load_bridge(state_dir)
    asyncio.run(serve_loopback(bridge, port))
    return 0


if __name__ == "__main__":
    sys.exit(main())
