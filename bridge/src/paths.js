import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// Where OpenWork desktop keeps its runtime data (server.json, tokens.json,
// engine-instances.json). Override with OPENWORK_DIR for tests.
//
// Windows: %APPDATA%\openwork (unchanged). Linux: candidate list in order —
// first directory that exists wins; none exists -> first candidate as default.
// Per-file lookup uses resolveOpenworkDirFor so tokens.json and
// engine-instances.json can live in different candidates.
export function openworkDataDirCandidates() {
  const override = (process.env.OPENWORK_DIR || "").trim();
  if (override) return [override];
  const appData = process.env.APPDATA;
  if (appData) return [join(appData, "openwork")];
  const home = homedir();
  const xdg = (process.env.XDG_CONFIG_HOME || "").trim();
  const candidates = [];
  if (xdg) candidates.push(join(xdg, "OpenWork"));
  candidates.push(join(home, ".config", "OpenWork"));
  candidates.push(join(home, ".config", "openwork"));
  candidates.push(join(home, ".openwork"));
  return candidates;
}

export function openworkDataDir() {
  const candidates = openworkDataDirCandidates();
  if (candidates.length === 1) return candidates[0]; // override / APPDATA giữ nguyên hành vi cũ
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0];
}

// Tìm đúng candidate có CHỨA file này (engine-instances.json và tokens.json
// có thể nằm ở chỗ khác nhau); không thấy file ở đâu thì về default.
export function resolveOpenworkDirFor(fileName) {
  const candidates = openworkDataDirCandidates();
  if (candidates.length === 1) return candidates[0];
  for (const dir of candidates) {
    if (existsSync(join(dir, fileName))) return dir;
  }
  return openworkDataDir();
}

export function openworkFilePath(name) {
  return join(resolveOpenworkDirFor(name), name);
}
