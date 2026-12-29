import { useEffect, useState, useCallback, useMemo } from "preact/hooks";
import { apiState, apiWakeOpenWork, apiRecheck, apiOpenWorkPath } from "./api.js";
import { getToken, parsePairingLink } from "./lib/identity-store.js";
import { parseHashRoute } from "./lib/route.js";
import { errorSentence, isUnpaired, networkErrorMessage } from "./lib/net.js";
import { BackIcon, WsIcon, GearIcon, MessageIcon } from "./components/icons.jsx";
import { Banner } from "./components/ui.jsx";
import { OpenWorkFix } from "./components/openwork-fix.jsx";
import {
  createOpenWorkFixFlow,
  mergeCandidates,
  openworkFoundOf,
  OPENWORK_SAVED_BUT_NOT_FOUND,
} from "./lib/openwork-fix.js";
import { PairingScreen } from "./pages/pairing.jsx";
import { HomePage } from "./pages/home.jsx";
import { OpenWorkMark } from "./components/logo.jsx";
import { WorkspacesPage } from "./pages/workspaces.jsx";
import { SessionsPage } from "./pages/sessions.jsx";
import { ChatPage } from "./pages/chat.jsx";
import { FilesPage } from "./pages/files.jsx";
import { SearchPage } from "./pages/search.jsx";
import { SettingsPage } from "./pages/settings.jsx";

// Hash router (đọc/ghi ở lib/route.js — thuần, test được bằng node --test;
// app.jsx là JSX nên không import trực tiếp test được):
//   #/                     -> home (session gần đây gộp mọi workspace)
//   #/workspaces           -> danh sách workspace
//   #/search               -> tìm phiên trên MỌI workspace
//   #/ws/:id               -> sessions (workspace)
//   #/ws/:id/search        -> tìm phiên trong workspace này
//   #/ws/:id/chat/:sid     -> chat
//   #/ws/:id/files         -> files
//   #/settings             -> settings (gồm mục "Máy của tôi" — chùm chìa nhiều máy)
function parseHash() {
  return parseHashRoute(location.hash);
}

export function navigate(hash) {
  location.hash = hash;
}

