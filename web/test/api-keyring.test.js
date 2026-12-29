// Unit tests for the keyring ("bundle of machine keys") and the one-time
// migration in web/src/api.js.
//
// The module must stay import-safe in bare Node: no localStorage access at
// import time (the old migrateKeys IIFE used to run right at import, which made
// the module untestable). The browser globals are shimmed here BEFORE the
// dynamic import below, and api.js itself never touches them at top level.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installBrowserShim, createStorageShim } from "./helpers/shim.js";

// House rule: tests never touch a real bridge / openwork data directory.
// Browser + data-dir shim dùng chung — web/test/helpers/shim.js.
installBrowserShim();

// Round 4 tách api.js: chìa/phòng ở lib/identity-store, chùm chìa ở lib/keyring
// — test vẫn thao tác qua MỘT namespace `api` như trước.
const api = {
  ...(await import("../src/lib/identity-store.js")),
  ...(await import("../src/lib/keyring.js")),
  ...(await import("../src/api.js")),
};

const readKeys = () => JSON.parse(localStorage.getItem("owm_keys") ?? "null");

// Node không có window.dispatchEvent thật (shim để window = globalThis) — ghim
// lại bằng stub để đếm sự kiện mà không đụng helpers/shim.js dùng chung. Trả
// hàm restore: gọi trong finally, trả lại mảng sự kiện đã bắn.
function stubKeyEvents() {
  const events = [];
  const origDispatch = window.dispatchEvent;
  window.dispatchEvent = (e) => {
    events.push(e?.type);
    return true;
  };
  return () => {
    window.dispatchEvent = origDispatch;
    return events;
  };
}

beforeEach(() => {
  globalThis.localStorage = createStorageShim();
});

// ---- keyring: addKey / removeKey ----

test("addKey adds exactly one entry to the keyring (owm_keys)", () => {
  api.addKey({ tenant: "Studio-PC", token: "tok-1", name: "Studio" });
  const keys = readKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].tenant, "studio-pc"); // tenant ids normalize to lower case
  assert.equal(keys[0].token, "tok-1");
  assert.equal(keys[0].name, "Studio");
  assert.equal(typeof keys[0].addedAt, "number");
});

test("addKey with the SAME tenant replaces the key instead of duplicating", () => {
  api.addKey({ tenant: "a", token: "tok-1", name: "Old" });
  api.addKey({ tenant: "a", token: "tok-2", name: "New" });
  const keys = readKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].token, "tok-2");
  assert.equal(keys[0].name, "New");
});

test("addKey with a different tenant appends a second entry", () => {
  api.addKey({ tenant: "a", token: "tok-1" });
  api.addKey({ tenant: "b", token: "tok-2" });
  assert.equal(readKeys().length, 2);
});

test("removeKey on the ACTIVE key promotes keys[0] to active", () => {
  api.addKey({ tenant: "a", token: "tok-a", name: "A" });
  api.addKey({ tenant: "b", token: "tok-b", name: "B" });
  api.setToken("tok-a");
  api.setTenant("a", "A");

  assert.equal(api.removeKey("a"), true);
  assert.equal(api.getToken(), "tok-b");
  assert.equal(api.getTenant(), "b");
  const keys = readKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].tenant, "b");
});

test("removeKey on a NON-active key leaves the active machine untouched", () => {
  api.addKey({ tenant: "a", token: "tok-a" });
  api.addKey({ tenant: "b", token: "tok-b" });
  api.setToken("tok-b");
  api.setTenant("b");

  assert.equal(api.removeKey("a"), false);
  assert.equal(api.getToken(), "tok-b");
  assert.equal(api.getTenant(), "b");
  assert.equal(readKeys().length, 1);
});

test("removing the last key clears owm_token/owm_tenant (back to pairing)", () => {
  api.addKey({ tenant: "a", token: "tok-a", name: "A" });
  api.setToken("tok-a");
  api.setTenant("a", "A");

  assert.equal(api.removeKey("a"), true);
  assert.equal(localStorage.getItem("owm_token"), null);
  assert.equal(localStorage.getItem("owm_tenant"), null);
  assert.equal(api.getToken(), "");
  assert.equal(api.getTenant(), "");
  assert.equal(readKeys().length, 0);
});

// ---- listKeys: bản chép cờ active ----

test("listKeys returns every key and flags the ACTIVE one", () => {
  api.addKey({ tenant: "a", token: "tok-a", name: "A" });
  api.addKey({ tenant: "b", token: "tok-b", name: "B" });
  api.setToken("tok-b");
  api.setTenant("b", "B");

  const keys = api.listKeys();
  assert.equal(keys.length, 2);
  const a = keys.find((k) => k.tenant === "a");
  const b = keys.find((k) => k.tenant === "b");
  assert.equal(a.active, false);
  assert.equal(b.active, true);
  assert.equal(b.token, "tok-b");
  assert.equal(b.name, "B");
  assert.equal(typeof b.addedAt, "number");
});

test("listKeys flags the roomless key (tenant \"\") when no room is active", () => {
  api.addKey({ tenant: "", token: "tok-main", name: "Main" });
  api.addKey({ tenant: "a", token: "tok-a" });
  api.setToken("tok-main"); // active = máy chính, không phòng

  const main = api.listKeys().find((k) => k.tenant === "");
  assert.equal(main.active, true);
  assert.equal(api.listKeys().find((k) => k.tenant === "a").active, false);
});

test("listKeys returns COPIES: editing the result never touches the stored keyring", () => {
  api.addKey({ tenant: "a", token: "tok-a" });
  const keys = api.listKeys();
  keys[0].token = "forged";
  keys.pop();
  assert.equal(readKeys()[0].token, "tok-a");
  assert.equal(readKeys().length, 1);
});

