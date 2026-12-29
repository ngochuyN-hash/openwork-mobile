#!/usr/bin/env python3
"""Keep a phone-friendly OpenWork Mobile link in the Nextcloud-synced workspace.

Run by a scheduled task every 2 minutes. It reads the bridge's own state over
localhost, and only fetches a new one-time pairing code when the tunnel URL
changes or the cached code is about to expire. It never writes the permanent
master token into the synced folder.
"""
from __future__ import annotations

import html as html_lib
import io
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DATA = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming")) / "openwork-bridge"
CFG = DATA / "config.json"
STATE = DATA / "mobile-link-state.json"
HTML_FILE = ROOT / "mobile-link.html"
TXT_FILE = ROOT / "mobile-url.txt"
QR_FILE = ROOT / "mobile-qr.png"
MIN_CODE_LIFE_SECONDS = 300


def log(message: str) -> None:
    print(f"[mobile-link] {message}")


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def write_if_changed(path: Path, text: str) -> bool:
    try:
        if path.read_text(encoding="utf-8") == text:
            return False
    except Exception:
        pass
    path.write_text(text, encoding="utf-8")
    return True


def api(cfg: dict, route: str) -> dict:
    url = f"http://127.0.0.1:{cfg.get('port', 8788)}{route}"
    request = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {cfg['mobileToken']}"},
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def build_html(pair_url: str, code: str, expires_at: float, tunnel: str) -> str:
    safe_url = html_lib.escape(pair_url, quote=True)
    js_url = json.dumps(pair_url)
    stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(expires_at))
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenWork Mobile - current link</title>
<style>
body {{ font: 17px/1.5 system-ui, sans-serif; margin: 1.2rem; color: #16202b; }}
h1 {{ font-size: 1.3rem; }}
a.open {{ display: block; padding: 1rem; margin: 1.2rem 0; background: #0b57d0;
          color: white; border-radius: 12px; text-decoration: none; font-weight: 700;
          text-align: center; }}
code {{ overflow-wrap: anywhere; background: #eef2f7; padding: .15rem .3rem; border-radius: 4px; }}
small {{ color: #5f6b7a; }}
</style>
</head>
<body>
<h1>OpenWork Mobile - current link</h1>
<p>Tap the button to open the app at the current address. The pairing code is
included in the link, so the phone pairs automatically.</p>
<a class="open" href="{safe_url}">Open OpenWork Mobile</a>
<p>Pairing code: <b>{html_lib.escape(code)}</b><br>
<small>Valid until {html_lib.escape(stamp)}. A fresh code appears here automatically.</small></p>
<p>If the button does nothing, copy this address into your browser:<br>
<code>{safe_url}</code></p>
<p><small>Tunnel: {html_lib.escape(tunnel)}</small></p>
<script>location.replace({js_url});</script>
</body>
</html>
"""


def main() -> int:
    cfg = read_json(CFG)
    if not cfg or not cfg.get("mobileToken"):
        log(f"no bridge config at {CFG}")
        return 2

    try:
        state = api(cfg, "/api/state")
    except Exception as error:
        log(f"bridge unreachable ({type(error).__name__}); keeping existing files")
        return 0

    tunnel_info = state.get("tunnel") or {}
    url = str(tunnel_info.get("url") or "")
    if tunnel_info.get("phase") != "up" or not url.startswith("https://"):
        log(f"tunnel phase={tunnel_info.get('phase')!r}, url={url!r}; keeping existing files")
        return 0

    cached = read_json(STATE, {}) or {}
    expires_at = float(cached.get("expiresAt") or 0)
    if (
        cached.get("url") == url
        and cached.get("pairUrl")
        and expires_at - time.time() > MIN_CODE_LIFE_SECONDS
    ):
        pair_url = str(cached["pairUrl"])
        code = str(cached.get("codeFormatted") or cached.get("code") or "")
        log("reusing current pairing code")
    else:
        try:
            pairing = api(cfg, "/api/pairing-code")
        except Exception as error:
            log(f"cannot fetch pairing code ({type(error).__name__}); keeping existing files")
            return 0
        pair_url = str(pairing["pairUrl"])
        code = str(pairing.get("codeFormatted") or pairing.get("code") or "")
        cached = {
            "url": url,
            "pairUrl": pair_url,
            "code": pairing.get("code"),
            "codeFormatted": code,
            "expiresAt": time.time() + float(pairing.get("secondsLeft") or 1800),
        }

    expires_at = float(cached["expiresAt"])
    text = (
        "OpenWork Mobile - current pairing link\n\n"
        "Open this on your phone (it pairs automatically):\n"
        f"{pair_url}\n\n"
        f"Pairing code: {code}\n"
        f"Valid until: {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(expires_at))}\n"
        f"Tunnel: {url}\n"
    )
    page = build_html(pair_url, code, expires_at, url)

    changed = []
    if write_if_changed(TXT_FILE, text):
        changed.append(TXT_FILE.name)
    if write_if_changed(HTML_FILE, page):
        changed.append(HTML_FILE.name)
    try:
        import qrcode

        image = qrcode.make(pair_url)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        data = buffer.getvalue()
        if not QR_FILE.exists() or QR_FILE.read_bytes() != data:
            QR_FILE.write_bytes(data)
            changed.append(QR_FILE.name)
    except Exception as error:
        log(f"QR image skipped ({type(error).__name__}: {error})")

    STATE.write_text(json.dumps(cached, indent=2), encoding="utf-8")
    log(f"tunnel={url} code={code} changed={','.join(changed) or 'none'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
