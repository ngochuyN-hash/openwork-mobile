import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  apiRecheck,
  apiDevices,
  apiRevokeDevice,
  apiWakeOpenWork,
  apiOpenWorkPath,
  apiPairingCode,
  apiRestartTunnel,
  apiSetMachineName,
  ow,
  owEngineReloadAll,
} from "../api.js";
import { getTenant, getTenantName, getToken } from "../lib/identity-store.js";
import { normalizeTenant } from "../../../shared/contract.js";
import { listKeys, notifyKeysChanged, removeKey, switchKey } from "../lib/keyring.js";
import { unwrap } from "../lib/format.js";
import { createTapGuard } from "../lib/tap-guard.js";
import { UNPAIRED_SENTENCE, errorSentence, isUnpaired } from "../lib/net.js";
import {
  formatPairingCountdown,
  pairingDeadline,
  pairingSecondsLeft,
} from "../lib/pairing-code.js";
import { qrSvg } from "../lib/qr-ascii.js";
import { webBuildId } from "../lib/format.js";
import { useConfirm, Banner } from "../components/ui.jsx";
import { PcsIcon } from "../components/icons.jsx";
import { OpenWorkFix } from "../components/openwork-fix.jsx";
import {
  createOpenWorkFixFlow,
  mergeCandidates,
  openworkFoundOf,
  openworkRunningOf,
  openworkStatusLabel,
  OPENWORK_SAVED_BUT_NOT_FOUND,
} from "../lib/openwork-fix.js";
import {
  deviceListOf,
  formatDeviceTime,
  openworkInfoChanged,
  tunnelStatusLabel,
  tryCopyText,
} from "../lib/settings-state.js";
import { navigate } from "../app.jsx";

