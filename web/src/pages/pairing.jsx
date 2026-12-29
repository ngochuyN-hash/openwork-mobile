import { useEffect, useState } from "preact/hooks";
import { apiPair } from "../api.js";
import {
  parsePairingLink,
  parsePermanentKey,
  pairingCodeFromHash,
  setTenant,
  setToken,
} from "../lib/identity-store.js";
import { errorSentence } from "../lib/net.js";
import { Banner } from "../components/ui.jsx";
import { OpenWorkMark } from "../components/logo.jsx";
import { QrScanner } from "../components/qr-scanner.jsx";
import {
  BRIDGE_ROUTES,
  ErrorCode,
  TENANT_HASH_KEY,
  normalizeTenant,
} from "../../../shared/contract.js";

// Roomless key/QR: the worker refuses every roomless web entry with
// 400 tenant_required — the message must only name paths that still exist
// (a full link with &m=, or the room box below).
const TENANT_HINT = `Key/QR code missing room parameter — use the full pairing/master link with &${TENANT_HASH_KEY}= from your computer, or enter the room name in the Room field and try again.`;

// The computer side shows a QR (and the link it encodes). Scanning it, or
// pasting that link, is the default way in — the link carries BOTH the code and
// the room, so there is nothing to type. Manual code/key entry stays as the
// fallback for keyboards-only or camera-less situations.
const UNSUPPORTED_SCAN =
  "This browser can't scan QR codes here. Use “Paste link”, or open the pairing link on this phone.";

