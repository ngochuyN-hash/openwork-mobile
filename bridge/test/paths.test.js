import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  openworkDataDir, openworkDataDirCandidates, openworkFilePath, resolveOpenworkDirFor,
} from "../src/paths.js";

// Môi trường giả: OPENWORK_DIR/APPDATA/XDG_CONFIG_HOME + homedir (USERPROFILE
// trên Windows, HOME trên Linux) trỏ hết vào temp để candidate list đoán được.
const KEYS = ["OPENWORK_DIR", "APPDATA", "XDG_CONFIG_HOME", "USERPROFILE", "HOME"];

function makeFakeEnv() {
  const root = mkdirTemp();
  const home = join(root, "home");
  mkdirSync(home);
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  return { root, home, saved };
}

function restoreEnv(saved) {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

let tmpCounter = 0;
function mkdirTemp() {
  const dir = join(tmpdir(), `ow-paths-test-${process.pid}-${tmpCounter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("paths: OPENWORK_DIR override luôn thắng", () => {
  const env = makeFakeEnv();
  try {
    process.env.OPENWORK_DIR = join(env.root, "override");
    assert.deepEqual(openworkDataDirCandidates(), [process.env.OPENWORK_DIR]);
    assert.equal(openworkDataDir(), process.env.OPENWORK_DIR);
    assert.equal(openworkFilePath("tokens.json"), join(process.env.OPENWORK_DIR, "tokens.json"));
  } finally {
    restoreEnv(env.saved);
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("paths: thứ tự candidate Linux (XDG -> .config/OpenWork -> .config/openwork -> .openwork)", () => {
  const env = makeFakeEnv();
  try {
    process.env.XDG_CONFIG_HOME = join(env.root, "xdg");
    const expected = [
      join(env.root, "xdg", "OpenWork"),
      join(env.home, ".config", "OpenWork"),
      join(env.home, ".config", "openwork"),
      join(env.home, ".openwork"),
    ];
    assert.deepEqual(openworkDataDirCandidates(), expected);
    // Chưa có gì tồn tại -> default là candidate ĐẦU TIÊN.
    assert.equal(openworkDataDir(), expected[0]);
  } finally {
    restoreEnv(env.saved);
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("paths: XDG_CONFIG_HOME unset -> fallback ~/.config/OpenWork", () => {
  const env = makeFakeEnv();
  try {
    assert.deepEqual(openworkDataDirCandidates(), [
      join(env.home, ".config", "OpenWork"),
      join(env.home, ".config", "openwork"),
      join(env.home, ".openwork"),
    ]);
    assert.equal(openworkDataDir(), join(env.home, ".config", "OpenWork"));
  } finally {
    restoreEnv(env.saved);
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("paths: candidate đầu tiên tồn tại thì được chọn", () => {
  const env = makeFakeEnv();
  try {
    process.env.XDG_CONFIG_HOME = join(env.root, "xdg");
    mkdirSync(join(env.root, "xdg", "OpenWork"), { recursive: true });
    assert.equal(openworkDataDir(), join(env.root, "xdg", "OpenWork"));
  } finally {
    restoreEnv(env.saved);
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("paths: resolveOpenworkDirFor tìm đúng candidate CHỨA file (mỗi file một nơi)", () => {
  const env = makeFakeEnv();
  try {
    process.env.XDG_CONFIG_HOME = join(env.root, "xdg");
    // Tránh cạm bẫy FS: trên Windows .config/OpenWork và .config/openwork là
    // MỘT thư mục (case-insensitive), nên test dùng XDG và ~/.openwork — hai
    // tên không trùng case nào.
    const xdgOpenWork = join(env.root, "xdg", "OpenWork");
    const openworkHome = join(env.home, ".openwork");
    mkdirSync(xdgOpenWork, { recursive: true });
    mkdirSync(openworkHome, { recursive: true });
    // tokens.json chỉ tồn tại ở ~/.openwork (candidate CUỐI) — qua hết 1-3.
    writeFileSync(join(openworkHome, "tokens.json"), "{}");

    assert.equal(resolveOpenworkDirFor("tokens.json"), openworkHome);
    assert.equal(openworkFilePath("tokens.json"), join(openworkHome, "tokens.json"));
    // File không tồn tại ở đâu -> về default (candidate đầu tiên tồn tại).
    assert.equal(resolveOpenworkDirFor("engine-instances.json"), xdgOpenWork);
    assert.equal(openworkDataDir(), xdgOpenWork);
  } finally {
    restoreEnv(env.saved);
    rmSync(env.root, { recursive: true, force: true });
  }
});
