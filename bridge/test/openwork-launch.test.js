import { test } from "node:test";
import assert from "node:assert/strict";
import { isOpenWorkExeName, normalizeExePathInput, candidateExeEntries } from "../src/openwork-launch.js";

// Chốt chặn RCE của route POST /api/openwork/path: path gõ từ điện thoại
// được lưu vào config.openworkExe, và config đó bị spawn() thật ở
// /api/openwork/wake + auto-launch lúc boot. exists + isFile là không đủ —
// chỉ đúng tên OpenWork.exe mới được lọt tới chỗ spawn.
test("isOpenWorkExeName: chỉ nhận đúng tên OpenWork.exe (không phân biệt hoa thường)", () => {
  assert.equal(isOpenWorkExeName("C:\\Users\\tester\\AppData\\Local\\Programs\\@openworkdesktop\\OpenWork.exe"), true);
  assert.equal(isOpenWorkExeName("D:\\Apps\\OPENWORK.EXE"), true);
  assert.equal(isOpenWorkExeName("  C:\\Apps\\openwork.exe  "), true);
});

test("isOpenWorkExeName: chặn file thực thi khác + rác, kể cả file tồn tại", () => {
  assert.equal(isOpenWorkExeName("C:\\Windows\\System32\\calc.exe"), false);
  assert.equal(isOpenWorkExeName("C:\\Windows\\System32\\cmd.exe"), false);
  assert.equal(isOpenWorkExeName("C:\\Users\\tester\\AppData\\Local\\Temp\\khong-phai-exe.txt"), false);
  assert.equal(isOpenWorkExeName("C:\\Apps\\OpenWork.exe.bak"), false);
  assert.equal(isOpenWorkExeName("C:\\Apps\\MyOpenWork.exe"), false);
  assert.equal(isOpenWorkExeName(""), false);
  assert.equal(isOpenWorkExeName(null), false);
  assert.equal(isOpenWorkExeName(undefined), false);
});

// Người dùng dán "Copy as path" từ PowerShell là đường dẫn CÓ dấu nháy kép.
// Không bóc ra thì existsSync() luôn false và họ tưởng mình gõ sai đường dẫn.
test("normalizeExePathInput: bóc dấu nháy kép / nháy đơn do copy từ shell", () => {
  const raw = '"C:\\Users\\tester\\AppData\\Local\\Programs\\@openworkdesktop\\OpenWork.exe"';
  assert.equal(normalizeExePathInput(raw), "C:\\Users\\tester\\AppData\\Local\\Programs\\@openworkdesktop\\OpenWork.exe");
  assert.equal(normalizeExePathInput("  'C:\\Apps\\OpenWork.exe'  "), "C:\\Apps\\OpenWork.exe");
  assert.equal(normalizeExePathInput('"\'C:\\Apps\\OpenWork.exe\'"'), "C:\\Apps\\OpenWork.exe");
  assert.equal(normalizeExePathInput('""C:\\Apps\\OpenWork.exe""'), "C:\\Apps\\OpenWork.exe");
});

test("normalizeExePathInput: đường dẫn thường giữ nguyên, rác thì rỗng", () => {
  assert.equal(normalizeExePathInput("C:\\Apps\\OpenWork.exe"), "C:\\Apps\\OpenWork.exe");
  assert.equal(normalizeExePathInput("  C:\\Apps\\OpenWork.exe  "), "C:\\Apps\\OpenWork.exe");
  assert.equal(normalizeExePathInput('C:\\Apps\\có "dấu" trong tên\\OpenWork.exe'), 'C:\\Apps\\có "dấu" trong tên\\OpenWork.exe');
  assert.equal(normalizeExePathInput('"'), '"', "một dấu nháy lẻ thì không phải nháy bao quanh, giữ nguyên");
  assert.equal(normalizeExePathInput('""'), "");
  assert.equal(normalizeExePathInput("   "), "");
  assert.equal(normalizeExePathInput(null), "");
  assert.equal(normalizeExePathInput(undefined), "");
});