// Màn vào app: QR là mặc định (quét hoặc dán link), còn code/key gõ tay là
// đường dự phòng. Link QR #p= (và master #t=) tự vào trước khi tới màn này.
export function PairingScreen({ onPaired, onCancel }) {
  const [code, setCode] = useState("");
  const [key, setKey] = useState("");
  const [room, setRoom] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  // Camera scanner state. scanActive drives the camera; scanInfo carries the
  // latest status/message so we can show the right fallback when it can't run.
  const [scanActive, setScanActive] = useState(false);
  const [scanInfo, setScanInfo] = useState({ status: "idle", message: "" });

  async function pairWithCode(codeValue) {
    setBusy(true);
    setError("");
    setStatus("Pairing…");
    // Ô Room áp cho CẢ đường mã 8 ký tự: worker từ chối mọi /api/pair không
    // mang phòng (tenant_required), và điện thoại đã ghép máy khác thì
    // getTenant() là phòng máy CŨ — gửi phòng gõ tay qua override (apiPair
    // dùng nó cho cả header lẫn chìa trong chùm). Link/QR có &m= đã setTenant
    // từ trước nên ô trống vẫn pairing được như cũ.
    const typedRoom = normalizeTenant(room);
    try {
      const { token } = await apiPair(codeValue, "", typedRoom ? { tenant: typedRoom } : {});
      setToken(token);
      if (typedRoom) setTenant(typedRoom); // máy vừa ghép thành máy active
      onPaired();
    } catch (e) {
      setStatus("");
      setError(e.code === ErrorCode.TENANT_REQUIRED ? TENANT_HINT : errorSentence(e));
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    const value = code.trim().toUpperCase().replace(/[\s-]/g, "");
    if (value) pairWithCode(value);
  }

  async function loginWithKey() {
    const parsed = parsePermanentKey(key);
    if (!parsed) {
      setError("Invalid key — copy master link or key from OpenPocket.");
      return;
    }
    // The room box only backfills a BARE key (no &m=): a full master link
    // already carries its room and wins over what is typed here.
    const typedRoom = normalizeTenant(room);
    if (!parsed.tenant && typedRoom) parsed.tenant = typedRoom;
    setBusy(true);
    setError("");
    setStatus("Unlocking…");
    try {
      if (!parsed.tenant) {
        // Still roomless: the worker answers 400 tenant_required (it never
        // fans a roomless key out to machines) — surface that hint verbatim.
        const res = await fetch(BRIDGE_ROUTES.state, { headers: { authorization: `Bearer ${parsed.token}` } });
        const payload = await res.json().catch(() => null);
        if (payload?.code === ErrorCode.TENANT_REQUIRED) throw new Error(TENANT_HINT);
        if (!res.ok) throw new Error(payload?.message ?? `HTTP ${res.status}`);
        parsed.tenant = normalizeTenant(payload?.edge?.tenant);
        if (!parsed.tenant) throw new Error("This machine has no room configured — use the 8-character pairing code.");
      }
      setToken(parsed.token);
      setTenant(parsed.tenant);
      onPaired();
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
      setStatus("");
    }
  }

  // One entry point for anything that arrives as TEXT: a scanned QR, a pasted
  // link, or a typed-then-pasted code. Routes by shape:
  //   #p=CODE&m=ROOM  -> one-time pairing link (the QR case): pair directly.
  //   #t=TOKEN / bare ow*_ key -> permanent master: unlock with key.
  //   anything else   -> bare 8-char code.
  function connectFromText(text) {
    const t = String(text ?? "").trim();
    if (!t || busy) return;
    const link = parsePairingLink(t);
    if (link) {
      // setTenant writes localStorage synchronously; apiPair then falls back to
      // getTenant() for the room header — the exact path the #p= auto-pair uses.
      if (link.tenant) setTenant(link.tenant);
      pairWithCode(link.code);
      return;
    }
    if (parsePermanentKey(t)) {
      setKey(t);
      loginWithKey();
      return;
    }
    const bare = t.toUpperCase().replace(/[\s-]/g, "");
    if (bare) pairWithCode(bare);
  }

  function handleScan(text) {
    setScanActive(false); // stop the camera before pairing
    connectFromText(text);
  }

  function handleScanStatus(info) {
    setScanInfo(info);
    // Terminal failures: drop the (dead) viewfinder so the fallback UI shows.
    if (info.status === "unsupported" || info.status === "denied" || info.status === "error") {
      setScanActive(false);
    }
  }

  async function pasteLink() {
    setError("");
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !text.trim()) {
        setError("Clipboard is empty — copy the pairing link or scan the QR on your computer first.");
        return;
      }
      connectFromText(text);
    } catch {
      setError("Couldn't read the clipboard. Long-press a text box and tap Paste, or enter the code manually.");
    }
  }

  function startScan() {
    setError("");
    setScanInfo({ status: "starting", message: "" });
    setScanActive(true);
  }

  useEffect(() => {
    // A #p=/#t= link in the URL already pairs on its own — no camera needed.
    const fromHash = pairingCodeFromHash();
    if (fromHash) {
      pairWithCode(fromHash);
      return;
    }
    // Default to QR: open the camera where the browser can actually scan, so
    // "Add machine" -> camera is already up. Where it can't (Safari/iPhone),
    // say so and lean on paste/manual instead of a dead viewfinder.
    if (typeof globalThis.BarcodeDetector !== "undefined" && navigator.mediaDevices?.getUserMedia) {
      setScanActive(true);
    } else {
      setScanInfo({ status: "unsupported", message: UNSUPPORTED_SCAN });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div class="view no-nav pair-view">
      <div class="pair-hero">
        <OpenWorkMark className="pair-logo" />
        <h2>OpenWork Mobile</h2>
        <div class="pair-sub">OpenWork in your pocket</div>
      </div>

      <div class="card">
        {/* ---- Scan / paste (the default way in) ---- */}
        <div class="pair-scan">
          {scanActive ? (
            <div class="pair-scan-live">
              <QrScanner active={scanActive} onScan={handleScan} onStatus={handleScanStatus} />
              <p class="pair-scan-hint">
                {scanInfo.status === "starting"
                  ? "Starting camera…"
                  : "Point at the QR code shown on your computer."}
              </p>
              <button type="button" class="btn ghost" onClick={() => setScanActive(false)}>
                Stop scanning
              </button>
            </div>
          ) : (
            <div class="pair-scan-idle">
              {scanInfo.status !== "unsupported" && (
                <button type="button" class="btn pair-btn pair-scan-btn" onClick={startScan} disabled={busy}>
                  Scan QR code
                </button>
              )}
              {scanInfo.message && <p class="pair-scan-msg">{scanInfo.message}</p>}
            </div>
          )}
        </div>

        <div class="pair-paste-row">
          <button type="button" class="btn" onClick={pasteLink} disabled={busy}>
            Paste link
          </button>
        </div>

        <div class="pair-or"><span>or type it</span></div>

        {/* ---- Manual fallback: temporary code ---- */}
        <label class="field" for="pair-code">Temporary code (8 chars)</label>
        <input
          id="pair-code"
          class="pair-code-input"
          type="text"
          autocomplete="one-time-code"
          autocapitalize="characters"
          spellcheck={false}
          value={code}
          onInput={(e) => setCode(e.currentTarget.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
        <div class="sheet-actions">
          <button class="btn pair-btn" disabled={busy || !code.trim()} onClick={submit}>
            {busy ? status || "Pairing…" : "Connect"}
          </button>
        </div>

        <div class="pair-or"><span>or</span></div>

        {/* ---- Manual fallback: permanent key ---- */}
        <label class="field" for="pair-key">Permanent key</label>
        <input
          id="pair-key"
          class="pair-key-input"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          value={key}
          onInput={(e) => setKey(e.currentTarget.value)}
          onKeyDown={(e) => e.key === "Enter" && loginWithKey()}
        />
        <label class="field" for="pair-room" style="margin-top:10px">Room (if key doesn't include it)</label>
        <input
          id="pair-room"
          class="pair-key-input"
          type="text"
          autocomplete="off"
          autocapitalize="none"
          spellcheck={false}
          value={room}
          onInput={(e) => setRoom(e.currentTarget.value)}
          onKeyDown={(e) => e.key === "Enter" && loginWithKey()}
        />
        <div class="sheet-actions">
          <button class="btn pair-btn" disabled={busy || !key.trim()} onClick={loginWithKey}>
            {busy ? status || "Unlocking…" : "Connect with key"}
          </button>
        </div>

        {busy && status && !error && <p class="pair-hint">{status}</p>}
        {error && <Banner kind="err">{error}</Banner>}

        {/* Luồng "thêm máy" (đã paired) cho nút lui về Cài đặt — màn đăng nhập
            lần đầu KHÔNG truyền onCancel nên không bao giờ thấy nút này. */}
        {onCancel && (
          <div class="sheet-actions" style="margin-top:12px">
            <button type="button" class="btn ghost" onClick={onCancel}>
              Back to settings
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
