import { test } from "node:test";
import assert from "node:assert/strict";
import { installBrowserShim } from "./helpers/shim.js";

// House rule: tests never touch a real bridge / openwork data directory.
installBrowserShim();

const { parsePermanentKey, parsePairingLink, setTenant, getTenant, getTenantName } = await import(
  "../src/lib/identity-store.js"
);

test("parsePermanentKey: link master #t=...&m=... -> token + tenant đã normalize", () => {
  const parsed = parsePermanentKey("https://app/#t=owd_abcd1234ef56&m=My%20Room");
  assert.equal(parsed.token, "owd_abcd1234ef56");
  assert.equal(parsed.tenant, "my room"); // normalizeTenant: trim + lowercase (luật contract)
});

test("parsePermanentKey: khóa trần không kèm phòng -> tenant rỗng", () => {
  assert.deepEqual(parsePermanentKey("owd_abcdef123456"), { token: "owd_abcdef123456", tenant: "" });
  assert.deepEqual(parsePermanentKey("  owt_0011ff2233  "), { token: "owt_0011ff2233", tenant: "" });
});

test("parsePermanentKey: chuỗi lạ -> null (không ném)", () => {
  assert.equal(parsePermanentKey("junk"), null);
  assert.equal(parsePermanentKey(""), null);
  assert.equal(parsePermanentKey(null), null);
  assert.equal(parsePermanentKey(undefined), null);
});

test("parsePermanentKey: khoảng trắng/newline giữa chừng bị gọt trước khi so khóa trần", () => {
  assert.deepEqual(parsePermanentKey("owd_abcd1234ef56\n1234"), {
    token: "owd_abcd1234ef561234",
    tenant: "",
  });
});

test("setTenant chuẩn hóa qua normalizeTenant (một quy tắc ba tầng)", () => {
  setTenant("  MyRoom  ");
  assert.equal(getTenant(), "myroom");
});

// --- parsePairingLink: the QR / paste-link path (mirror of parsePermanentKey) ---

test("parsePairingLink: link #p=CODE&m=ROOM -> code + tenant đã normalize", () => {
  const parsed = parsePairingLink("https://your-worker.workers.dev/#p=ABCD1234&m=tester");
  assert.equal(parsed.code, "ABCD1234");
  assert.equal(parsed.tenant, "tester");
});

test("parsePairingLink: room có khoảng trắng được decode + normalize", () => {
  const parsed = parsePairingLink("https://x/#p=ABCD1234&m=My%20Room");
  assert.equal(parsed.code, "ABCD1234");
  assert.equal(parsed.tenant, "my room");
});

test("parsePairingLink: link không kèm room -> tenant rỗng", () => {
  const parsed = parsePairingLink("https://x/#p=ABCD1234");
  assert.deepEqual(parsed, { code: "ABCD1234", tenant: "" });
});

test("parsePairingLink: chỉ cần #p= anywhere trong chuỗi (paste có rác xung quanh)", () => {
  const parsed = parsePairingLink("look: https://x/#p=ZZ99YY88&m=room-1 done");
  assert.equal(parsed.code, "ZZ99YY88");
  assert.equal(parsed.tenant, "room-1");
});

test("parsePairingLink: KHÔNG phải link ghép (#t= master, code trần, rác) -> null", () => {
  assert.equal(parsePairingLink("https://x/#t=owd_abcd1234&m=room"), null); // master link
  assert.equal(parsePairingLink("ABCD-1234"), null); // bare code, no #p=
  assert.equal(parsePairingLink("junk"), null);
  assert.equal(parsePairingLink(""), null);
  assert.equal(parsePairingLink(null), null);
  assert.equal(parsePairingLink(undefined), null);
});