export function App() {
  const [paired, setPaired] = useState(Boolean(getToken()));
  // Luồng "thêm máy": vẽ màn pairing KHI ĐÃ paired mà KHÔNG đụng tới chùm chìa
  // (apiPair tự addKey chìa mới, giữ nguyên chìa máy cũ — khác luồng đăng nhập
  // lúc chưa paired). Tắt cờ khi ghép xong; tải lại trang cũng tắt (state không
  // bền), nên không có đường nào kẹt người dùng ở màn pairing vĩnh viễn.
  // Link ghép trong URL (#p=...&m=...) phải mở màn "thêm máy" KỂ CẢ khi máy đã
  // paired — nếu không, quét QR máy thứ hai trên điện thoại đã có chìa sẽ rơi
  // thẳng vào màn chính và mã trong link bị bỏ qua. Dùng parsePairingLink (thuần,
  // KHÔNG xoá hash) chứ không phải pairingCodeFromHash: cái sau tiêu thụ hash
  // bằng replaceState, PairingScreen sẽ không còn gì để ghép.
  const [addMachine, setAddMachine] = useState(
    () => Boolean(getToken()) && Boolean(parsePairingLink(location.hash))
  );
  const [route, setRoute] = useState(parseHash());
  const [state, setState] = useState(null); // bridge state (poll nhẹ)
  // Trang con mượn topbar cho nút Trở lại/Đóng của nó (vd FileViewer).
  const [topBackOverride, setTopBackOverride] = useState(null);

  useEffect(() => {
    const onHash = () => {
      // Điều hướng cùng-trang tới link ghép (PWA đang mở): mở màn thêm máy luôn.
      if (getToken() && parsePairingLink(location.hash)) setAddMachine(true);
      setRoute(parseHash());
      setTopBackOverride(null);
    };
    const onTopBack = (e) => setTopBackOverride(e.detail);
    window.addEventListener("hashchange", onHash);
    window.addEventListener("owm:topback", onTopBack);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("owm:topback", onTopBack);
    };
  }, []);

  // Poll bridge state mỗi 15s: phát hiện OpenWork restart / mất server.
  const refreshState = useCallback(async () => {
    if (!getToken()) return;
    try {
      setState(await apiState());
    } catch (error) {
      if (isUnpaired(error)) setPaired(false);
      // Mạng chết / tunnel treo: `fetch` ném TypeError "Failed to fetch" (tiếng
      // Anh, không nói nguyên nhân). `networkErrorMessage` dịch sang tiếng Việt
      // và tách hẳn "hết thời gian chờ" khỏi "mất mạng" — hai chuyện khác nhau,
      // người dùng xử lý cũng khác nhau.
      else setState({ ok: false, error: networkErrorMessage(error) });
    }
  }, []);

  // KHÔNG để `route.view` trong deps: mỗi lần đổi trang là reset timer và bắn
  // thêm một vòng poll ngay — lướt nhanh qua vài trang là dồn request /api/state
  // vô ích. Vòng 15s là đủ; điều kiện duy nhất cần là callback ổn định.
  useEffect(() => {
    refreshState();
    const timer = setInterval(refreshState, 15_000);
    return () => clearInterval(timer);
  }, [refreshState]);

  // Chùm chìa đổi (rời máy / ngắt hẳn máy active) — App tự cập nhật paired
  // (xóa sạch chìa thì về màn đăng nhập) và poll lại máy mới.
  useEffect(() => {
    const onKeys = () => {
      setPaired(Boolean(getToken()));
      refreshState();
    };
    window.addEventListener("owm:keys", onKeys);
    return () => window.removeEventListener("owm:keys", onKeys);
  }, [refreshState]);

  // Đăng nhập lần đầu (chưa paired): giữ nguyên hành vi cũ — onPaired chỉ bật
  // cờ paired, App vẽ lại và poll state mới.
  if (!paired) return <PairingScreen onPaired={() => setPaired(true)} />;

  // Thêm máy (từ Cài đặt): cùng màn pairing, nhưng khi ghép xong phải TẮT cờ
  // (về lại Cài đặt) và poll ngay máy vừa ghép — chìa máy cũ vẫn nằm trong
  // chùm, người dùng đổi qua lại ở thẻ "Máy".
  if (addMachine) {
    return (
      <PairingScreen
        onPaired={() => {
          setAddMachine(false);
          setPaired(true);
          refreshState();
        }}
        onCancel={() => setAddMachine(false)}
      />
    );
  }

  // `view` đưa xuống để banner biết mình đang vẽ ở route nào: bản sửa đường
  // dẫn trong banner phải IM LẶNG ở #/settings vì trang đó đã có bản riêng
  // (xem `showFix` trong StatusBanners).
  const banners = <StatusBanners state={state} onRecheck={refreshState} view={route.view} />;

  let view;
  let showNav = true;
  let title = "Sessions";
  // Nút Trở lại ghim trên topbar (vốn đã sticky) để cuộn đâu vẫn bấm được.
  let back = null;
  switch (route.view) {
    case "sessions":
      view = <SessionsPage route={route} />;
      title = "Sessions";
      showNav = false;
      back = { label: "Workspace", href: "#/workspaces" };
      break;
    case "chat":
      view = <ChatPage route={route} />;
      title = "Chat";
      showNav = false;
      back = { label: "Sessions", href: `#/ws/${encodeURIComponent(route.wsId)}` };
      break;
    case "files":
      view = <FilesPage route={route} />;
      title = "Files";
      showNav = false;
      back = { label: "Sessions", href: `#/ws/${encodeURIComponent(route.wsId)}` };
      break;
    case "search":
      // wsId rỗng = tìm trên mọi workspace -> quay lại Home; có wsId = tìm
      // trong workspace đó -> quay lại danh sách phiên của workspace.
      view = <SearchPage route={route} />;
      title = "Search sessions";
      showNav = false;
      back = route.wsId
        ? { label: "Sessions", href: `#/ws/${encodeURIComponent(route.wsId)}` }
        : { label: "Sessions", href: "#/" };
      break;
    case "workspaces":
      view = <WorkspacesPage />;
      title = "Workspace";
      break;
    case "settings":
      view = <SettingsPage state={state} onRecheck={refreshState} onUnpaired={() => setPaired(false)} onAddMachine={() => setAddMachine(true)} />;
      title = "Settings";
      break;
    default:
      view = <HomePage />;
      title = "Sessions";
  }

  return (
    <>
      <div class="topbar">
        {(topBackOverride ?? back) && (
          <button
            class="topbar-back"
            onClick={() => {
              const target = topBackOverride ?? back;
              if (target.onBack) target.onBack();
              else navigate(target.href);
            }}
            aria-label={`Back to ${(topBackOverride ?? back).label}`}
          >
            <BackIcon size={18} />
            <span>{(topBackOverride ?? back).label}</span>
          </button>
        )}
        <OpenWorkMark className="logo-mark" />
        <span class="title">{title}</span>
        {state?.server ? <span class="sub">v{state.server.version}</span> : null}
      </div>
      <div class={`view ${showNav ? "" : "no-nav"}${route.view === "search" ? " search-view" : ""}${route.view === "chat" ? " chat-view" : ""}`}>
        {banners}
        {view}
      </div>
      {showNav && <BottomNav current={route.view} />}
    </>
  );
}

