// Camera QR scanner for the pairing / Add-machine screen.
//
// Uses the browser's NATIVE BarcodeDetector (Chrome on Android, Edge on
// Windows) — no QR-decode library is bundled, keeping the app dependency-free.
// Browsers without it (Safari / iPhone) report status "unsupported" and the
// pairing screen falls back to the Paste-link button and manual entry.
//
// The component owns the camera lifecycle: it opens the stream when `active`
// flips true, draws frames to a hidden canvas, and calls `onScan(text)` once a
// QR is read (then stops itself). `onStatus` reports progress/failures so the
// parent can show the right fallback. Callbacks are read through refs so the
// scan loop never closes over a stale handler.
import { useEffect, useRef } from "preact/hooks";

// How often (ms) we hand a frame to the detector. ~5.5/s balances speed against
// battery/heat; QR detection does not need 60fps.
const SCAN_INTERVAL_MS = 180;

export function QrScanner({ active, onScan, onStatus }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(0);
  const detectorRef = useRef(null);
  const runningRef = useRef(false);
  // Latest-callback refs (the effect only re-runs on `active`, so reading the
  // props directly inside the loop would freeze the first render's closures).
  const onScanRef = useRef(onScan);
  const onStatusRef = useRef(onStatus);
  onScanRef.current = onScan;
  onStatusRef.current = onStatus;

  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;

    const report = (status, message = "") => {
      if (!cancelled) onStatusRef.current?.({ status, message });
    };

    function stopStream() {
      runningRef.current = false;
      cancelAnimationFrame(rafRef.current);
      const stream = streamRef.current;
      if (stream) stream.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      const video = videoRef.current;
      if (video) video.srcObject = null;
    }

    async function start() {
      // Capability gate: no BarcodeDetector or no camera API -> tell the parent
      // so it can show paste/manual instead of a dead viewfinder.
      if (
        typeof globalThis.BarcodeDetector === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        report(
          "unsupported",
          "This browser can't scan QR codes here. Use “Paste link”, or open the link on this phone."
        );
        return;
      }
      report("starting", "Starting camera…");
      try {
        detectorRef.current = new globalThis.BarcodeDetector({ formats: ["qr_code"] });
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) {
          stopStream();
          return;
        }
        video.srcObject = stream;
        video.setAttribute("playsinline", "");
        video.muted = true;
        await video.play();
        runningRef.current = true;
        report("running", "");
        tick();
      } catch (e) {
        if (cancelled) return;
        stopStream();
        const name = e?.name || "";
        if (name === "NotAllowedError" || name === "SecurityError") {
          report(
            "denied",
            "Camera access was blocked. Allow the camera for this site, or use “Paste link”."
          );
        } else if (name === "NotFoundError" || name === "OverconstrainedError" || name === "NotReadableError") {
          report("error", "No available camera. Use “Paste link”, or enter the code manually.");
        } else {
          report("error", `Camera failed to start (${name || e?.message || "error"}). Use “Paste link” instead.`);
        }
      }
    }

    async function tick() {
      if (cancelled || !runningRef.current) return;
      const video = videoRef.current;
      const detector = detectorRef.current;
      if (video && detector && video.readyState >= 2 && video.videoWidth) {
        const now = performance.now();
        if (now - (tick._last || 0) > SCAN_INTERVAL_MS) {
          tick._last = now;
          try {
            const canvas = canvasRef.current;
            if (canvas) {
              canvas.width = video.videoWidth;
              canvas.height = video.videoHeight;
              const ctx = canvas.getContext("2d", { willReadFrequently: true });
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
              const codes = await detector.detect(canvas);
              if (codes && codes.length && codes[0].rawValue) {
                const value = codes[0].rawValue;
                stopStream();
                report("done", "");
                onScanRef.current?.(value);
                return;
              }
            }
          } catch {
            // A transient detect() failure (e.g. frame not ready) is harmless —
            // keep scanning on the next frame.
          }
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    }

    start();
    return () => {
      cancelled = true;
      stopStream();
    };
  }, [active]);

  if (!active) return null;

  return (
    <div class="qr-scan">
      <video class="qr-scan-video" ref={videoRef} muted playsinline />
      {/* Hidden working canvas: only used as a detect() source, never shown. */}
      <canvas class="qr-scan-canvas" ref={canvasRef} aria-hidden="true" />
      <div class="qr-scan-frame" aria-hidden="true">
        <span class="qr-scan-corner tl" />
        <span class="qr-scan-corner tr" />
        <span class="qr-scan-corner bl" />
        <span class="qr-scan-corner br" />
      </div>
    </div>
  );
}
