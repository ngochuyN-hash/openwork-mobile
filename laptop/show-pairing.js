#!/usr/bin/env node
// Build the "pair your phone" HTML page for the laptop launcher.
//
// Reads the master token from the bridge config, then asks the bridge for the
// current pairing code (8 chars, 30 min, single use) — retrying until the bridge
// answers, because the bridge has no public JSON /health (that path falls
// through to the SPA shell). Renders a SCANNABLE QR (the invite link, which
// carries both the code and the room) as the primary way in — with the link + a
// copy button beneath it and the room/code kept as a manual fallback.
//
// The QR is drawn as an inline <svg> by the same pure parser the web app tests
// cover (web/src/lib/qr-ascii.js), so there is one source of truth for the
// half-block ASCII -> bitmap decode and it needs no JavaScript to scan.
//
// Usage: node show-pairing.js [port=8788] [configDir]
// Prints the HTML file path on stdout; exits 1 when the bridge or token is
// unreachable.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { qrSvg } from "../web/src/lib/qr-ascii.js";

const port = Number(process.argv[2] || 8788);
const configDir = (process.argv[3] || process.env.OPENWORK_BRIDGE_DIR || join(homedir(), ".openwork-bridge")).trim();
const base = `http://127.0.0.1:${port}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function esc(value) {
  return String(value ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

const configFile = join(configDir, "config.json");
if (!existsSync(configFile)) {
  console.error(`bridge config not found: ${configFile}`);
  process.exit(1);
}
const config = JSON.parse(readFileSync(configFile, "utf8"));
const token = typeof config.mobileToken === "string" ? config.mobileToken : "";
if (!token) {
  console.error("bridge config has no mobileToken");
  process.exit(1);
}

// Gate readiness on the pairing-code endpoint itself: retry until the bridge
// answers with a live code. It is "up" the moment this succeeds, so a cold
// bridge (or one still discovering the openwork-server) is simply waited out.
let pairing = null;
for (let i = 0; i < 40; i += 1) {
  pairing = await fetch(`${base}/api/pairing-code`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  }).then((r) => r.json().catch(() => null)).catch(() => null);
  if (pairing?.codeFormatted) break;
  await sleep(500);
}
if (!pairing?.codeFormatted) {
  console.error("bridge /api/pairing-code did not answer within 20s - is the bridge running?");
  process.exit(1);
}

let restartNote = "";
try {
  const state = await fetch(`${base}/api/state`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  }).then((r) => r.json().catch(() => null));
  if (state?.restartRequired) {
    restartNote = `<p class="warn"><b>One-time step:</b> restart the OpenWork desktop app once, then tap Recheck in the phone app.</p>`;
  }
} catch {}

// Scannable QR from the bridge's ASCII (the invite link). Empty string when the
// ASCII cannot be parsed — fall back to showing the code so pairing is never
// blocked by a render problem.
const room = config.lookupTenant || "";
const pairUrl = pairing.pairUrl ?? "";
const qrMarkup = qrSvg(pairing.qr, { cell: 8 });

const qrBlock = qrMarkup
  ? `<div class="qr-wrap">${qrMarkup}</div>`
  : `<div class="qr-fail">QR could not be rendered on this machine — use the code and room below, or copy the invite link.</div>`;

const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenWork Mobile - pair the phone</title>
<style>
 body { font-family: system-ui, sans-serif; max-width: 560px; margin: 32px auto; padding: 0 16px; color: #1a1a1a; line-height: 1.5; }
 h2 { text-align: center; margin-bottom: 4px; }
 .sub { text-align: center; color: #666; margin-top: 0; }
 .qr-wrap { text-align: center; margin: 20px 0; }
 .qr-wrap svg { width: min(320px, 78vw); height: auto; display: block; margin: 0 auto; border: 1px solid #eee; border-radius: 12px; }
 .qr-fail { color: #b00; text-align: center; margin: 16px 0; }
 .link-row { display: flex; gap: 8px; align-items: stretch; margin: 16px 0; }
 .link-row code { flex: 1; font-size: 11px; word-break: break-all; background: #f4f4f5; border: 1px solid #ddd; border-radius: 8px; padding: 8px 10px; }
 .link-row button { flex-shrink: 0; }
 ol { line-height: 1.8; padding-left: 20px; }
 .box { border: 1px solid #ddd; border-radius: 10px; padding: 14px 18px; margin: 16px 0; background: #fafafa; }
 .room { text-align: center; font-size: 16px; }
 .code { font-size: 40px; font-weight: 700; letter-spacing: 4px; text-align: center; margin: 8px 0; }
 .muted { color: #666; text-align: center; font-size: 13px; }
 .warn { color: #b00; }
 button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid #ccc; background: #fff; cursor: pointer; }
 button:active { background: #f0f0f0; }
 details { margin: 12px 0; }
 summary { cursor: pointer; color: #444; }
 pre.qr { font-size: 7px; line-height: 7px; text-align: center; overflow-x: auto; }
</style></head>
<body>
 <h2>Pair your phone with this laptop</h2>
 <p class="sub">Scan the QR code — no typing needed.</p>

 ${qrBlock}

 <ol>
  <li>On the phone, open the <b>OpenWork Mobile</b> app.</li>
  <li>Go to <b>Settings &rarr; Add machine</b> (the camera opens automatically).</li>
  <li>Point it at this QR code. Done.</li>
 </ol>

 <div class="link-row">
  <code id="invite">${esc(pairUrl)}</code>
  <button type="button" id="copy" onclick="copyInvite()">Copy link</button>
 </div>
 <p class="muted">Can't scan? Copy the link above and open it on this phone, or use the code below.</p>

 <details>
  <summary>Enter it manually instead</summary>
  <div class="box">
   <div class="room">Room name: <b>${esc(room)}</b></div>
   <div class="code">${esc(pairing.codeFormatted)}</div>
   ${pairing.secondsLeft ? `<p class="muted">Valid for ~${Math.floor((pairing.secondsLeft ?? 0) / 60)} min, works exactly once.</p>` : ""}
  </div>
 </details>

 <p class="muted">The app then lists both computers in <b>Settings &rarr; Machines</b>; tap one to switch.</p>
 ${restartNote}
 <details><summary>QR text (troubleshooting)</summary><pre class="qr">${esc(pairing.qr ?? "")}</pre></details>

 <script>
  function copyInvite() {
   var text = document.getElementById('invite').textContent;
   var btn = document.getElementById('copy');
   function done(ok) { btn.textContent = ok ? 'Copied!' : 'Press & hold to copy'; setTimeout(function () { btn.textContent = 'Copy link'; }, 2000); }
   if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
   } else { done(false); }
  }
 </script>
</body></html>
`;

const out = process.env.TMPDIR || "/tmp";
const file = join(out, "owm-mobile-pairing.html");
writeFileSync(file, html, "utf8");
console.log(file);