// Sắp xếp lại để normalize phải chạy TRƯỚC isOpenWorkExeName: đường dẫn bọc
// nháy có basename là `OpenWork.exe"` nên tên file sai — nếu ai đó kiểm tra tên
// trước, chuỗi hợp lệ sẽ bị từ chối.
test("bóc nháy xong thì tên file phải khớp OpenWork.exe", () => {
  const raw = '"C:\\Apps\\OpenWork.exe"';
  assert.equal(isOpenWorkExeName(raw), false, "chưa bóc thì tên file có dấu nháy");
  assert.equal(isOpenWorkExeName(normalizeExePathInput(raw)), true);
});

// Cùng cửa route đó nhưng biến thể MẠNG: \host\share\OpenWork.exe qua được
// existsSync, mà spawn() lúc đó chạy code do NGƯỜI GIỮ share cung cấp — không
// phải file nằm sẵn trên máy chủ nhà. Path tương đối cũng cấm cho tồn nghĩa.
test("isOpenWorkExeName: chặn UNC/WebDAV và path tương đối, chỉ nhận ổ local", () => {
  assert.equal(isOpenWorkExeName("\\\\may-le\\share\\OpenWork.exe"), false, "UNC path bị chặn");
  assert.equal(isOpenWorkExeName("//may-le/share/OpenWork.exe"), false, "dạng gạch xuôi của UNC cũng bị chặn");
  assert.equal(isOpenWorkExeName("Apps\\OpenWork.exe"), false, "path tương đối bị chặn");
  assert.equal(isOpenWorkExeName("OpenWork.exe"), false, "chỉ tên file không phải đường dẫn tuyệt đối");
  assert.equal(isOpenWorkExeName("C:OpenWork.exe"), false, "thiếu dấu sổ sau ký tự ổ");
  assert.equal(isOpenWorkExeName("C:\\Apps\\OpenWork.exe"), true, "ổ local vẫn đi qua");
  assert.equal(isOpenWorkExeName("D:/Apps/openwork.exe"), true, "gạch xuôi trên ổ local vẫn đi qua");
});

// Linux (Debian): binary desktop tên "openwork" (/usr/bin/openwork hoặc
// /opt/OpenWork/OpenWork) — tuyệt đối tên đó mới được spawn (cùng cửa RCE).
test("isOpenWorkExeName: theo platform — Linux nhận basename openwork, Windows vẫn chỉ .exe", () => {
  if (process.platform === "win32") {
    // Windows KHÔNG đổi: /usr/bin/openwork không phải đường dẫn ổ local.
    assert.equal(isOpenWorkExeName("/usr/bin/openwork"), false);
    assert.equal(isOpenWorkExeName("/opt/OpenWork/OpenWork"), false);
  } else {
    assert.equal(isOpenWorkExeName("/usr/bin/openwork"), true);
    assert.equal(isOpenWorkExeName("/opt/OpenWork/OpenWork"), true);
    assert.equal(isOpenWorkExeName("/opt/OpenWork/openwork"), true, "không phân biệt hoa thường");
    assert.equal(isOpenWorkExeName("/opt/OpenWork/OPENWORK"), true);
    assert.equal(isOpenWorkExeName("/usr/bin/opencode"), false);
    assert.equal(isOpenWorkExeName("/usr/bin/openwork-old"), false);
    assert.equal(isOpenWorkExeName("/usr/bin/openwork.bak"), false);
  }
});

// Thứ tự candidate: env -> config -> wellknown; Linux thêm đúng 2 chỗ hay gặp.
test("candidateExeEntries: Linux wellknown /opt + /usr/bin đứng sau env/config, Windows không đổi", () => {
  const entries = candidateExeEntries("");
  if (process.platform === "win32") {
    assert.ok(!entries.some((e) => e.path === "/opt/OpenWork/OpenWork" || e.path === "/usr/bin/openwork"),
      "Windows không được lọt candidate Linux");
  } else {
    assert.deepEqual(entries.filter((e) => e.source === "wellknown"), [
      { path: "/opt/OpenWork/OpenWork", source: "wellknown" },
      { path: "/usr/bin/openwork", source: "wellknown" },
    ]);
  }
});