// ---- switchKey: đổi máy active KHÔNG phá chùm ----

test("switchKey switches token + tenant + name and keeps every other key", () => {
  api.addKey({ tenant: "a", token: "tok-a", name: "A" });
  api.addKey({ tenant: "b", token: "tok-b", name: "B" });
  api.setToken("tok-a");
  api.setTenant("a", "A");

  const restore = stubKeyEvents(); // notifyKeysChanged cần window.dispatchEvent
  try {
    assert.equal(api.switchKey("B"), true); // normalizeTenant qua contract, chữ hoa vẫn tới được
    assert.equal(api.getToken(), "tok-b");
    assert.equal(api.getTenant(), "b");
    assert.equal(api.getTenantName(), "B");
  } finally {
    restore();
  }
  // Chùm chìa nguyên vẹn: máy cũ vẫn paired, token cũ chưa bị xóa.
  const keys = readKeys();
  assert.equal(keys.length, 2);
  assert.equal(keys.some((k) => k.tenant === "a" && k.token === "tok-a"), true);
  assert.equal(keys.some((k) => k.tenant === "b" && k.token === "tok-b"), true);
});

test("switchKey to the roomless key clears the stale room (clearTenant BEFORE setTenant)", () => {
  api.addKey({ tenant: "a", token: "tok-a", name: "A" });
  api.addKey({ tenant: "", token: "tok-main", name: "Main" });
  api.setToken("tok-a");
  api.setTenant("a", "A");

  const restore = stubKeyEvents();
  try {
    assert.equal(api.switchKey(""), true);
  } finally {
    restore();
  }
  assert.equal(api.getToken(), "tok-main");
  assert.equal(api.getTenant(), "");
  // Phòng cũ phải biến mất khỏi storage luôn: setTenant("") cố ý KHÔNG ghi,
  // nên thiếu clearTenant thì owm_tenant còn nguyên và mọi request đi nhầm phòng.
  assert.equal(localStorage.getItem("owm_tenant"), null);
  assert.equal(localStorage.getItem("owm_tenant_name"), null);
});

test("switchKey returns false for an unknown tenant and changes nothing", () => {
  api.addKey({ tenant: "a", token: "tok-a", name: "A" });
  api.setToken("tok-a");
  api.setTenant("a", "A");

  assert.equal(api.switchKey("zzz"), false);
  assert.equal(api.getToken(), "tok-a");
  assert.equal(api.getTenant(), "a");
  assert.equal(readKeys().length, 1);
});

test("switchKey returns false when the key is already active (and fires no event)", () => {
  api.addKey({ tenant: "a", token: "tok-a", name: "A" });
  api.addKey({ tenant: "b", token: "tok-b", name: "B" });
  api.setToken("tok-a");
  api.setTenant("a", "A");

  const restore = stubKeyEvents();
  try {
    assert.equal(api.switchKey("a"), false); // đã active rồi: không đổi, không bắn
    assert.equal(api.switchKey("b"), true); // đổi thật
    assert.equal(api.switchKey("b"), false); // lần hai: đã active rồi
  } finally {
    restore();
  }
  const events = restore();
  assert.deepEqual(events, ["owm:keys"]);
});

test("switchKey notifies the app (owm:keys) exactly once per real switch", () => {
  api.addKey({ tenant: "a", token: "tok-a" });
  api.addKey({ tenant: "b", token: "tok-b" });
  api.setToken("tok-a");
  api.setTenant("a");

  const restore = stubKeyEvents();
  try {
    assert.equal(api.switchKey("b"), true);
    assert.equal(api.switchKey("a"), true);
  } finally {
    restore();
  }
  assert.deepEqual(restore(), ["owm:keys", "owm:keys"]);
});

// ---- migrateKeys (old single token -> owm_keys) ----

test("migrateKeys promotes the legacy single token into the keyring, once", () => {
  localStorage.setItem("owm_token", "legacy-tok");
  localStorage.setItem("owm_tenant", "Legacy-Room");
  localStorage.setItem("owm_tenant_name", "Phòng khách");

  api.migrateKeys();
  let keys = readKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].tenant, "legacy-room"); // normalized to lower case
  assert.equal(keys[0].token, "legacy-tok");
  assert.equal(keys[0].name, "Phòng khách");
  assert.equal(typeof keys[0].addedAt, "number");

  api.migrateKeys(); // a second run must not duplicate
  keys = readKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].token, "legacy-tok");
});

test("migrateKeys keeps an existing owm_keys untouched", () => {
  const existing = [{ tenant: "x", token: "tok-x", name: "X", addedAt: 1 }];
  localStorage.setItem("owm_keys", JSON.stringify(existing));
  localStorage.setItem("owm_token", "other-tok");
  localStorage.setItem("owm_tenant", "other");

  api.migrateKeys();
  assert.equal(localStorage.getItem("owm_keys"), JSON.stringify(existing));
});

test("migrateKeys does nothing without a legacy token", () => {
  api.migrateKeys();
  assert.equal(localStorage.getItem("owm_keys"), null);
});

test("importing api.js touches no storage (migration is lazy, not an IIFE)", async () => {
  const reads = [];
  const recording = createStorageShim();
  const origGet = recording.getItem;
  recording.getItem = (k) => {
    reads.push(k);
    return origGet(k);
  };
  globalThis.localStorage = recording;
  try {
    // Distinct query => a fresh module instance; any import-time localStorage
    // read (a reintroduced IIFE) would land in `reads` and fail this test.
    await import("../src/api.js?probe=import-side-effects");
  } finally {
    globalThis.localStorage = createStorageShim();
  }
  assert.deepEqual(reads, []);
});
