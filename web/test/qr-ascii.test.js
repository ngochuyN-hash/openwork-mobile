import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQrAscii, qrSvg, qrSvgFromGrid } from "../src/lib/qr-ascii.js";

// Authentic qrcode-terminal output (vendor: bridge/src/vendor/qrcode-terminal)
// for a representative pairing URL (host, code and room all placeholder-shaped).
// 33x33 modules (QR version 4): line 0 is the top border, lines 1..17 are body
// (2 module rows each), left/right '█' columns are the quiet-zone border.
const QR_LINES = [
  "▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄",
  "█ ▄▄▄▄▄ █   █▄ ▀▄ █▄ █▀▄▄██ ▄▄▄▄▄ █",
  "█ █   █ █ ▀▄ █▀▀  ▄█▄█▄▄█▄█ █   █ █",
  "█ █▄▄▄█ █▀██▀▀ █▄▄▄▄ ▀ █▄██ █▄▄▄█ █",
  "█▄▄▄▄▄▄▄█▄▀▄█ █▄▀▄▀ ▀▄▀▄█ █▄▄▄▄▄▄▄█",
  "█▄▄██ ▄▄██▀▀▄▀█▀ ▀█▀ ▄▄▄▀█▀█ █▄ ▄▄█",
  "█ ▄███ ▄▄ █▀ ▄▄  █  █▄ █▄▀▀ ▀▀▀▄▄██",
  "██▄█▀ ▄▄█ █▄█▄▀█ ██▀ ▄▄   ▀▄▀▄▄█▄▄█",
  "███▄██▀▄█▀███▀██ ▄▀▄█ ▀    ███ ▄▄██",
  "█▄▀▀▄▄ ▄▀ ██▄▀▄ ▀ █▀█▀▄ ▀▄█▄▀▄▀██▄█",
  "█▀ █▀▄▀▄ ▀   ▄ ▄▄ ▀ ██▀▄▄▀▄█  ▀▄▄██",
  "█ ▀▀█ █▄ █▄██▄ ▀▀ ▀▀▄█ █▀█ ▄ ▄▀██▄█",
  "███ ▀▄▄▄▀█▀██▀█▀ █ █▀▄▀▀▄█▄ ▄██▄▄██",
  "█▄▄██▄▄▄▄ ▄▄▄▀▄▄▀ ▄ ▄ ▄▄▀ ▄▄▄ ▀█ ██",
  "█ ▄▄▄▄▄ █▀▀█ ▄ ▄▄▀▀▄▀  ▀█ █▄█ █▄ ▀█",
  "█ █   █ █▄ ██▄ ▀ ▀ ▀█ ▄▄▀ ▄ ▄ ▄▀███",
  "█ █▄▄▄█ █▀▄▄█▀█▀ █  ▀▀ ██▀█ █ ▄████",
  "█▄▄▄▄▄▄▄█▄█▄▄█▄▄▄▄▄▄▄█▄▄▄▄██▄████▄█",
];
const REAL_QR = QR_LINES.join("\n") + "\n";

// The 7x7 finder pattern is a QR-spec constant (same in every code), so checking
// it at the three corners proves the half-block decode is not inverted/off-by-one.
const FINDER = [
  [1, 1, 1, 1, 1, 1, 1],
  [1, 0, 0, 0, 0, 0, 1],
  [1, 0, 1, 1, 1, 0, 1],
  [1, 0, 1, 1, 1, 0, 1],
  [1, 0, 1, 1, 1, 0, 1],
  [1, 0, 0, 0, 0, 0, 1],
  [1, 1, 1, 1, 1, 1, 1],
];
function finderAt(grid, r0, c0) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const black = Boolean(grid[r0 + r][c0 + c]);
      if (black !== (FINDER[r][c] === 1)) return false;
    }
  }
  return true;
}

test("parseQrAscii: authentic vendor QR -> square 33x33 grid", () => {
  const grid = parseQrAscii(REAL_QR);
  assert.ok(Array.isArray(grid), "grid should parse");
  assert.equal(grid.length, 33);
  assert.equal(grid[0].length, 33);
});

test("parseQrAscii: all three finder patterns present (decode not inverted)", () => {
  const grid = parseQrAscii(REAL_QR);
  const n = grid.length;
  assert.ok(finderAt(grid, 0, 0), "top-left finder");
  assert.ok(finderAt(grid, 0, n - 7), "top-right finder");
  assert.ok(finderAt(grid, n - 7, 0), "bottom-left finder");
});

test("parseQrAscii: junk / wrong shapes -> null (never throws)", () => {
  assert.equal(parseQrAscii(""), null);
  assert.equal(parseQrAscii(null), null);
  assert.equal(parseQrAscii(undefined), null);
  assert.equal(parseQrAscii("not a qr\njust some text"), null);
  // Two lines only -> too short.
  assert.equal(parseQrAscii("aaa\nbbb\n"), null);
});

test("qrSvgFromGrid: one black rect per module + white background + quiet zone", () => {
  const grid = parseQrAscii(REAL_QR);
  let blackModules = 0;
  for (const row of grid) for (const cell of row) if (cell) blackModules++;
  const svg = qrSvgFromGrid(grid, { cell: 8, quiet: 4 });
  assert.ok(svg.startsWith("<svg"), "should be an <svg> string");
  assert.ok(svg.includes('shape-rendering="crispEdges"'), "crisp edges for scanners");
  assert.ok(svg.includes('fill="#ffffff"'), "white background");
  // background rect + one rect per black module.
  assert.equal((svg.match(/<rect/g) || []).length, blackModules + 1);
  // size = (modules + 2*quiet) * cell.
  assert.ok(svg.includes(`width="${(33 + 8) * 8}"`), "quiet-zone-aware width");
});

test("qrSvg: chains parse+render; empty for junk", () => {
  const svg = qrSvg(REAL_QR, { cell: 6 });
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.length > 1000);
  assert.equal(qrSvg("junk"), "");
  assert.equal(qrSvg(null), "");
});

test("qrSvgFromGrid: empty/invalid grid -> empty string", () => {
  assert.equal(qrSvgFromGrid([]), "");
  assert.equal(qrSvgFromGrid(null), "");
  assert.equal(qrSvgFromGrid([[]]), "");
});
