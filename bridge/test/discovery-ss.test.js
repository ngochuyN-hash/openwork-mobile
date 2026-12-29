import { test } from "node:test";
import assert from "node:assert/strict";
import { parseListeningSsPorts, parseListeningPorts } from "../src/discovery.js";

// `ss -ltnp` sample thật (Debian 13, Linux). Chạy được trên MỌI platform vì
// parse là hàm thuần — Windows runner vẫn cover code nhánh Linux.
const SS_SAMPLE = [
  "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
  "LISTEN 0      128        127.0.0.1:64749      0.0.0.0:*     users:((\"opencode.exe\",pid=11068,fd=17))",
  "LISTEN 0      5          0.0.0.0:62222       0.0.0.0:*     users:((\"opencode\",pid=11068,fd=18))",
  "LISTEN 0      128        127.0.0.1:64750      0.0.0.0:*     users:((\"other\",pid=110680,fd=20))",
  "LISTEN 0      128           [::]:8788           [::]:*     users:((\"node\",pid=999,fd=19))",
  "LISTEN 0      4096     127.0.0.53%lo:53      0.0.0.0:*     users:((\"systemd-resolved\",pid=456,fd=17))",
  "LISTEN 0      128      *:64749               *:*           users:((\"dup\",pid=11068,fd=21))",
].join("\n");

test("parseListeningSsPorts: lọc đúng pid, đếm cột 4, gộp trùng", () => {
  assert.deepEqual(parseListeningSsPorts(SS_SAMPLE, 11068).sort((a, b) => a - b), [62222, 64749]);
});

test("parseListeningSsPorts: pid khớp TRỌN SỐ — pid=11068 không nuốt pid=110680", () => {
  assert.deepEqual(parseListeningSsPorts(SS_SAMPLE, 110680), [64750]);
  assert.deepEqual(parseListeningSsPorts(SS_SAMPLE, 1106), [], "pid=1106 không được khớp pid=11068/110680");
});

test("parseListeningSsPorts: [::]:port và IP:PORT, port không phải số thì bỏ", () => {
  assert.deepEqual(parseListeningSsPorts(SS_SAMPLE, 999), [8788]);
  assert.deepEqual(parseListeningSsPorts(SS_SAMPLE, 456), [53], "127.0.0.53%lo:53 vẫn parse được cổng");
});

test("parseListeningSsPorts: rác/nội dung rỗng -> []", () => {
  assert.deepEqual(parseListeningSsPorts("", 1), []);
  assert.deepEqual(parseListeningSsPorts(null, 1), []);
  assert.deepEqual(parseListeningSsPorts("garbage line without pid", 1), []);
  assert.deepEqual(parseListeningSsPorts(SS_SAMPLE, 0), []);
  assert.deepEqual(parseListeningSsPorts(SS_SAMPLE, -1), []);
});

// Windows nhánh netstat giữ nguyên hành vi (cùng độ bao phủ cũ).
test("parseListeningPorts: netstat sample gốc vẫn đúng", () => {
  const netstat = [
    "",
    "  TCP    127.0.0.1:62222    0.0.0.0:0    LISTENING    14316",
    "  TCP    127.0.0.1:49362    0.0.0.0:0    LISTENING    14316",
    "  TCP    127.0.0.1:62223    0.0.0.0:0    LISTENING    9999",
  ].join("\r\n");
  assert.deepEqual(parseListeningPorts(netstat, 14316).sort(), [49362, 62222]);
  assert.deepEqual(parseListeningPorts(netstat, 9999), [62223]);
});
