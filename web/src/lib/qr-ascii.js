// Parse the half-block ASCII QR that qrcode-terminal emits into a module grid
// (true = black), then render it as a crisp, scannable SVG.
//
// Why this exists: the bridge's /api/pairing-code returns the QR as ASCII
// (qrcode-terminal, {small:true}). That ASCII is COLOR-INVERTED — qrcode-terminal
// was written for dark terminals, so it encodes a dark module as the SPACE
// character and a light one as a full block. Displaying it raw (as the laptop
// page used to) gives an inverted QR that phone cameras refuse to read. The
// desktop GUI already solves this with QrAsciiRenderer (desktop/src/
// PairingQrDialog.cs); this is the faithful web port of its ParseDataModules so
// the laptop pairing page can draw a real black-on-white QR.
//
// Pure and DOM-free so `node --test` can cover it; the SVG is a plain string.

const UPPER_HALF = "\u2580"; // ▀  upper half block
const LOWER_HALF = "\u2584"; // ▄  lower half block
// \u2588 █ full block = light (white) in the inverted scheme.

function isAll(line, ch) {
  if (!line.length) return false;
  for (const c of line) if (c !== ch) return false;
  return true;
}

/**
 * ASCII QR -> module grid (grid[row][col], true = black).
 * Mirrors QrAsciiRenderer.ParseDataModules: skips the top border line, strips
 * the left/right '█' quiet columns, decodes each half-block char into two module
 * rows, trims the vendor's single trailing padding row, and requires a square.
 *
 * @param {string} ascii
 * @returns {boolean[][] | null} null when the input cannot be a QR.
 */
export function parseQrAscii(ascii) {
  if (!ascii) return null;
  const lines = String(ascii).replace(/\r/g, "").split("\n");
  let last = lines.length - 1;
  while (last >= 0 && lines[last].length === 0) last--; // trailing '\n'
  if (last < 2) return null;

  // Bottom border only exists for even-module QRs (a line of all '▀'); body
  // lines always start with '█', so they can never be mistaken for it.
  let to = last;
  if (isAll(lines[to], UPPER_HALF)) to--;
  if (to < 1) return null;

  const lineLen = lines[1].length;
  const cols = lineLen - 2; // drop the left + right '█' border columns
  if (cols <= 0) return null;

  // Each text line carries two module rows (half blocks).
  const grid = Array.from({ length: to * 2 }, () => new Array(cols).fill(false));
  for (let i = 1; i <= to; i++) {
    const line = lines[i];
    if (line.length !== lineLen) return null;
    for (let c = 0; c < cols; c++) {
      const ch = line[c + 1]; // +1 skips the left border column
      if (ch === " ") {
        // BLACK_ALL: both halves dark.
        grid[2 * (i - 1)][c] = true;
        grid[2 * (i - 1) + 1][c] = true;
      } else if (ch === UPPER_HALF) {
        // WHITE_BLACK: top light, bottom dark.
        grid[2 * (i - 1) + 1][c] = true;
      } else if (ch === LOWER_HALF) {
        // BLACK_WHITE: top dark, bottom light.
        grid[2 * (i - 1)][c] = true;
      }
      // FULL_BLOCK and anything unrecognized: light (no assignment).
    }
  }

  // Odd-module QRs get exactly one all-white padding row at the end — trim it
  // so the grid is square. Count down until a row with any black is hit.
  let endRow = to * 2;
  while (endRow > 0) {
    let anyBlack = false;
    for (let c = 0; c < cols; c++) {
      if (grid[endRow - 1][c]) {
        anyBlack = true;
        break;
      }
    }
    if (!anyBlack) endRow--;
    else break;
  }
  if (endRow !== cols) return null; // QR must be square; mismatch = parse failed

  return grid.slice(0, endRow).map((row) => row.slice());
}

/**
 * Module grid -> SVG string (black on white, with a quiet-zone margin).
 * `shape-rendering="crispEdges"` keeps module edges sharp so scanners read it.
 *
 * @param {boolean[][]} grid
 * @param {{cell?:number, quiet?:number}} [opts]
 * @returns {string} "" when grid is empty.
 */
export function qrSvgFromGrid(grid, { cell = 8, quiet = 4 } = {}) {
  if (!Array.isArray(grid) || !grid.length || !grid[0].length) return "";
  const rows = grid.length;
  const cols = grid[0].length;
  const size = (cols + quiet * 2) * cell;
  const rects = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (grid[r][c]) {
        rects.push(
          `<rect x="${(c + quiet) * cell}" y="${(r + quiet) * cell}" width="${cell}" height="${cell}"/>`
        );
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" ` +
    `viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code">` +
    `<rect width="${size}" height="${size}" fill="#ffffff"/>` +
    `<g fill="#000000">${rects.join("")}</g></svg>`
  );
}

/** ASCII QR -> SVG string. Returns "" when the ASCII cannot be parsed. */
export function qrSvg(ascii, opts) {
  return qrSvgFromGrid(parseQrAscii(ascii), opts);
}
