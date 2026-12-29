#!/usr/bin/env node
// One-time provisioning for the laptop bridge: merge room-provision.json into
// the bridge config (~/.openwork-bridge/config.json), then delete the provision
// file so the room secret never stays in the Nextcloud-synced folder.
//
// Usage: node provision.js <provisionFile> [configDir]
// - configDir defaults to ~/.openwork-bridge (matches bridge/src/config.js on
//   Linux, where APPDATA is unset). Override only for tests.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [provisionFile, configDirArg] = process.argv.slice(2);
if (!provisionFile) {
  console.error("usage: node provision.js <room-provision.json> [configDir]");
  process.exit(2);
}
const configDir = configDirArg && configDirArg.trim()
  ? configDirArg
  : (process.env.OPENWORK_BRIDGE_DIR || join(homedir(), ".openwork-bridge"));

const provision = JSON.parse(readFileSync(provisionFile, "utf8"));
if (!provision.lookupTenant || !provision.lookupSecret) {
  console.error("provision file is missing lookupTenant/lookupSecret");
  process.exit(2);
}

mkdirSync(configDir, { recursive: true });
const configFile = join(configDir, "config.json");
let config = {};
if (existsSync(configFile)) {
  try {
    config = JSON.parse(readFileSync(configFile, "utf8"));
  } catch {
    config = {}; // corrupt config: the bridge itself treats it the same way
  }
}

const changed = [];
for (const key of ["lookupUrl", "lookupTenant", "lookupSecret", "machineName"]) {
  const value = provision[key];
  if (value === undefined || value === "") continue;
  if (config[key] === value) continue;
  config[key] = value;
  changed.push(key);
}
// Name shown on the phone's pairing screen for this machine.
if (!config.machineName) {
  config.machineName = "Laptop";
  changed.push("machineName");
}

writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n", "utf8");
try {
  chmodSync(configFile, 0o600);
} catch {}

rmSync(provisionFile, { force: true });
console.log(`provisioned ${changed.join(", ") || "nothing (already set)"} -> ${configFile}; provision file deleted`);