/** `view` = route.view của hash router, dùng để tắt bản sửa trùng ở #/settings. */
function StatusBanners({ state, onRecheck, view }) {
  // Máy trạng thái sửa-OpenWork dùng chung với settings.jsx nằm ở
  // lib/openwork-fix.js — trước đây hai màn giữ tay hai bản chép và đã lệch.
  const flow = useMemo(
    () => createOpenWorkFixFlow({ apiOpenWorkPath, apiWakeOpenWork, apiRecheck, onRecheck }),
    [onRecheck]
  );
  const [waking, setWaking] = useState(false);
  const [wakeMsg, setWakeMsg] = useState("");
  // Đường dẫn .exe do bridge GỢI Ý, tích luỹ suốt phiên:
  //   - `wakeCandidates` — bridge gửi kèm trong lỗi /api/openwork/wake
  //     (api.js đã gắn vào `error.candidates`), tức đúng lúc người dùng bấm
  //     "Bật OpenWork" và bị đẩy vào ngõ cụt;
  //   - `state.openwork.candidates` — bridge đoán sẵn lúc /api/state.
  // Trước đây mảng thứ hai bị VỨT: bấm nút lỗi chỉ còn một dòng text, người
  // dùng phải tự đoán rồi đi tìm trang Cài đặt. Giữ vào state để vẽ ngay tại
  // chỗ — đây là màn mọi người thấy đầu tiên.
  const [wakeCandidates, setWakeCandidates] = useState([]);
  // Trạng thái khối sửa nhanh (gửi đường dẫn lên bridge). Tách khỏi `waking`:
  // đang gửi path thì nút "Bật OpenWork" vẫn phải bấm được để không kẹt người
  // dùng ở một nút chết.
  const [fixing, setFixing] = useState(false);
  const [fixErr, setFixErr] = useState("");
  const [fixMsg, setFixMsg] = useState("");

  /**
   * Gửi một đường dẫn .exe lên bridge (POST /api/openwork/path). Máy trạng
   * thái (contract reject + nhánh "đã lưu mà chưa thấy file") nằm ở
   * lib/openwork-fix.js — bản trước đây chép tay y hệt settings.jsx. Chỉ còn
   * policy của banner: lỗi hiện `fixErr`, thành công thì nhắc bấm nút Launch
   * phía trên.
   */
  async function chooseExePath(path) {
    setFixing(true);
    setFixErr("");
    setFixMsg("");
    try {
      const payload = await flow.submitPath(path);
      if (!payload) return; // path rỗng — component đã chặn, phòng thủ thêm
      // KHÔNG xoá `wakeCandidates` ở đây: `openworkStateInfo` gửi kèm
      // `candidates` ở MỌI lần gọi (bridge/src/index.js:231-233 — "Luôn kèm,
      // kể cả khi đã tìm thấy"), nên danh sách hợp nhất vẫn còn dù xoá state.
      // Việc ẩn khối sửa dựa vào cờ `openworkFound` bên dưới, không dựa vào
      // việc dọn mảng.
      setFixMsg("Path set. Tap “Launch OpenWork on computer” above to start the app.");
      onRecheck();
    } catch (e) {
      // Lỗi "đã lưu mà chưa thấy file" phải hiện nguyên văn câu của lib
      // (OPENWORK_SAVED_BUT_NOT_FOUND), không nuốt thành errorSentence lạ.
      setFixErr(e.saved ? OPENWORK_SAVED_BUT_NOT_FOUND : errorSentence(e));
      throw e; // contract <OpenWorkFix>: rejection giữ nguyên ô gõ + danh sách
    } finally {
      setFixing(false);
    }
  }

  if (!state) return null;
  if (state.restartRequired && !state.tokenActive) {
    return (
      <Banner
        kind="warn"
        actionLabel="Recheck"
        onAction={onRecheck}
      >
        Please <b>restart OpenWork once</b> to activate the token for bridge. Then tap recheck.
      </Banner>
    );
  }
  // Lỗi thật từ lần poll gần nhất (mạng hỏng, HTTP 5xx...): hiện ĐÚNG lỗi,
  // không đổi cho "không tìm thấy openwork-server" — sai sự thật đó đẩy người
  // dùng đi restart một máy đang khoẻ.
  if (state.error) {
    return (
      <Banner kind="err" actionLabel="Retry" onAction={onRecheck}>
        Lost connection to bridge: <b>{state.error}</b> — check your network/Wi-Fi and try again.
      </Banner>
    );
  }
  if (!state.server) {
    // Gộp HAI nguồn rồi lọc trùng bằng `mergeCandidates` (lib/openwork-fix.js):
    // danh sách bridge đoán sẵn và danh sách sinh ra lúc bấm nút trùng nhau là
    // chuyện thường, không dedupe thì mỗi lần bấm lại lặp đúng một dòng "Dùng".
    // `mergeCandidates` cũng bỏ rỗng/toàn khoảng trắng và loại phần tử không
    // phải chuỗi, nên payload rác từ bridge không sinh dòng "Dùng" giả.
    const candidates = mergeCandidates(state?.openwork?.candidates, wakeCandidates);
// Bridge đã tìm thấy exe thì KHÔNG còn việc gì để sửa, và tiêu đề "Chưa thấy
    // OpenWork.exe" khi đó thành nói dối. Không kiểm bằng `candidates.length`:
    // `openworkStateInfo` kèm `candidates` ở MỌI lần gọi kể cả khi đã tìm thấy
    // (bridge/src/index.js:231-233 — "Luôn kèm, kể cả khi đã tìm thấy"), nên sau
    // khi chỉ xong thẻ sửa vẫn cứng ở đó với các nút "Dùng" cho đường dẫn người
    // dùng vừa bác. Cờ này mới là điều kiện quyết định ẩn.
    // `openworkFoundOf` chỉ tin `found` khi là boolean thật, còn lại lùi về
    // `openworkExeFound` của bridge đời cũ — payload rác `found: "false"` là chuỗi
    // truthy, ép ra true sẽ GIẤU mất khối sửa đúng lúc người dùng cần. Dùng
    // helper chung thay vì viết tay để không lệch với settings.jsx.
    const openworkFound = openworkFoundOf(state?.openwork, state?.openworkExeFound);
    // Trang Cài đặt ĐÃ có sẵn bộ chọn trong thẻ "Máy của tôi" (settings.jsx
    // gọi cùng <OpenWorkFix> này). Banners render ở mọi route, nên không chặn
    // thì ở #/settings có HAI ô "Chỉ đường dẫn" trùng nhãn, HAI danh sách
    // "Dùng" trùng nội dung, và lỗi chỉ hiện ở bản banner (pathErr/pathMsg của
    // settings không liên quan gì) — dễ bấm nhầm đúng lúc người dùng đang vội.
    // Ở route đó, bản trong trang là bản duy nhất.
    const showFix = view !== "settings";
    const wake = async () => {
      setWaking(true);
      setWakeMsg("");
      // Xoá luôn hai thông báo của khối sửa: bấm lại nút này là một hành động
      // MỚI, để lại `fixErr`/`fixMsg` cũ sẽ ra hai dòng báo đồng thời (dòng
      // wake mới + dòng fix cũ không ai đánh dấu là cũ), tệ hơn là dòng xanh
      // "Đã chỉ xong" còn nằm lại bảo bấm nút vừa vừa hỏng.
      setFixErr("");
      setFixMsg("");
      try {
        // flow.wake tự recheck khi app đang chạy (phần giống nhau của hai màn).
        setWakeMsg(flow.wakeMessage(await flow.wake()));
      } catch (e) {
        setWakeMsg(errorSentence(e));
        // Bridge không tìm thấy exe nên gửi kèm `candidates`. Trước đây mảng này
        // bị vứt ở đây — chỉ còn lại dòng lỗi chết. Giữ lại để khối sửa ngay
        // dưới banner có ngay dòng để bấm, không phải đi tìm trang Cài đặt.
        const fresh = flow.candidatesFromError(e);
        if (fresh.length) setWakeCandidates((prev) => mergeCandidates(prev, fresh));
      } finally {
        setWaking(false);
      }
    };
    return (
      <div>
        <Banner kind="err" actionLabel="Retry" onAction={onRecheck}>
          openwork-server not found — is OpenWork desktop running?
        </Banner>
        <div class="page-actions" style="margin:8px 0 0">
          <button class="btn small" disabled={waking} onClick={wake}>
            {waking ? "Launching…" : "Launch OpenWork on computer"}
          </button>
        </div>
        {wakeMsg && <p class="sheet-body" style="margin:6px 0 0">{wakeMsg}</p>}
        {/* Sửa tại chỗ: chỉ hiện khi bridge thật sự gợi ý được đường dẫn VÀ chưa
            tìm thấy exe. Bấm nút mà lỗi thì `candidates` vừa được đẩy vào state,
            và danh sách này là đường ngắn duy nhất tới một cách sửa — không có
            nó thì lỗi chỉ là một dòng chữ người dùng không làm được gì. */}
        {showFix && !openworkFound && candidates.length > 0 && (
          <div class="card" style="margin-top:12px">
            <OpenWorkFix
              title="OpenWork.exe not found — specify where it is located"
              candidates={candidates}
              onChoose={chooseExePath}
              saving={fixing}
            />
          </div>
        )}
        {/* Hai dòng báo này nằm NGOÀI thẻ trên: sau khi chỉ xong, `openworkFound`
            thành true và thẻ biến mất — nếu báo cáo nằm trong thẻ thì dòng "Đã
            chỉ xong, bấm nút Bật OpenWork ở trên" cũng biến mất theo, đúng lúc
            người dùng cần biết bước tiếp theo. `wake()` ở trên đã xoá chúng khi
            bấm lại nút, nên không có chuyện dòng cũ sống dai. */}
        {showFix && fixErr && <Banner kind="err">{fixErr}</Banner>}
        {showFix && fixMsg && <Banner kind="ok">{fixMsg}</Banner>}
      </div>
    );
  }
  return null;
}

function BottomNav({ current }) {
  // Session-related views (home/sessions/chat) highlight tab Sessions; files -> Workspace.
  const activeOf = {
    home: "home",
    sessions: "home",
    chat: "home",
    search: "home",
    files: "workspaces",
    workspaces: "workspaces",
    settings: "settings",
  };
  const active = activeOf[current] ?? "home";
  const tab = (name, label, path, icon) => (
    <button class={active === name ? "active" : ""} onClick={() => navigate(path)} aria-current={active === name ? "page" : undefined}>
      <span class="nav-pill">{icon}</span>
      <span>{label}</span>
    </button>
  );
  return (
    <div class="bottomnav-wrap">
      <nav class="bottomnav">
        {tab("home", "Sessions", "#/", <MessageIcon />)}
        {tab("workspaces", "Workspace", "#/workspaces", <WsIcon />)}
        {tab("settings", "Settings", "#/settings", <GearIcon />)}
      </nav>
    </div>
  );
}