export function SettingsPage({ state, onRecheck, onUnpaired, onAddMachine }) {
  const [busy, setBusy] = useState(false);
  const [waking, setWaking] = useState(false);
  const [wakeMsg, setWakeMsg] = useState("");
  const [checkMsg, setCheckMsg] = useState("");
  const [confirmDialog, askConfirm] = useConfirm();
  // Khoá chạm kép theo hành động (invariant ở lib/tap-guard.js): state `busy`
  // chỉ đổi ở render kế tiếp, hai chạm liền nhau chạy cùng handler cũ. Trước
  // đây các nút trang này KHÔNG có khoá nào — chạm kép bắn hai POST/DELETE.
  // Mỗi hành động một chìa, nên hai hành động khác nhau vẫn song song được;
  // Revoke/Unpair khỏi khoá: hộp xác nhận của useConfirm đã chặn bấm kép.
  const tapGuard = useRef(createTapGuard()).current;
  // Máy trạng thái sửa-OpenWork dùng chung với banner (app.jsx) nằm ở
  // lib/openwork-fix.js — trước đây hai màn giữ tay hai bản chép và đã lệch
  // (dọn candidates, override). Phần dưới chỉ còn policy riêng của màn này.
  const flow = useMemo(
    () => createOpenWorkFixFlow({ apiOpenWorkPath, apiWakeOpenWork, apiRecheck, onRecheck }),
    [apiOpenWorkPath, apiWakeOpenWork, apiRecheck, onRecheck]
  );
  const [devices, setDevices] = useState(null);
  const [devicesErr, setDevicesErr] = useState(false);
  const [thisDeviceLabel, setThisDeviceLabel] = useState("");

  // OpenWork desktop trên máy tính: object `openwork` từ /api/state. Sau khi bấm
  // "Chỉ đường dẫn" thành công thì bridge trả về openwork mới — giữ ở state để
  // vẽ ngay, khỏi đợi vòng poll sau.
  const [openworkOverride, setOpenworkOverride] = useState(null);
  const [savingPath, setSavingPath] = useState(false);
  const [pathMsg, setPathMsg] = useState("");
  const [pathErr, setPathErr] = useState("");
  // Bật/tắt khối chọn đường dẫn. Mặc định MỞ khi chưa tìm thấy (đó là lúc cần),
  // và người dùng bấm "Đổi đường dẫn" để mở khi đã tìm thấy.
  const [editing, setEditing] = useState(false);
  // Bridge trả `candidates` khi wake không tìm thấy exe — đổ vào chung bộ chọn.
  const [wakeCandidates, setWakeCandidates] = useState([]);

  // --- Nhóm 2: ghép thiết bị khác · tên máy · restart tunnel · nạp lại engine ---
  // Mã ghép: bridge trả `secondsLeft` TẠI THỜI ĐIỂM fetch nên phải quy về mốc
  // tuyệt đối (deadline) rồi đếm lùi mỗi giây — tin secondsLeft nguyên si là
  // đồng hồ đứng yên.
  const [pairing, setPairing] = useState(null); // {codeFormatted, pairUrl, deadline}
  const [pairingLeft, setPairingLeft] = useState(0);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingErr, setPairingErr] = useState("");
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tunnelMsg, setTunnelMsg] = useState("");
  const [machineEditing, setMachineEditing] = useState(false);
  const [machineName, setMachineName] = useState("");
  const [machineBusy, setMachineBusy] = useState(false);
  const [machineErr, setMachineErr] = useState("");
  const [reloading, setReloading] = useState(false);
  const [reloadMsg, setReloadMsg] = useState("");

  useEffect(() => {
    let alive = true;
    apiDevices()
      .then((list) => {
        if (alive) setDevices(deviceListOf(list));
      })
      .catch(() => {
        // Danh sách rỗng KÈM nhãn "không tải được" — trước đây lỗi ở đây hiện
        // y hệt "chưa có thiết bị nào", tức nói dối: máy CÓ thiết bị, ta chỉ
        // không đọc được danh sách.
        if (!alive) return;
        setDevices([]);
        setDevicesErr(true);
      });
    if (state?.thisDevice?.label) setThisDeviceLabel(state.thisDevice.label);
    return () => {
      alive = false;
    };
  }, [state?.thisDevice?.id]);

  // /api/state vừa về là sự thật mới nhất: bỏ giá trị tạm để tránh màn hình kẹt ở
  // kết quả cũ mãi (ví dụ vừa cài lại OpenWork ở chỗ khác, poll thấy path mới
  // nhưng UI vẫn vẽ path cũ vì override đè lên).
  //
  // PHẢI so NỘI DUNG, không so đồng nhất tham chiếu: app poll /api/state mỗi
  // 15s và mỗi lần JSON.parse sinh object `openwork` MỚI, nên `[state?.openwork]`
  // là deps luôn "đổi". Bản cũ vì thế xoá override đúng 15 giây sau khi bấm
  // "Chỉ đường dẫn" — kể cả khi poll CHƯA kịp thấy thay đổi — làm màn Cài đặt
  // quay về "chưa thấy exe" và mở lại khối chọn dù người dùng vừa làm đúng.
  const polledOpenwork = state?.openwork ?? null;
  const lastPolled = useRef(polledOpenwork);
  useEffect(() => {
    const prev = lastPolled.current;
    lastPolled.current = polledOpenwork;
    if (!openworkInfoChanged(prev, polledOpenwork)) return;
    setOpenworkOverride(null);
  }, [polledOpenwork]);

  // Đếm lùi mỗi giây khi mã ghép đang hiện.
  //
  // Bản cũ dựa vào `[pairing?.deadline]` và đọc `pairing.deadline` BÊN TRONG —
  // đúng một lần vì deadline là số, nhưng effect KHÔNG hề tự hủy khi hết hạn:
  // interval chạy mãi (mỗi giây một setState trên màn đang mở) và quan trọng hơn
  // là khi người dùng bấm "Đóng" (`setPairing(null)`) thì `pairing` không còn
  // nhưng deadline vẫn là số -> deps KHÔNG đổi -> effect không chạy lại -> timer
  // cũ tiếp tục setPairingLeft mãi mãi sau khi component con đã đóng. Giờ dừng
  // thật sự: về 0 là clearInterval, và "Đóng" cũng tắt vì `pairing` null.
  useEffect(() => {
    if (!pairing) return undefined;
    const tick = () => {
      const left = pairingSecondsLeft(pairing.deadline);
      setPairingLeft(left);
      if (left <= 0) clearInterval(timer);
    };
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [pairing]);

  async function revoke(device) {
    askConfirm({
      title: "Revoke this device?",
      body: `"${device.label}" will permanently lose access (it must be paired again with a new code).`,
      confirmLabel: "Revoke",
      onConfirm: async () => {
        setDevicesErr(false);
        try {
          const payload = await apiRevokeDevice(device.id);
          // `deviceListOf` chuẩn hoá: bridge trả `{ok, devices}`, nhưng nếu
          // response thiếu `devices` thì `setDevices(undefined)` làm render vỡ
          // (`devices.length` của undefined) — sập trắng cả màn Cài đặt sau khi
          // đúng một cú bấm.
          setDevices(deviceListOf(payload));
        } catch {
          // Thu hồi hỏng (mạng, 404 vì thiết bị đã bị thu hồi từ máy khác) thì
          // báo, không im lặng — và nạp lại danh sách để không bỏ sót hàng cũ.
          setDevicesErr(true);
          try {
            setDevices(deviceListOf(await apiDevices()));
          } catch {
            /* giữ danh sách cũ */
          }
        }
      },
    });
  }

  async function recheck() {
    if (!tapGuard.begin("recheck")) return;
    setBusy(true);
    setCheckMsg("");
    try {
      await apiRecheck();
      onRecheck();
    } catch (e) {
      // Tunnel chết / 401 phải báo rõ, không im lặng trả nút về trạng thái cũ.
      // Một câu cho 401 trên toàn app (UNPAIRED_SENTENCE) — trước đây màn này
      // còn tự chế một biến thể khác với ba action bên dưới nó.
      setCheckMsg(isUnpaired(e) ? UNPAIRED_SENTENCE : `Check failed: ${errorSentence(e)}`);
    } finally {
      tapGuard.end("recheck");
      setBusy(false);
    }
  }

  async function wake() {
    if (!tapGuard.begin("wake")) return;
    setWaking(true);
    setWakeMsg("");
    try {
      // flow.wake tự recheck khi app đang chạy; câu báo là phần giống nhau của
      // hai màn nên nằm ở lib (wakeMessage).
      setWakeMsg(flow.wakeMessage(await flow.wake()));
    } catch (e) {
      setWakeMsg(errorSentence(e));
      // Không tìm thấy exe: bridge kèm sẵn danh sách đường dẫn nghi vấn — đừng
      // bỏ qua, đưa vào đúng bộ chọn bên dưới. CỘNG DỒN qua mergeCandidates,
      // không thay thế: `setWakeCandidates(e.candidates)` sẽ XOÁ mất ứng viên
      // bridge gửi ở lần bấm trước — cùng cách banner ở app.jsx làm.
      const fresh = flow.candidatesFromError(e);
      if (fresh.length) setWakeCandidates((prev) => mergeCandidates(prev, fresh));
    } finally {
      tapGuard.end("wake");
      setWaking(false);
    }
  }

  /** Gửi 1 đường dẫn exe lên bridge. Contract reject + nhánh "đã lưu mà chưa
   * thấy file" nằm ở lib/openwork-fix.js (dùng chung banner); ở đây chỉ còn
   * policy riêng của màn: vẽ NGAY `openwork` bridge trả về qua override, dọn
   * candidates wake, đóng khối chọn. */
  async function choosePath(path) {
    const target = String(path ?? "").trim();
    if (!target) return;
    if (!tapGuard.begin("choosePath")) return;
    setSavingPath(true);
    setPathMsg("");
    setPathErr("");
    try {
      const payload = await flow.submitPath(target, (fresh) => {
        // Hook "bridge ĐÃ LƯU config" — chạy ở CẢ nhánh thấy/không thấy file
        // (trước đây nằm trước lệnh throw nên đúng vị trí này). Bảng trạng
        // thái phải thấy kết quả mới ngay, kẻo đợi vòng poll 15s kế.
        setOpenworkOverride(fresh?.openwork ?? null);
        setWakeCandidates([]);
        onRecheck();
      });
      // Xong thì đóng khối chọn, không chiếm màn hình.
      setEditing(false);
      // Không lặp lại "bấm Mở OpenWork…" ở đây: điều kiện hiện nút đó đã tự
      // dựng từ `openworkRunning` ngay phía trên, và chỉ hiện đúng lúc app chưa
      // mở. Nhánh app đang mở không cần hướng dẫn mở app.
      setPathMsg("Path set.");
    } catch (e) {
      // Lỗi "đã lưu mà chưa thấy file" đi qua `pathErr` (Banner đỏ), KHÔNG
      // phải `pathMsg` (Banner xanh): băng xanh đọc như thành công có ngoặt.
      setPathErr(e.saved ? OPENWORK_SAVED_BUT_NOT_FOUND : errorSentence(e));
      throw e; // contract <OpenWorkFix>: rejection giữ nguyên ô gõ
    } finally {
      tapGuard.end("choosePath");
      setSavingPath(false);
    }
  }

  /** Chép đường dẫn để dán chỗ khác. Clipboard API cần ngữ cảnh an toàn (https);
   * nếu trình duyệt chặn thì bôi đen giúp người dùng tự copy. */
  async function copyExePath(path) {
    // `tryCopyText` trả false cho CẢ "không có clipboard" và "writeText ném".
    // Bản cũ dùng `await navigator?.clipboard?.writeText(path)`: khi clipboard
    // undefined (http, quyền chưa cấp) `await undefined` vẫn resolve nên app báo
    // "Đã chép" dù chưa chép gì — người dùng sang chỗ khác dán ra chuỗi rỗng.
    if (await tryCopyText(navigator?.clipboard, path)) {
      setPathErr("");
      setPathMsg(`Copied: ${path}`);
    } else {
      setPathMsg("");
      setPathErr("Browser blocked automatic copy — select the path and copy it manually.");
    }
  }

  // Tên máy hiện tại từ /api/state (bridge cũ không có edge.machineName → "—").
  // Khác "máy đang kết nối" phía trên: đó là tên PHÒNG (tenant), đây là tên
  // bridge tự mô tả — thiết bị ghép SAU sẽ thấy ở màn đăng nhập.
  const currentMachineName = state?.edge?.machineName ?? "";

  function startEditMachine() {
    setMachineName(currentMachineName);
    setMachineErr("");
    setMachineEditing(true);
  }

  async function saveMachineName() {
    if (!machineName.trim()) {
      setMachineErr("Machine name is empty.");
      return;
    }
    if (!tapGuard.begin("machineName")) return;
    setMachineBusy(true);
    setMachineErr("");
    try {
      await apiSetMachineName(machineName);
      setMachineEditing(false);
      // /api/state về là dòng tên máy tự đổi — không cần banner xác nhận thêm.
      onRecheck();
    } catch (e) {
      setMachineErr(errorSentence(e));
    } finally {
      tapGuard.end("machineName");
      setMachineBusy(false);
    }
  }

  async function restartTunnel() {
    if (!tapGuard.begin("restartTunnel")) return;
    setTunnelBusy(true);
    setTunnelMsg("");
    try {
      await apiRestartTunnel();
      setTunnelMsg("New tunnel requested — wait ~30 seconds then tap Recheck to see the new URL.");
    } catch (e) {
      setTunnelMsg(errorSentence(e));
    } finally {
      tapGuard.end("restartTunnel");
      setTunnelBusy(false);
    }
  }

  async function loadPairingCode() {
    if (!tapGuard.begin("pairingCode")) return;
    setPairingBusy(true);
    setPairingErr("");
    try {
      const p = await apiPairingCode();
      setPairing({
        codeFormatted: p.codeFormatted || `${String(p.code ?? "").slice(0, 4)}-${String(p.code ?? "").slice(4)}`,
        pairUrl: p.pairUrl ?? "",
        // ASCII QR of the invite link (bridge renders it with qrcode-terminal).
        // Stored so the section can draw a scannable QR — the default way to add
        // another device. Single-use + 30-min expiry, so safe to show on screen.
        qr: p.qr ?? "",
        deadline: pairingDeadline(p.secondsLeft, Date.now()),
      });
      setPairingLeft(p.secondsLeft ?? 0);
    } catch (e) {
      setPairingErr(errorSentence(e));
    } finally {
      tapGuard.end("pairingCode");
      setPairingBusy(false);
    }
  }

  async function copyPairUrl() {
    // Cùng lý do copyExePath: chỉ xoá lỗi khi chép THẬT, không phải khi
    // `await undefined` resolve.
    if (await tryCopyText(navigator?.clipboard, pairing?.pairUrl)) {
      setPairingErr("");
    } else {
      // Trình duyệt chặn clipboard (không https/chưa cấp quyền): lộ link ra
      // banner để bôi đen tự chép — vẫn hơn chết im.
      setPairingErr(`Browser blocked automatic copy — copy manually: ${pairing?.pairUrl ?? ""}`);
    }
  }

  /** Nạp lại engine mọi workspace (POST /workspace/:id/engine/reload). Desktop
   * có action tương đương trong Settings với fallback restart app — web không
   * tự restart app được, lỗi thì người dùng dùng nút "Mở OpenWork" phía trên. */
  async function reloadEngine() {
    if (!tapGuard.begin("reloadEngine")) return;
    setReloading(true);
    setReloadMsg("");
    try {
      const payload = await ow("/workspaces");
      const wss = unwrap(payload)?.workspaces ?? payload?.workspaces ?? [];
      if (!wss.length) {
        setReloadMsg("No workspaces to reload.");
        return;
      }
      const results = await owEngineReloadAll(wss.map((w) => w?.id));
      const okCount = results.filter((r) => r.ok).length;
      const failed = results.filter((r) => !r.ok);
      setReloadMsg(
        failed.length
          ? `Reloaded ${okCount}/${results.length} workspaces — errors: ${failed.map((f) => `${f.wsId}: ${f.error}`).join("; ")}.`
          : `Reloaded the engine of ${okCount} workspaces.`
      );
    } catch (e) {
      setReloadMsg(errorSentence(e));
    } finally {
      tapGuard.end("reloadEngine");
      setReloading(false);
    }
  }

  // "Gỡ pairing" = quên máy đang kết nối trên điện thoại này (khóa vẫn nằm
  // trên máy; vào lại = quét/lấy mã ghép mới trong OpenPocket).
  function unpair() {
    const tenant = getTenant();
    askConfirm({
      title: "Unpair?",
      body: "This phone will forget the connected computer. To connect again, get a new pairing code in OpenPocket on your computer.",
      confirmLabel: "Unpair",
      onConfirm: () => {
        removeKey(tenant); // dọn khóa khỏi chùm (và blob của máy ấy), hết chùm thì dọn luôn token
        notifyKeysChanged();
        if (getToken()) {
          onRecheck();
          navigate("#/");
        } else {
          onUnpaired();
        }
      },
    });
  }

  // Đổi máy đang kết nối: switchKey đổi token/phòng và bắn "owm:keys" — App
  // (đã có listener) vẽ lại và poll máy mới, thẻ này tự vẽ lại badge "active"
  // vì listKeys() được gọi ngay lúc render. KHÔNG xóa chìa nào: máy cũ vẫn
  // nằm trong chùm, bấm vào hàng của nó là quay lại. Chìa khoá theo tenant
  // (tapGuard keyed) để hai hàng khác nhau không chặn lẫn nhau.
  function switchMachine(tenant) {
    const guardKey = `switch:${normalizeTenant(tenant) || "main"}`;
    if (!tapGuard.begin(guardKey)) return;
    try {
      switchKey(tenant);
    } finally {
      tapGuard.end(guardKey);
    }
  }

  // Trạng thái tunnel lấy từ `state.tunnel` (bridge/src/index.js gửi kèm mọi
  // lần /api/state) — bản cũ không hiển thị, nên khi cloudflared backoff
  // người dùng chỉ thấy "URL từ xa: —" và không hiểu vì sao không kết nối
  // được, dù nút "Khởi động lại tunnel" nằm ngay phía trên.
  const tunnel = tunnelStatusLabel(state?.tunnel);
  const rows = [
    ["Connected machine", getTenantName() || "main machine (no room)"],
    ["openwork-server", state?.server ? `${state.server.baseUrl} (v${state.server.version})` : "not found"],
    ["opencode", state?.server?.opencodeVersion ?? "—"],
    ["Token", state?.tokenActive ? "active" : state?.restartRequired ? "waiting for OpenWork restart" : "checking…"],
    ["Engine", state?.engine ? `pid ${state.engine.pid} (port ${state.engine.enginePort})` : "—"],
    ["Tunnel", `${tunnel.label}${state?.tunnel?.url ? ` · ${state.tunnel.url}` : ""}`],
    ["Public URL", state?.publicUrl ?? "—"],
    ["Auto-launch OpenWork", state?.autoLaunchOpenWork ? "on (bridge start launches it)" : "off"],
    ["Bridge", `v${state?.bridgeVersion ?? "?"} · ${state?.dataDir ?? ""}`],
  ];

// `openwork` mới hơn boolean cũ `openworkExeFound`; thiếu object (bridge cũ) thì
  // lùi về boolean để không mất thông tin cũ. Cả hai cờ dùng helper của lib —
  // quy tắc "chỉ tin boolean thật, còn lại lùi về tín hiệu cũ" nằm ở MỘT chỗ
  // (`openworkFoundOf` / `openworkRunningOf`), trước đây viết tay ở bốn nơi.
  const openworkInfo = openworkOverride ?? state?.openwork ?? null;
  const openworkFound = openworkFoundOf(openworkInfo, state?.openworkExeFound);
  // Bridge cũ không gửi `running`; lúc đó đoán qua openwork-server — server sống
  // nghĩa là app đang mở, thay vì báo chết oan.
  const openworkRunning = openworkRunningOf(openworkInfo, state?.server);
  // Gộp HAI nguồn candidates (bridge đoán sẵn lúc /api/state + `wakeCandidates`
  // tích luỹ từ lỗi khi bấm "Bật OpenWork") rồi làm sạch bằng mergeCandidates.
  // Bản cũ ở đây là `new Set(...).filter(Boolean)` — chỉ lọc falsy, nên chuỗi
  // toàn khoảng trắng hay object truthy lọt vào và vẽ thành hàng CÓ NÚT "Dùng".
  const candidates = mergeCandidates(openworkInfo?.candidates, wakeCandidates);
  // Khối chọn đường dẫn: luôn mở khi chưa tìm thấy (đó là lúc cần nó), ngược lại
  // chỉ mở khi người dùng bấm "Đổi đường dẫn".
  const showChooser = !openworkFound || editing;
  // Nhãn trạng thái lấy từ lib/openwork-fix.js (một chỗ duy nhất) thay vì rải
  // điều kiện trong JSX. Hàm trả CHUỖI RỖNG khi chưa chắc đã cài — vậy hiện
  // nhãn "chưa thấy exe" của riêng chỗ này.
  const statusText =
    openworkStatusLabel(openworkInfo, {
      foundFallback: openworkFound,
      runningFallback: openworkRunning,
    }) || "exe not found";

  return (
    <>
      {confirmDialog}
      <div class="card">
        <h3>My machine</h3>

        <div class="row-between" style="margin-bottom:var(--sp-3)">
          <b style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            {getTenantName() || "main machine"}
          </b>
          {/* Trạng thái là câu, không phải bảng: đây là thứ người dùng thật sự
              cần biết. Bảng kỹ thuật nằm gập trong <details> bên dưới. */}
          <span class={`badge ${openworkRunning ? "ok" : "busy"}`}>{statusText}</span>
        </div>

        {/* Tên máy (config bridge) khác tên phòng phía trên: thiết bị ghép SAU
            sẽ thấy tên này ở màn đăng nhập. Sửa inline — 1 giá trị, không đáng
            cả một sheet. */}
        <div class="row-between" style="margin-bottom:var(--sp-2)">
          {machineEditing ? (
            <>
              <input
                type="text"
                style="flex:1;min-width:0;margin-right:8px"
                value={machineName}
                maxLength={60}
                autocomplete="off"
                spellcheck={false}
                aria-label="Machine name"
                onInput={(e) => setMachineName(e.currentTarget.value)}
              />
              <span class="page-actions" style="margin:0;flex-shrink:0">
                <button type="button" class="btn small" disabled={machineBusy || !machineName.trim()} onClick={saveMachineName}>
                  {machineBusy ? "Saving…" : "Save"}
                </button>
                <button type="button" class="btn small ghost" onClick={() => setMachineEditing(false)}>
                  Close
                </button>
              </span>
            </>
          ) : (
            <>
              <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                Machine name: <b>{currentMachineName || "—"}</b>
              </span>
              <button type="button" class="btn small ghost" style="flex-shrink:0" onClick={startEditMachine}>
                Edit
              </button>
            </>
          )}
        </div>
        {machineErr && <p class="field-error" style="margin-top:6px" role="alert">{machineErr}</p>}

        {/* Một hàng nút, một nút chính. "Kiểm tra lại" và "Quét lại máy tính"
            trước đây là HAI tên cho cùng một lệnh apiRecheck — gộp lại một. */}
        <div class="page-actions">
          <button type="button" class="btn small" disabled={busy} onClick={recheck}>
            {busy ? "Checking…" : "Recheck"}
          </button>
          {!openworkRunning && (
            <button type="button" class="btn small" disabled={waking} onClick={wake}>
              {waking ? "Launching…" : "Launch OpenWork"}
            </button>
          )}
          {/* Restart tunnel = thay cloudflared, GIỮ bridge — khác restart bridge
              (không đụng bộ đếm 429). Tunnel chết HẲN thì lệnh này không tới được
              máy: điện thoại phải bấm nút ↻ trên GUI máy tính, ghi rõ ở title. */}
          <button
            type="button"
            class="btn small ghost"
            disabled={tunnelBusy}
            onClick={restartTunnel}
            title="Request a new tunnel when the route back to your computer is stuck. If the tunnel is completely dead (computer fully offline) this command cannot reach it — tap the ↻ button in the desktop GUI instead."
          >
            {tunnelBusy ? "Restarting…" : "Restart tunnel"}
          </button>
        </div>
        {checkMsg && <p class="field-error" style="margin-top:10px" role="alert">{checkMsg}</p>}
        {wakeMsg && <p class="sheet-body" style="margin:10px 0 0">{wakeMsg}</p>}
        {tunnelMsg && <p class="sheet-body" style="margin:10px 0 0">{tunnelMsg}</p>}
        {pathErr && <Banner kind="err">{pathErr}</Banner>}
        {pathMsg && <Banner kind="ok">{pathMsg}</Banner>}

        {/* Phần cần thiết để sửa khi bridge không thấy exe. Chỉ mở lúc đó —
            không mở sẵn vì người dùng bình thường không cần gõ đường dẫn. */}
        {showChooser && (
          <div style="margin-top:var(--sp-4)">
            <OpenWorkFix candidates={candidates} onChoose={choosePath} saving={savingPath} />
          </div>
        )}

        {openworkFound && (
          <div class="page-actions" style="margin-top:12px">
            <button type="button" class="btn small" onClick={() => setEditing(!editing)}>
              {editing ? "Close" : "Change path"}
            </button>
            {openworkInfo?.exe && (
              <button type="button" class="btn small ghost" onClick={() => copyExePath(openworkInfo.exe)}>
                Copy path
              </button>
            )}
          </div>
        )}

        {/* Bảng kỹ thuật gập mặc định. 8 dòng này (pid, port, dataDir, URL từ xa)
            không phải thứ người dùng cần hằng ngày — mở sẵn nó chỉ làm màn
            Settings nặng nề và khiến những dòng quan trọng bị chôn. */}
        <details class="tech-details">
          <summary>Technical details</summary>
          <table class="kv-table">
            <tbody>
              {rows.map(([k, v]) => (
                <tr key={k}>
                  <th scope="row">{k}</th>
                  <td class="mono">{v}</td>
                </tr>
              ))}
              {/* Phiên bản + đường dẫn OpenWork đứng riêng mỗi dòng: ghép
                  chung với đường dẫn dài sẽ vỡ xuống dòng khoảng 4 dòng, đọc
                  rối hơn là tách ra.
                  Nhãn KHÁC NHAU ("Phiên bản" / "Đường dẫn") — bản cũ ghi cả hai
                  là "OpenWork", giống hệt nhau trong một bảng, đọc như cột bị
                  lặp. */}
              {openworkFound && (
                <tr>
                  <th scope="row">Version</th>
                  <td class="mono">
                    {openworkInfo?.version ? `v${openworkInfo.version}` : "version unavailable"}
                  </td>
                </tr>
              )}
              {openworkInfo?.exe && (
                <tr>
                  <th scope="row">Path</th>
                  <td class="mono">{openworkInfo.exe}</td>
                </tr>
              )}
            </tbody>
          </table>

          {/* Bảo trì hiếm khi cần, nên chôn trong details: nạp lại engine sau
              khi đổi MCP/plugin trên máy hoặc engine dựng dở (desktop có action
              tương đương trong Settings, kèm fallback restart app). */}
          <div class="page-actions" style="margin-top:var(--sp-3)">
            <button
              type="button"
              class="btn small ghost"
              disabled={reloading}
              onClick={reloadEngine}
              title="Reload the engine of each workspace — use after changing MCP/plugins on the computer, or when the engine fails to start"
            >
              {reloading ? "Reloading…" : "Reload engine"}
            </button>
          </div>
          {reloadMsg && <p class="sheet-body" style="margin:8px 0 0">{reloadMsg}</p>}
        </details>

        {/* Nút phá hủy tách riêng khỏi cụm nút thường, không đứng cạnh nút chính
            (skill ux-layout-rules: nút phá hủy phải ra khỏi cụm). */}
        <div class="page-actions" style="margin-top:var(--sp-4);padding-top:var(--sp-3);border-top:1px solid var(--border)">
          <button type="button" class="btn small danger" onClick={unpair}>
            Unpair
          </button>
        </div>
      </div>

      {/* Chùm chìa nhiều máy: mỗi máy đã ghép với điện thoại này một hàng, bấm
          là đổi máy đang kết nối (switchKey), chìa máy cũ vẫn giữ nguyên —
          khác nút Unpair ở thẻ trên (removeKey PHÁ chìa). Danh sách đọc ngay
          lúc render qua listKeys(), nên cờ active tự cập nhật khi App vẽ lại
          sau sự kiện "owm:keys" mà không cần state riêng ở đây. */}
      <div class="card">
        <h3>Machines</h3>
        <p class="sheet-body">Computers this phone keeps a key for. Tap one to switch — the others stay paired.</p>

        <div style="margin-top:var(--sp-2);padding-top:var(--sp-3);border-top:1px solid var(--border)">
          {listKeys().map((m) => {
            // Tên do máy đặt lúc ghép; thiếu thì dùng phòng, máy chính (không
            // phòng) hiển thị "main machine".
            const label = m.name || m.tenant || "main machine";
            return (
              <div
                class="file-row"
                key={m.tenant || "__main__"}
                role="button"
                tabIndex={0}
                aria-label={m.active ? `Connected to ${label}` : `Switch to ${label}`}
                style={m.active ? "cursor:default" : undefined}
                onClick={() => switchMachine(m.tenant)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    switchMachine(m.tenant);
                  }
                }}
              >
                <span class="icon"><PcsIcon size={20} /></span>
                <span class="name">
                  {label}
                  <span class="pair-hint" style="display:block">
                    added {formatDeviceTime(m.addedAt)}
                  </span>
                </span>
                {m.active && <span class="badge ok">active</span>}
              </div>
            );
          })}

          {/* Thêm máy khác mà không mất máy đang dùng: mở màn pairing (App.jsx),
              ghép xong tự về lại trang này với máy mới đã active. */}
          <div class="page-actions" style="margin-top:var(--sp-3)">
            <button type="button" class="btn small" onClick={onAddMachine}>
              Add machine
            </button>
          </div>
        </div>
      </div>

      <div class="card">
        <h3>Paired devices</h3>
        <p class="sheet-body">This device: <b>{thisDeviceLabel || "—"}</b></p>

        {/* Ghép thiết bị KHÁC ngay từ điện thoại: hiện mã one-time đang sống
            trên bridge cho máy mới nhập ở màn Đăng nhập (hoặc mở link mời).
            Điện thoại này chỉ "đứng cạnh" hiển thị mã — mã thật nằm trên bridge,
            dùng đúng 1 lần, 30 phút tự hết hạn, sai giới hạn 10 lần/phút/IP.
            Cố ý KHÔNG vẽ masterUrl/masterQr: token vĩnh viễn chỉ nên nằm trong
            terminal/GUI trên máy tính, không vẽ lên màn hình điện thoại. */}
        <div style="margin-top:var(--sp-2);padding-top:var(--sp-3);border-top:1px solid var(--border)">
          {!pairing ? (
            <button type="button" class="btn small" disabled={pairingBusy} onClick={loadPairingCode}>
              {pairingBusy ? "Getting code…" : "Pair another device"}
            </button>
          ) : (
            <div>
              {pairing.qr ? (
                <div
                  class="pair-qr"
                  dangerouslySetInnerHTML={{ __html: qrSvg(pairing.qr, { cell: 6 }) }}
                />
              ) : null}
              <p class="sheet-body" style="text-align:center;margin:8px 0 6px">
                {pairing.qr
                  ? "Scan with the new device — on the phone: Settings → Add machine → Scan QR. Or use the code / invite link below."
                  : "On the new device: open the app → Login screen → enter the code below, or open the invite link."}
              </p>
              <div class="row-between" style="margin-bottom:4px">
                <span class="mono pair-code">{pairing.codeFormatted}</span>
                <span class={`badge ${pairingLeft > 0 ? "busy" : "err"}`}>
                  {pairingLeft > 0 ? `${formatPairingCountdown(pairingLeft)} left` : "expired"}
                </span>
              </div>
              <div class="page-actions">
                <button type="button" class="btn small ghost" onClick={copyPairUrl}>
                  Copy invite link
                </button>
                {/* Khi mã còn sống bridge trả đúng mã cũ (ensureCode) — nút
                    "lấy mã khác" lúc này là nút vô nghĩa, chỉ hiện khi hết hạn. */}
                {pairingLeft <= 0 && (
                  <button type="button" class="btn small" disabled={pairingBusy} onClick={loadPairingCode}>
                    Get new code
                  </button>
                )}
                <button type="button" class="btn small ghost" onClick={() => setPairing(null)}>
                  Close
                </button>
              </div>
            </div>
          )}
          {pairingErr && <Banner kind="err">{pairingErr}</Banner>}
        </div>

        {/* `devicesErr` tách khỏi `devices.length === 0`: lỗi mạng / 401 và
            "chưa có thiết bị nào" là hai câu khác nhau, gộp làm một thì
            người dùng tưởng máy không có thiết bị nào trong khi thực ra ta
            chưa đọc được danh sách. */}
        {devices === null ? (
          <p class="sheet-body">Loading…</p>
        ) : devicesErr && devices.length === 0 ? (
          <p class="sheet-body">Could not read the device list (network error or expired key). Tap Recheck above.</p>
        ) : devices.length === 0 ? (
          <p class="sheet-body">No devices have used a pairing code yet.</p>
        ) : (
          <div>
            {devicesErr && (
              <p class="field-error" style="margin:0 0 8px" role="alert">
                The list below may be out of date — an error just occurred while loading or revoking.
              </p>
            )}
            {devices.map((d) => (
              <div class="file-row" key={d.id} style="cursor:default">
                <span class="icon"><PcsIcon size={20} /></span>
                <span class="name">
                  {d.label}
                  <span class="pair-hint" style="display:block">
                    paired {formatDeviceTime(d.createdAt)} · active {d.lastSeenAt ? formatDeviceTime(d.lastSeenAt) : "—"}
                  </span>
                </span>
                <button type="button" class="btn small danger" aria-label={`Revoke device ${d.label}`} onClick={() => revoke(d)}>
                  Revoke
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      <p class="hint" style="margin-top:12px">
        Phone app build {webBuildId(import.meta.url) || "dev"}
      </p>
    </>
  );
}
