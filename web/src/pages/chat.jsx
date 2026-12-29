import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from "preact/hooks";
import {
  owUploadFile,
  owAgents, owCommands, owQuestions, owSessionForms, owReplyQuestion, owRejectQuestion,
  owRevert, owUnrevert, owFork, owDeleteMessage, owRunCommand, owTodo,
  owRenameSession, owPrompt, owSummarize,
  owSession, owMessages, owStatus, owPermissions, owPermissionReply, owInterrupt,
  owProviders, owEventsPath,
} from "../api.js";
import { formatBytes } from "../lib/format.js";
import { errorSentence } from "../lib/net.js";
import { connectEvents } from "../lib/sse.js";
import { resetEventCache, translateV2Events } from "../lib/v2-api.js";
import { flattenProviderModels } from "../lib/chat-models.js";
import { createChatEventRouter } from "../lib/chat-event-router.js";
import { composeOutgoing, optimisticMessage } from "../lib/chat-outbox.js";
import { createChatStream, mergeRefetchKeepInflight } from "../lib/chat-stream.js";
import {
  applyRevertCursor, hiddenCountByRevert, resolveForkBoundaryId, resolveBranchBoundaryId, messageIdOf,
  messageTextOf, todoProgress, questionsForSession, matchQuestionForms,
  inlineQuestionFormIds, mergeQuestionLists,
  filterCommands, shouldClearRevertCursor,
} from "../lib/session-ops.js";
// Tiền phiên: đọc từ TỪNG tin assistant (lib/session-cost) chứ không đọc
// session.cost — ở engine v1 field đó không có, nên màn chat im lặng vĩnh viện.
import { costViewModel } from "../lib/session-cost.js";
import {
  UNTITLED_SESSION_LABEL,
  isSameSessionTitle, normalizeSessionTitle, sessionTitleOf,
} from "../lib/session-rename.js";
import {
  compactBlockReason, compactHint, shouldSuggestCompact, summaryView,
} from "../lib/session-compact.js";
// Cuộn màn chat: quyết định "cuộn không / cuộn kiểu nào" và đếm tin mới nằm ở
// lib/chat-scroll.js (thuần, có test) — chat.jsx chỉ đo vị trí và gọi.
import {
  distanceFromBottom, isAtBottom, jumpLabel,
  keepsAutoScroll, leftBottomBy, newMessagesSince, scrollPlan, shouldShowJump,
} from "../lib/chat-scroll.js";
import {
  createQueue, isRetryableSendError, pendingStatus,
  planSteerBatches, queueAdd, queueFor, queueRestore, queueSet, sendDecision,
  sessionBusyFromMap, shouldRestoreComposer, statusLineIsBusy,
} from "../lib/session-steer.js";
import { Banner, Empty, Loading } from "../components/ui.jsx";
import {
  EffortPicker, ModelPicker, loadEffort, pushRecentModel,
} from "../components/model-picker.jsx";
import { MessageBubble } from "../components/chat-message-parts.jsx";
import { Lightbox } from "../components/lightbox.jsx";
import {
  RenameSheet, MessageActionSheet, AgentPicker, QuestionCard,
} from "../components/chat-sheets.jsx";
import { isModelUsable, resolveKnownModel } from "../lib/model-behavior.js";
import { createTapGuard } from "../lib/tap-guard.js";
import { navigate } from "../app.jsx";
import { ClipIcon, StopIcon, ThoughtIcon, ChevronDownIcon } from "../components/icons.jsx";

// Protocol event học từ desktop (apps/app session-sync.ts):
//  - message.part.updated: snapshot cộng dồn của MỘT part (chìa part.id)
//  - message.part.delta:   miếng chữ tăng dần của part đó (engine v2)
//  - message.updated:      snapshot cả message (info + parts)
//  - message.removed:      message bị xoá/revert — gọt khỏi transcript
//  - session.idle/errored: chốt run status ngay, khỏi đợi poll
// Engine opencode phát event KHÔNG TÊN trên SSE — type nằm trong JSON.

/** Người dùng bảo không động đấy thì cuộn tức thì (luật skill: tôn trọng
 * prefers-reduced-motion). matchMedia có thể vắng ở môi trường test. */
function motionAllowed() {
  try {
    return typeof window?.matchMedia !== "function" || !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
}

/**
 * Cuộn tới đáy MÀN (không phải tới `<div>` neo trong transcript).
 *
 * Màn chat cuộn trên window, composer là phần tử sticky nằm CUỐI trang — nên
 * "đáy" chính là cuộn hết document. Cuộn theo neo trong transcript thì neo đó
 * nằm TRÊN composer, màn cuộn tới đó thì composer (sticky) đè lên đuôi tin.
 */
function scrollChatToBottom(plan = "smooth") {
  if (typeof window === "undefined") return;
  const behavior = plan === "instant" || !motionAllowed() ? "auto" : "smooth";
  window.scrollTo({ top: document.documentElement.scrollHeight, behavior });
}

export function ChatPage({ route }) {
  const { wsId, sessionId } = route;
  const [session, setSession] = useState(null);
  const [messages, setMessages] = useState(null);
  const [running, setRunning] = useState(false);
  const [permissions, setPermissions] = useState([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [models, setModels] = useState([]); // [{value:'provider/model', label, providerName, modelName, modelId}]
  const [modelsLoading, setModelsLoading] = useState(true);
  const [model, setModel] = useState(() => localStorage.getItem("owm_model") ?? "");
  const [effort, setEffort] = useState(loadEffort); // mức suy luận (localStorage)
  const [attached, setAttached] = useState([]); // [{file, path?, status:'ready'|'uploading'|'done'|'error', error?}]

  // ---- Những thứ engine vốn có, web trước đây bỏ qua ----
  // Con trỏ hoàn tác: session.revert.messageID (engine vẫn trả đủ transcript,
  // client tự cắt — lib/session-ops applyRevertCursor).
  const [revertId, setRevertId] = useState("");
  const [agents, setAgents] = useState([]);
  const [agent, setAgent] = useState(() => localStorage.getItem("owm_agent") ?? "");
  const [agentOpen, setAgentOpen] = useState(false);
  const [commands, setCommands] = useState([]);
  const [questions, setQuestions] = useState([]); // câu hỏi agent đang chờ (chung)
  const [todos, setTodos] = useState([]);
  const [editing, setEditing] = useState(null); // {messageId, text} — sửa tin đã gửi
  // Tap-to-zoom: {kind:"image"|"video", src, alt} of the media to blow up full
// screen, or null. Held here (not per bubble) so the viewer renders at the page
// root, above every overlay.
const [zoom, setZoom] = useState(null);
const [menu, setMenu] = useState(null); // message đang mở menu thao tác
  const [busyAction, setBusyAction] = useState(""); // nhãn hành động đang chạy
  const [notice, setNotice] = useState(""); // dòng báo xanh (đổi tên xong, đã chép link…)
  const [renaming, setRenaming] = useState(false); // mở sheet đổi tên
  const [renameDraft, setRenameDraft] = useState("");
  const [renameErr, setRenameErr] = useState("");
  const [compacting, setCompacting] = useState(false);
  const renameInputRef = useRef(null);
  // Khoá chạm kép — invariant dùng chung nằm ở lib/tap-guard.js (state chỉ đổi
  // ở render kế, guard là chốt thật). Mỗi nhóm hành động một khoá riêng để hai
  // hành động KHÁC nhóm vẫn chạy song song được như trước.
  const renameGuard = useRef(createTapGuard()).current;
  const attachRef = useRef(null);
  const queueRef = useRef(createQueue("", []));
  // Ô gõ + file đính kèm cất theo phiên, để bấm nhầm Back rồi quay lại không
  // mất chữ vừa gõ mà cũng không mang tin sang phiên khác. Xem chỗ dùng trong
  // effect vào phiên mới.
  const composerRef = useRef(new Map());
  const leftRef = useRef("");
  // Mirror của ô gõ: effect vào phiên mới đọc giá trị CŨ (của phiên đang rời)
  // mà effect đó cố tình không khai báo `draft`/`attached` trong deps — nếu có,
  // mỗi ký tự người dùng gõ sẽ chạy lại effect và dựng lại cả trang chat.
  const draftRef = useRef("");
  draftRef.current = draft;
  const attachedRef = useRef([]);
  attachedRef.current = attached;
  const [queueCount, setQueueCount] = useState(0); // chỉ báo "đang gửi lại (n)"
  // ---- Vị trí cuộn của người dùng ----
  // `atBottomRef` là vị trí THẬT, đo ở nhịp scroll — tức là TRƯỚC nhịp render kế
  // tiếp. Nhờ vậy một khối text/tool dài hơn ngưỡng cũ không làm auto-follow bỏ
  // (xem giải thích ở lib/chat-scroll.js).
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true); // để dựng/ẩn nút "về đáy"
  const unseenRef = useRef(0);
  const [unseen, setUnseen] = useState(0); // số tin mới tới khi người dùng đang đọc lịch sử
  const prevMessagesRef = useRef(null); // transcript lần render trước (đếm tin mới)
  // Đổi session = phải nhảy tới đáy phiên mới; vị trí cuộn của phiên cũ không
  // có ý nghĩa gì ở đây. Cờ này được effect [messages] tiêu thụ một lần.
  const forceBottomRef = useRef(true);
  // Transcript THẬT của phiên đã về chưa. Cờ `forced` chỉ được tiêu khi cờ này
  // bật — nếu không, một tin rác do SSE dựng sẵn (stub cho message chưa từng
  // thấy) có thể nuốt cờ, và lúc transcript thật về ta chỉ còn lệnh smooth từ
  // trên xuống: vào phiên dài lại thày một cuộn lết dài vài giây.
  const transcriptRef = useRef(false);
  // Phiên ĐANG HIỆN. Mọi loader so `sessionId` của nó với mirror này sau khi
  // await — response về trễ của phiên cũ không được ghi đè phiên mới.
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // Vòng "bám lại đáy" chạy nhiều nhịp (nội dung còn đang lớn thêm sau khi
  // transcript về). Rời trang rồi mà nó còn chạy thì SANG TRANG KHÁC cũng bị
  // cuộn — nên hỏi cờ sống này trước mỗi nhịp.
  const aliveRef = useRef(true);
  const settleTimerRef = useRef(null);
  // Đang cuộn bằng lệnh của app (mở phiên / bấm nút) — cho phép bỏ qua vị trí
  // giữa đường, xem `measure`.
  const autoScrollRef = useRef(false);
  const lastYRef = useRef(0);
  // Mirror của model: flushQueue chạy trong listener SSE/online đóng từ effect
  // cũ (deps không có model) — đọc state thì gửi tin queue đi với model CŨ.
  const modelRef = useRef(model);
  modelRef.current = model;
  // Agent cũng phải có mirror: flushQueue chạy trong listener SSE cũ, đọc state
  // sẽ gửi tin queue đi bằng agent CŨ.
  const agentRef = useRef(agent);
  agentRef.current = agent;
  // Tương tự: mức suy luận và danh sách model nạp bất đồng bộ — gửi tin phải
  // theo mức/model ĐANG CHỌN, không phải bản chụp lúc effect chạy.
  const effortRef = useRef(effort);
  effortRef.current = effort;
  const modelsRef = useRef(models);
  modelsRef.current = models;
  // Mốc event SSE cuối + trạng thái running cho watchdog/poll dự phòng.
  const lastEventAt = useRef(Date.now());
  const runningRef = useRef(false);
  runningRef.current = running;
  // Mirror của messages để patch stream đọc-ghi trực tiếp (không đợi render).
  const messagesRef = useRef(null);
  const commitMessages = useCallback((next) => {
    messagesRef.current = next;
    setMessages(next);
  }, []);
  // Reducer stream (lib/chat-stream.js — thuần, có test) + lịch flush theo
  // frame: gom delta rồi đổ một lần, không re-render từng ký tự.
  const streamRef = useRef(null);
  if (!streamRef.current) streamRef.current = createChatStream();
  const flushRef = useRef(null);
  // Đánh dấu "đang sửa tin" để con trỏ hoàn tác được nhả đúng lúc — xem chỗ
  // dùng trong send().
  const revertForNewMessageRef = useRef(false);
  // Khoá gửi / dừng / thao-tác tin — cùng invariant chạm kép ở lib/tap-guard.js
  // (hai chạm trong cùng nhịp render dùng chung handler cũ, state chưa kịp đổi).
  const sendGuard = useRef(createTapGuard()).current;
  const abortGuard = useRef(createTapGuard()).current;
  const actionGuard = useRef(createTapGuard()).current;
  // Thẻ "Agent xin phép" đang được trả lời: state để khoá nút, guard (chìa =
  // pid) để chặn chạm kép trước lúc render kế tiếp — hai thẻ KHÁC pid vẫn trả
  // lời song song được.
  const [permissionBusy, setPermissionBusy] = useState("");
  const permissionGuard = useRef(createTapGuard()).current;
  // Thẻ câu hỏi: mạng rớt một nhịp là chuyện thường qua tunnel. Ghi đè thẻ
  // đang hiện bằng rỗng (fetch lỗi HOẶC một lần poll rỗng) là đúng lỗi "hiện
  // một thoáng rồi biến mất" trong khi agent vẫn chờ. Ba lớp giữ:
  //   1. fetch lỗi -> giữ nguyên + hẹn thử lại (retry lùi dần);
  //   2. poll rỗng lần đầu sau khi đã có thẻ -> giữ, chỉ xoá khi rỗng 2 lần
  //      liên tiếp (trả lời từ desktop cũng chỉ chậm một nhịp);
  //   3. đổi phiên/unmount -> dọn timer, reset đếm.
  const questionsRef = useRef([]);
  const qEmptyStreakRef = useRef(0);
  const qFailRef = useRef(0);
  const qBusyRef = useRef(false);
  const qRetryRef = useRef(null);
  const clearQuestionRetry = () => {
    if (qRetryRef.current) clearTimeout(qRetryRef.current);
    qRetryRef.current = null;
  };

  const loadSession = useCallback(async () => {
    // Chốt phiên như loadMessages: response về trễ không được ghi đè phiên mới.
    const mine = sessionId;
    try {
      const info = await owSession(wsId, sessionId);
      if (sessionIdRef.current !== mine) return;
      setSession(info);
      // Con trỏ hoàn tác nằm trên session, không nằm ở message nào.
      setRevertId(info?.revert?.messageID ?? "");
      setError("");
    } catch (e) {
      if (sessionIdRef.current !== mine) return;
      setError(errorSentence(e));
    }
  }, [wsId, sessionId]);

  const loadMessages = useCallback(async () => {
    // Chụp lại phiên MỘT lần rồi so sau khi await: người dùng có thể đã bấm sang
    // phiên khác lúc request đang bay (fork, nút Back, bấm card khác). Không có
    // chốt này, response của phiên CŨ tới sau sẽ ghi đè transcript của phiên mới
    // — và nó còn nuốt luôn cờ "mở phiên thì phải tới đáy", khiến phiên mới mở
    // bằng một lần cuộn smooth từ trên xuống.
    const mine = sessionId;
    try {
      // owMessages đi hết các trang của engine v2 và dịch về shape v1.
      const fetched = await owMessages(wsId, sessionId);
      if (sessionIdRef.current !== mine) return;
      // Đánh dấu "đây là transcript thật của phiên" TRƯỚC khi commit — xem
      // `transcriptRef`.
      transcriptRef.current = true;
      // Transcript API chỉ flush khi run XONG — giữa chừng fetched thiếu message
      // đang stream; thay nguyên list là trang co cụm, scroll bị hất ngược lên
      // (bug "cuộn xuống tự cuộn lên"). Đang chạy thì giữ message chưa ghi xong.
      commitMessages(
        runningRef.current ? mergeRefetchKeepInflight(fetched, messagesRef.current) : fetched
      );
      setError("");
    } catch (e) {
      if (sessionIdRef.current !== mine) return;
      setError(errorSentence(e));
    }
  }, [wsId, sessionId, commitMessages]);

  const loadStatus = useCallback(async () => {
    const mine = sessionId;
    try {
      const map = await owStatus(wsId);
      if (sessionIdRef.current !== mine) return;
      // undefined = map không nói gì về phiên này → giữ trạng thái hiện tại,
      // đừng dập tắt busy một cách mù (xem sessionBusyFromMap).
      const busy = sessionBusyFromMap(map, mine);
      if (busy !== undefined) {
        const was = runningRef.current;
        setRunning(busy);
        // Run vừa XONG theo poll: nạp lại transcript ngay. Đường SSE có thể
        // không bao giờ tới nơi (cloudflared đệm cả body stream — xem
        // `lastEventAt`/watchdog bên dưới), mà engine v2 chỉ ghi message hoàn
        // chỉnh vào `/message` sau khi run kết thúc. Không có nhịp này thì câu
        // trả lời không bao giờ hiện.
        if (was && !busy) loadMessages();
      }
    } catch {
      /* bonus — không có status thì để trạng thái do SSE chốt */
    }
  }, [wsId, sessionId, loadMessages]);

  const loadPermissions = useCallback(async () => {
    // Chốt phiên như mọi loader khác: nếu không, thẻ "Agent xin phép" của phiên
    // ĐÃ RỜI có thể hiện dưới tiêu đề phiên mới, và bấm Cho phép/Từ chối lúc đó
    // là trả lời nhầm cho phiên cũ. `owPermissions` hỏi thẳng route của phiên.
    // Fetch lỗi (tunnel rớt) thì GIỮ thẻ đang hiện, không xoá.
    const mine = sessionId;
    try {
      const list = await owPermissions(wsId, sessionId);
      if (sessionIdRef.current !== mine) return;
      setPermissions(list);
    } catch {
      /* giữ nguyên để thẻ không chớp tắt */
    }
  }, [wsId, sessionId]);

  // ---- Agent hỏi câu hỏi (GET /question) ----
  // Khác permission: đây là câu hỏi NGƯỜI dùng phải trả lời bằng lời; trước đây
  // web bỏ qua nên agent treo chờ mãi ở bước này.
  const loadQuestions = useCallback(async () => {
    // Hỏi cả hai endpoint rồi gộp: /form chung có thể trả rỗng (dùng
    // location mặc định của server) trong khi form riêng của phiên vẫn
    // đang chờ. Dedupe theo id, form riêng của phiên thắng khi trùng.
    // Mạng rớt (tunnel, mobile ngủ): fetch lỗi trả null và GIỮ thẻ đang
    // hiện — ghi đè bằng rỗng là mất thẻ dù câu hỏi vẫn chờ (đúng lỗi
    // "thẻ hiện một thoáng rồi biến mất").
    if (qBusyRef.current) return; // lượt trước còn treo (trần 30s): khỏi chồng
    qBusyRef.current = true;
    try {
      const [all, mine] = await Promise.all([
        owQuestions(wsId).catch(() => null),
        owSessionForms(wsId, sessionId).catch(() => null),
      ]);
      if (sessionIdRef.current !== sessionId) return;
      if (all === null && mine === null) {
      // Cả hai rớt: giữ thẻ + thử lại sau (lùi dần 5s..30s). Không có
      // nhịp này thì agent đang chờ (không bắn event mới) là thẻ mất hẳn.
      const n = Math.min((qFailRef.current += 1), 6);
      clearQuestionRetry();
      const retryMs = Math.min(5000 * n, 30000);
      qRetryRef.current = setTimeout(() => {
        if (sessionIdRef.current === sessionId) loadQuestions();
      }, retryMs);
      return;
    }
    qFailRef.current = 0;
    const merged = mergeQuestionLists(mine, all);
    if (merged === null) return; // không xảy ra (đã chặn ở trên), giữ cho chắc
    if (merged.length === 0 && (questionsRef.current ?? []).length > 0 && qEmptyStreakRef.current < 1) {
      // Rỗng lần đầu sau khi đã có thẻ: coi như nhiễu, giữ thẻ và chờ lần
      // poll sau xác nhận (trả lời từ desktop thật thì lần sau vẫn rỗng).
      qEmptyStreakRef.current += 1;
      return;
    }
    qEmptyStreakRef.current = 0;
    questionsRef.current = merged;
    setQuestions(merged);
    } finally {
      qBusyRef.current = false;
    }
  }, [wsId, sessionId]);

  const loadTodo = useCallback(async () => {
    const mine = sessionId;
    try {
      const list = await owTodo(wsId, sessionId);
      if (sessionIdRef.current !== mine) return;
      setTodos(list);
    } catch {
      if (sessionIdRef.current !== mine) return;
      setTodos([]);
    }
  }, [wsId, sessionId]);

  // Đưa prompt khỏi hàng đợi offline (nếu có) khi có mạng lại.
  // Hàng đợi dài được gộp thành lô ≤8 tin/lượt (lib/session-steer) để đỡ tốn
  // lượt chạy; lô nào máy XÁC NHẬN rồi mới quên, lô nào hỏng giữa chừng thì
  // giữ nguyên để gửi lại — không đoán bừa tin nào đã đi.
  const flushQueue = useCallback(async () => {
    // Chỉ đẩy tin chờ CỦA PHIÊN NÀY. Trang chat sống lâu hơn một phiên, hàng
    // đợi nằm trong ref nên nếu không lọc, tin xếp lúc rò mạng ở phiên A sẽ
    // bị `flushQueue` của phiên B gửi vào hội thoại B.
    const mine = sessionId;
    const waiting = queueFor(queueRef.current, mine);
    if (!waiting.length) return;
    // Model nhớ trong localStorage có thể đã bị engine đổi tên/xoá. Gửi model
    // engine không có thì engine VẪN nhận và lưu message rồi không chạy gì —
    // người dùng thấy "đã gửi" mà không ai trả lời. Chặn ở đây và nói rõ.
    if (!isModelUsable(modelRef.current, modelsRef.current)) {
      setError("The selected model is no longer in your computer's list. Tap the model button to pick another.");
      return;
    }
    // Chốt phiên như mọi loader: người dùng bấm sang phiên khác giữa lúc đang
    // gửi thì phần chưa gửi phải về đúng hàng đợi của phiên cũ, và KHÔNG được
    // setState của màn đang hiển thị phiên mới.
    const batches = planSteerBatches(waiting);
    queueRef.current = queueSet(queueRef.current, mine, []);
    setQueueCount(0);
    for (let i = 0; i < batches.length; i++) {
      try {
        await owPrompt(wsId, mine, promptArgs(batches[i].prompt));
      } catch {
        // Lô này hỏng giữa chừng: giữ nguyên phần CHƯA gửi để thử lại sau —
        // không đoán bừa tin nào đã đi. Lô trước đã được máy xác nhận thì quên.
        const unsent = batches.slice(i).flatMap((b) => b.texts);
        queueRef.current = queueRestore(queueRef.current, mine, unsent);
        if (sessionIdRef.current === mine) {
          setQueueCount(queueFor(queueRef.current, mine).length);
        }
        return;
      }
    }
    if (sessionIdRef.current !== mine) return;
    loadMessages();
    loadStatus();
  }, [wsId, sessionId, loadMessages, loadStatus]);

  useEffect(() => {
    // Vào phiên mới (effect này chạy lại mỗi khi wsId/sessionId đổi): dựng lại
    // từ đầu — vị trí cuộn, cờ bám đáy và đếm tin mới của phiên trước không có
    // ý nghĩa ở đây. `commitMessages(null)` (chứ không setMessages) để
    // messagesRef khớp, không ló transcript phiên cũ trong lúc chờ phiên mới.
    forceBottomRef.current = true;
    transcriptRef.current = false;
    atBottomRef.current = true;
    unseenRef.current = 0;
    prevMessagesRef.current = null;
    aliveRef.current = true;
    autoScrollRef.current = false;
    lastYRef.current = typeof window === "undefined" ? 0 : window.scrollY;
    setAtBottom(true);
    setUnseen(0);
    commitMessages(null);
    // Trạng thái "đang bay" của phiên TRƯỚC không mang ý nghĩa ở phiên mới.
    // Không dọn thì bấm sang phiên đang rảnh vẫn thấy nút Dừng quay và dòng
    // "agent đang chạy…" — người dùng bấm Dừng rồi tưởng lỗi. `running` được
    // chốt lại ngay bởi `loadStatus()` ngay dưới.
    runningRef.current = false;
    setRunning(false);
    setSending(false);
    setAborting(false);
    // Ô gõ và file đính kèm thuộc về phiên đang mở: mang sang phiên khác là
    // gửi nhầm tin của A vào hội thoại B. Nhưng XOÁ thì mất chữ vừa gõ — nên
    // cất lại theo phiên và lấy lại khi quay về (bấm nhầm Back rồi quay lại
    // vẫn còn nguyên ô gõ). `leftRef` là phiên mà state đang mô tả, nên lần
    // chạy đầu tiên không lưu nhầm phiên mới vào làm "phiên đã rời".
    if (leftRef.current && leftRef.current !== sessionId) {
      composerRef.current.set(leftRef.current, { draft: draftRef.current, attached: attachedRef.current });
    }
    leftRef.current = sessionId;
    setEditing(null);
    setDraft(composerRef.current.get(sessionId)?.draft ?? "");
    setAttached(composerRef.current.get(sessionId)?.attached ?? []);
    setRevertId("");
    setMenu(null);
    setNotice("");
    setError("");
    // Đếm tin chờ tính RIÊNG cho từng phiên (lib/session-steer) — đổi phiên
    // thì phải tính lại, không phải giữ số của phiên trước.
    setQueueCount(queueFor(queueRef.current, sessionId).length);
    sendGuard.clear();
    abortGuard.clear();
    actionGuard.clear();
    permissionGuard.clear();
    setPermissionBusy("");
    setPermissions([]);
    setQuestions([]);
    // Đổi phiên: đếm retry và vết rỗng reset để phiên mới đếm lại từ đầu.
    questionsRef.current = [];
    qEmptyStreakRef.current = 0;
    qFailRef.current = 0;
    clearQuestionRetry();

    loadSession();
    loadMessages();
    loadStatus();
    loadPermissions();
    loadQuestions();
    loadTodo();

    // ---- Đo vị trí cuộn: nghe `scroll` (passive), chỉ báo lại khi CỜ đổi ----
    // Đo ở đây tức là đo TRƯỚC nhịp render kế tiếp, nên "đang bám đáy" là vị trí
    // thật của người dùng chứ không phải phép đo sau khi tin mới đã dài ra.
    let scrollTick = null;
    const cancelTick = () => {
      if (scrollTick == null) return;
      (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(scrollTick);
      scrollTick = null;
    };
    const measure = () => {
      scrollTick = null;
      const y = window.scrollY;
      const gap = distanceFromBottom({
        scrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
        scrollY: y,
      });
      // Hai quyết định, đều thuộc về lib/chat-scroll.js (có test):
      //   1. Còn cuộn bằng lệnh của app không? Nếu không hỏi, chính lệnh cuộn
      //      của ta bị đọc thành "người dùng đang lướt lên" và tự cuộn chết
      //      giữa lúc stream — bug lớn nhất của màn này.
      //   2. Người dùng đã rời đáy chưa? Vuốt lên là động cửa "cho tôi đọc
      //      lịch sử" nên phải rời vùng bám NGAY, không chờ vượt 260px — nếu
      //      không, lúc agent đang stream thì gần như không lướt lên nổi, và
      //      nút "về tin mới nhất" mất hết ý nghĩa đúng lúc cần nhất.
      const movedUp = y < lastYRef.current - 4;
      if (!keepsAutoScroll({ autoScroll: autoScrollRef.current, gap, movedUp })) {
        autoScrollRef.current = false;
      }
      lastYRef.current = y;
      const now =
        autoScrollRef.current
          ? true
          : !leftBottomBy({ autoScroll: false, gap, movedUp });
      if (now === atBottomRef.current) return; // không đổi cờ thì khỏi render lại
      atBottomRef.current = now;
      setAtBottom(now);
      if (now && unseenRef.current) {
        unseenRef.current = 0;
        setUnseen(0);
      }
    };
    const onScroll = () => {
      if (scrollTick != null) return;
      scrollTick =
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(measure)
          : setTimeout(measure, 60);
    };
    window.addEventListener("scroll", onScroll, { passive: true });

    // Agent + slash command: nạp một lần, rẻ và cần cho composer.
    owAgents(wsId)
      .then((list) => {
        const usable = list.filter((a) => a?.name && a.hidden !== true);
        setAgents(usable);
        // Agent đang chọn (hoặc bản nhớ lần trước) phải còn trong danh sách
        // engine vừa trả. Engine đã xoá thì bỏ hẳn — kể cả localStorage vẫn
        // nhớ tên đó: gửi agent ma lên chỉ nhận lỗi từ engine.
        const wanted = agentRef.current || localStorage.getItem("owm_agent") || "";
        if (!wanted) return;
        if (usable.some((a) => a.name === wanted)) {
          setAgent(wanted); // khôi phục lựa chọn lần trước khi state còn trắng
        } else {
          localStorage.removeItem("owm_agent");
          setAgent("");
        }
      })
      .catch(() => setAgents([]));
    owCommands(wsId).then(setCommands).catch(() => setCommands([]));

    // Model picker: engine yêu cầu model tường minh khi gửi prompt, không có
    // thì message treo vĩnh viễn. Dẹt hoá catalog nằm ở lib/chat-models (test).
    owProviders(wsId)
      .then((payload) => {
        const flat = flattenProviderModels(payload);
        setModels(flat);
        // Model nhớ trong localStorage có thể đã bị engine đổi tên/xoá — giữ
        // thì mọi tin gửi đi đều im lặng không phản hồi. Chọn lại trong danh
        // sách vừa nhận, và xoá key để lần sau không phải dò lại.
        const kept = resolveKnownModel(modelRef.current, flat);
        if (kept !== modelRef.current) {
          localStorage.setItem("owm_model", kept);
          setModel(kept);
        } else if (!localStorage.getItem("owm_model") && flat.length) {
          localStorage.setItem("owm_model", kept);
          setModel(kept);
        }
      })
      .catch(() => {})
      .finally(() => setModelsLoading(false));

    // ---- Streaming theo PART: reducer thuần ở lib/chat-stream.js ----
    // v2 phát tool theo callID + snapshot trạng thái, nên lib/v2-api nhớ map
    // callID -> thông tin tool (module-level). Đổi phiên/đổi effect thì map đó
    // vô nghĩa — xoá để không phình RAM và không ghép nhầm tool của phiên cũ.
    resetEventCache();

    // Không còn "đoán snapshot hay delta" trên một chuỗi text chung — chìa là
    // part.id; delta gom vào buffer rồi flush theo frame.
    const scheduleFlush = () => {
      if (flushRef.current != null) return;
      const run = () => {
        flushRef.current = null;
        const prev = messagesRef.current;
        if (prev) commitMessages(streamRef.current.flush(prev));
      };
      // Foreground flush theo frame như desktop; không rAF thì 50ms.
      flushRef.current =
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(run)
          : setTimeout(run, 50);
    };

    // Nhịp hỏi lại: event part đã là dữ liệu thật nên KHÔNG refetch full
    // nữa (trước đây mỗi ~900ms fetch lại toàn bộ transcript) — chỉ đồng
    // bộ run-status nhẹ. Refetch full chỉ còn: mount, reconnect, tab trở
    // lại, watchdog 30s.
    let statusTimer = null;
    let otherTimer = null;
    const scheduleStatus = () => {
      clearTimeout(statusTimer);
      statusTimer = setTimeout(() => loadStatus(), 900);
    };
    const scheduleOther = () => {
      clearTimeout(otherTimer);
      otherTimer = setTimeout(() => {
        loadStatus();
        loadPermissions();
        loadQuestions();
      }, 500);
    };

    // Hạt nhân dispatch — bảng event→loader nằm ở lib/chat-event-router.js
    // (tách round 4 để node --test chạy được với deps giả). Deps chốt theo ĐỜI
    // EFFECT này: sessionId ở đây là phiên effect đang phục vụ, router tự bỏ
    // event của phiên khác; stream/commitMessages là hàm/ref ổn định.
    const handleEvent = createChatEventRouter({
      sessionId,
      lastEventAt,
      setRunning,
      loadSession,
      loadMessages,
      loadTodo,
      scheduleStatus,
      loadPermissions,
      scheduleOther,
      messagesRef,
      stream: streamRef.current,
      commit: commitMessages,
      scheduleFlush,
    });
    // Stream qua fetch (lib/sse.js): token đi bằng header Authorization, không
    // phải `?_t=` trên URL, và đứt là tự nối lại với backoff.
    //
    // Engine v2 phát event theo shape riêng và KHÔNG có `message.*`,
    // `session.idle`/`session.status` — lib/v2-api dịch một envelope thành 0..n
    // event v1-shaped (kèm `session.idle` tự dựng từ `session.execution.*`) để
    // router bên dưới không phải biết gì về v2.
    const stopEvents = connectEvents(owEventsPath(wsId), (_name, envelope) => {
      for (const event of translateV2Events(envelope)) handleEvent(event.name, event.data);
    }, {
      onOpen: () => {
        lastEventAt.current = Date.now();
        loadPermissions();
        loadQuestions();
        flushQueue();
      },
      onLost: () => {
        // Stream đứt (tunnel đổi, mobile ngủ, server restart) — refetch full
        // ngay để không đứng hình chờ event kế tiếp. Câu hỏi/permission cũng
        // phải nạp lại: agent đang CHỜ trả lời thì sẽ không bắn event mới nữa,
        // nên thiếu bước này là thẻ câu hỏi không bao giờ hiện khi mở lại app.
        loadMessages();
        loadStatus();
        loadPermissions();
        loadQuestions();
      },
    });
    const refetchVisible = () => {
      if (document.visibilityState === "visible") {
        lastEventAt.current = Date.now();
        loadMessages();
        loadStatus();
        loadPermissions();
        loadQuestions();
      }
    };
    const onOnline = () => {
      lastEventAt.current = Date.now();
      loadPermissions();
      loadQuestions();
      flushQueue();
    };
    document.addEventListener("visibilitychange", refetchVisible);
    window.addEventListener("focus", refetchVisible);
    window.addEventListener("online", onOnline);

    return () => {
      aliveRef.current = false;
      clearTimeout(statusTimer);
      clearTimeout(otherTimer);
      clearQuestionRetry();
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
      cancelTick();
      window.removeEventListener("scroll", onScroll);
      if (flushRef.current != null) {
        (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(flushRef.current);
        flushRef.current = null;
      }
      streamRef.current.reset();
      stopEvents();
      document.removeEventListener("visibilitychange", refetchVisible);
      window.removeEventListener("focus", refetchVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [wsId, sessionId, commitMessages]);

  // Poll dự phòng khi agent chạy: loadStatus (2.5s) giữ đúng cờ busy; chữ đến
  // qua stream. Watchdog bắt kênh chết ngầm: quá 8s không có event nào mà vẫn
  // running thì refetch full một lần. 8s (không phải 30s) vì có đường truyền
  // đệm nguyên body SSE tới lúc response đóng (cloudflared quick tunnel):
  // stream im re suốt run, nên watchdog chính là đường lấy nội dung duy nhất.
  useEffect(() => {
    if (!running) return;
    const poll = setInterval(() => {
      loadStatus();
    }, 2500);
    const watch = setInterval(() => {
      if (runningRef.current && Date.now() - lastEventAt.current > 8_000) {
        lastEventAt.current = Date.now();
        loadMessages();
        loadStatus();
        // Kênh chết ngầm trong lúc agent chờ câu trả lời: không có event mới
        // nào tới nữa, nên cũng phải hỏi lại permission/question ở đây.
        loadPermissions();
        loadQuestions();
      }
    }, 4_000);
    return () => {
      clearInterval(poll);
      clearInterval(watch);
    };
  }, [running, wsId, sessionId, loadMessages, loadStatus, loadPermissions, loadQuestions]);

  useEffect(() => {
    if (messages === null) return;
    // Quyết định cuộn nằm ở lib/chat-scroll.js. Ba nhánh:
    //   "instant" — lần đầu vào phiên: nhảy tới đáy NGAY, không smooth. Đây là
    //               fix của bug mở phiên dài ra tin cũ nhất (đo gap sau render thì
    //               scrollY=0 + scrollHeight dài => cứ tưởng đang ở lịch sử).
    //   "smooth"  — đang bám đáy thì bám tiếp, kể cả khối mới dài hơn ngưỡng.
    //   "hold"    — người dùng đang lướt lên đọc: không giật, nhưng đếm tin mới.
    // Cờ "mở phiên thì phải tới đáy" chỉ được tiêu khi transcript THẬT về. Một
    // commit SSE stub (message chưa từng thấy, app tự dựng) không phải hồi
    // trọn phiên — tiêu cờ ở đó là mở phiên dài thành một lượt cuộn smooth lết
    // từ trên xuống, đúng cái lỗi ta đang sửa.
    const forced = forceBottomRef.current && transcriptRef.current;
    if (forced) forceBottomRef.current = false;
    const plan = scrollPlan({ forced, atBottom: atBottomRef.current });
    const prev = prevMessagesRef.current;
    prevMessagesRef.current = messages;
    if (plan === "hold") {
      const added = newMessagesSince(prev, messages);
      if (added > 0) {
        unseenRef.current += added;
        setUnseen(unseenRef.current);
      }
      return;
    }
    // MỌI lệnh cuộn của app đều phải bật cờ "đang cuộn tự động" — kể cả nhánh
    // smooth lúc stream. Thiếu bước này thì chính lệnh cuộn của ta làm đổi cờ
    // "đang bám đáy": smooth scroll còn đang chạy thì gap tạm thời lớn hơn
    // ngưỡng, `measure` kết luận người dùng đã lướt lên, và nhịp stream kế
    // tiếp rơi vào nhánh "hold" — tự cuộn chết giữa chừng, đúng cái lỗi mà
    // bản này sinh ra để chữa.
    autoScrollRef.current = true;
    scrollChatToBottom(plan);
    // Transcript vừa nạp: chiều cao trang còn đang lớn thêm (ảnh, khối fold mở
    // ra). Bám lại vài nhịp cho chắc — nhưng dừng ngay khi người dùng chạm
    // cuộn, không giành quyền cuộn của họ.
    if (forced) settleToBottom();
  }, [messages]);

  /** Bám đáy thêm vài nhịp (tối đa ~0.7s) cho tới khi chạm đáy hoặc người dùng
   *  chạm cuộn. Một lần `scrollChatToBottom` là chưa chắc đủ: transcript vừa
   *  nạp còn nội dung cao thêm sau đó (stream tiếp, fold mở, ảnh nạp). */
  function settleToBottom(plan = "instant") {
    let tries = 0;
    autoScrollRef.current = true;
    const step = () => {
      tries += 1;
      // Hết lượt thì TRẢ LẠI quyền đo — nếu giữ cờ "đang cuộn tự động" mãi thì
      // `measure` cứ tưởng người dùng còn ở đáy và nút "về đáy" không bao giờ hiện.
      if (!aliveRef.current || tries > 6) {
        autoScrollRef.current = false;
        return;
      }
      // Người dùng kéo ngược lên giữa chừng → `measure` đã thả quyền, thôi.
      if (!autoScrollRef.current) return;
      const gap = distanceFromBottom({
        scrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
        scrollY: window.scrollY,
      });
      if (isAtBottom(gap, 4)) {
        autoScrollRef.current = false;
        return;
      }
      scrollChatToBottom(plan);
      settleTimerRef.current = setTimeout(step, 120);
    };
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(step, 120);
  }

  /**
   * Tham số gửi prompt, đọc qua ref chứ không đọc state: hàm này chạy cả
   * trong flushQueue — listener đóng từ effect setup lúc mount, state mới
   * không chạm tới được (đọc state ở đây là gửi tin bằng model/mức CŨ).
   *
   * `variants` lấy theo model ĐANG chọn trong catalog: mức suy luận chỉ gửi
   * được với variant engine thật sự khai cho model đó (lib/model-behavior).
   */
  function promptArgs(text) {
    const value = modelRef.current;
    const current = modelsRef.current.find((m) => m.value === value);
    return {
      text,
      model: value,
      agent: agentRef.current,
      effort: effortRef.current,
      variants: current?.variants,
    };
  }

  // ---- Thao tác trên 1 session: hoàn tác / nhánh / sửa / xoá ----
  // Gộp ở một chỗ để mọi thao tác đều: bật busy, báo lỗi rõ, nạp lại thật.

  async function run(action, fn) {
    // Khoá bằng guard (lib/tap-guard.js): `busyAction` chỉ đổi ở render kế
    // tiếp, chạm kép (rất dễ trên điện thoại) sẽ chạy cùng một thao tác hai
    // lần — xoá tin hai lần, hoàn tác hai lần, tạo nhánh hai nhánh mồ côi.
    if (!actionGuard.begin()) return;
    const mineSession = sessionId;
    // Lưu ID hành động, không phải nhãn: MessageActionSheet/QuestionCard so
    // busyAction với id ("revert", "answer"…) để bật chữ "Đang làm…".
    setBusyAction(action);
    setError("");
    try {
      await fn();
      // Hành động có thể đã đưa sang phiên khác (Tạo nhánh mới → navigate).
      // Cái loader ở trên đóng từ render CŨ nên nó vẫn trỏ sessionId cũ; nạp
      // lại ở đây sẽ tranh với lần nạp của phiên mới và có thể thắng, để lại
      // transcript phiên cũ dưới tiêu đề phiên mới. Đã sang phiên thì thôi —
      // phiên mới tự nạp trong effect của nó.
      if (sessionIdRef.current !== mineSession) return;
      await loadSession();
      loadMessages();
      loadTodo();
    } catch (e) {
      if (sessionIdRef.current !== mineSession) return;
      setError(errorSentence(e));
    } finally {
      actionGuard.end();
      // Đã sang phiên khác: đừng đụng state của phiên mới — effect vào phiên
      // mới đã tự dọn `busyAction`/`menu` rồi, xoá tiếp ở đây là xoá nhầm
      // trạng thái của màn đang mở (ví dụ câu trả lời agent đang chờ).
      if (sessionIdRef.current === mineSession) {
        setBusyAction("");
        setMenu(null);
      }
    }
  }

  function revertTo(messageId) {
    return run("revert", async () => {
      // Còn run đang chạy thì engine tự chặn; dừng trước cho chắc (desktop làm
      // abort → revert → gửi lại).
      if (running) await owInterrupt(wsId, sessionId).catch(() => {});
      setRevertId(messageId);
      await owRevert(wsId, sessionId, messageId);
    });
  }

  function unrevert() {
    return run("unrevert", async () => {
      setRevertId("");
      await owUnrevert(wsId, sessionId);
    });
  }

  function forkFrom(messageId) {
    return run("fork", async () => {
      // Engine chép tin CHẶT TRƯỚC messageID → phải dò tin kế tiếp làm mốc,
      // nếu không nhánh sẽ mất luôn tin đang bấm.
      const boundary = resolveForkBoundaryId(messagesRef.current ?? [], messageId);
      const created = await owFork(wsId, sessionId, boundary ?? "");
      if (created?.id) {
        navigate(`#/ws/${encodeURIComponent(wsId)}/chat/${encodeURIComponent(created.id)}`);
      }
    });
  }

  /** Nút Branch ở đầu màn: nhánh cả phần lịch sử đang thấy sang phiên mới
   *  rồi mở phiên đó. Có tin bị revert che thì mốc là tin đầu tiên bị che —
   *  nhánh không kéo theo phần đã hoàn tác. */
  function branchSession() {
    return run("fork", async () => {
      const boundary = resolveBranchBoundaryId(messagesRef.current ?? [], revertId);
      const created = await owFork(wsId, sessionId, boundary ?? "");
      if (created?.id) {
        navigate(`#/ws/${encodeURIComponent(wsId)}/chat/${encodeURIComponent(created.id)}`);
      }
    });
  }

  function deleteMessage(messageId) {
    return run("delete", async () => {
      // Engine v2 không có route xoá-một-tin: owDeleteMessage ném lỗi và
      // transcript giữ nguyên (dùng Revert nếu muốn bỏ phần sau một tin).
      await owDeleteMessage(wsId, sessionId, messageId);
    });
  }

  async function copyMessage(message) {
    const text = messageTextOf(message);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setMenu(null);
    } catch {
      setError("Could not copy to the browser clipboard.");
    }
  }

  /** Sửa tin user: đổ nội dung vào ô gõ, đánh dấu để lần gửi tới hoàn tác
   *  tới đúng tin đó (nếu không, chỉ thêm một tin mới cạnh tin cũ). */
  function startEdit(message) {
    const text = messageTextOf(message);
    if (!text) return;
    setDraft(text);
    setEditing({ messageId: messageIdOf(message), text });
    setMenu(null);
  }

  async function answerQuestion(request, selections) {
    await run("answer", async () => {
      // Bộ dịch ép nhãn -> value + kiểu theo từng field của form rồi POST.
      await owReplyQuestion(wsId, request, selections);
      questionsRef.current = (questionsRef.current ?? []).filter((q) => q.id !== request.id);
      setQuestions((prev) => prev.filter((q) => q.id !== request.id));
    });
  }

  async function rejectQuestion(request) {
    await run("answer", async () => {
      await owRejectQuestion(wsId, request);
      questionsRef.current = (questionsRef.current ?? []).filter((x) => x.id !== request.id);
      setQuestions((prev) => prev.filter((x) => x.id !== request.id));
    });
  }

  // ---- Đổi tên phiên: sheet nhập, PATCH xong cập nhật tại chò ----

  function openRename() {
    // Ô nhập mở ra trắng trừ phiên có tên thật — "Không tiêu đề" là nhãn hiển
    // thị, đưa vào ô nhập rồi bấm lưu sẽ đặt tên thành chữ "Không tiêu đề".
    setRenameDraft(sessionTitleOf(session) === UNTITLED_SESSION_LABEL ? "" : String(session?.title ?? ""));
    setRenameErr("");
    setRenaming(true);
  }

  async function saveRename() {
    const clean = normalizeSessionTitle(renameDraft);
    if (!clean.ok) {
      setRenameErr(clean.error); // giữ nguyên nội dung ô nhập, không đóng sheet
      return;
    }
    if (isSameSessionTitle(session?.title, clean.title)) {
      setRenaming(false); // không đổi gì -> khỏi tốn một vòng mạng
      return;
    }
    // Khoá bằng guard (lib/tap-guard.js). Đặt SAU các nhánh return ở trên vì
    // nhánh đó phải nhả khoá nếu giữ trước — không có await nào ở đây nên hai
    // chạm không chen được tới điểm này, begin() một bước là đủ.
    if (!renameGuard.begin()) return;
    setBusyAction("rename");
    setRenameErr("");
    try {
      await owRenameSession(wsId, sessionId, clean.title);
      setSession((prev) => ({ ...(prev ?? {}), title: clean.title }));
      setRenaming(false);
      setError("");
      setNotice(`Renamed the session to “${clean.title}”.`);
      loadSession(); // nguồn chân lý từ máy, độ trễ SSE nên nạp luôn
    } catch (e) {
      setRenameErr(errorSentence(e));
    } finally {
      renameGuard.end();
      setBusyAction("");
    }
  }

  // ---- Chia sẻ: engine v2 KHÔNG có route share ----
  // Nút chia sẻ đã bị gỡ khỏi màn (xem page-head); owShareSession/owUnshareSession
  // vẫn ném lỗi rõ ràng nếu có chỗ nào còn gọi tới.

  // ---- Về tin mới nhất: đường về đáy khi đang đọc lịch sử ----

  function jumpToLatest() {
    unseenRef.current = 0;
    setUnseen(0);
    lastYRef.current = window.scrollY;
    scrollChatToBottom("smooth");
    settleToBottom("smooth");
  }

  // ---- Nén hội thoại: chỉ khi lib/session-compact bảo nên nén ----

  async function compactNow() {
    const blocked = compactBlockReason({ running, turns: compact.turns, busy: compacting });
    if (blocked) {
      setError(blocked);
      return;
    }
    setCompacting(true);
    setError("");
    try {
      await owSummarize(wsId, sessionId, model);
      setNotice("Conversation compacted — the agent will start from the summary.");
      loadSession();
      loadMessages();
      loadStatus();
    } catch (e) {
      setError(`Could not compact the conversation: ${errorSentence(e)}`);
    } finally {
      setCompacting(false);
    }
  }

  // Nút dừng hiện kèm nút gửi khi agent đang chạy: người dùng vẫn gõ tin
  // xen giữa được (steer), và vẫn dừng được bằng một chạm. `sending` (đang tải
  // file) được ưu tiên để tránh bấm nhầm giữa chừng.
  const busy = running && !sending;

  async function send() {
    const text = draft.trim();
    // Quyết định gửi nằm ở lib/session-steer: session rảnh thì send, agent đang
    // chạy thì STEER (gửi ngay, engine chèn tin vào lượt đang dở — không xếp
    // hàng trong app), còn thiếu nội dung hoặc đang tải file thì mới khoá.
    const decision = sendDecision({ running, sending, text, hasFiles: attached.length > 0 });
    if (decision.action === "wait") return;
    // Khoá bằng guard (lib/tap-guard.js) chứ không bằng state `sending`: hai
    // chạm (bấm hai lần nút Gửi, Ctrl+Enter hai lần) dùng CHUNG một handler cũ
    // nên cả hai đều thấy `sending === false` và cùng đi qua — tin gửi trùng,
    // engine chạy hai lượt. Khoá ở đây, trước cả nhánh hoàn tác của chế độ
    // "sửa tin" — nhánh đó có await nên cửa sổ bấm kép dài hơn nhiều.
    if (!sendGuard.begin()) return;
    // Chốt phiên ngay từ đầu: mọi await bên dưới (hoàn tác, upload, gửi) đều
    // có thể bị người dùng cắt ngang bằng một cú bấm Back.
    const mine = sessionId;
    let sent = false;
    try {
      // Sửa tin đã gửi: hoàn tác tới tin cũ TRƯỚC khi gửi, nếu không lịch sử sẽ
      // có cả bản cũ lẫn bản sửa nối sau. Abort nếu đang chạy (desktop làm vậy).
      if (editing) {
        const target = editing.messageId;
        setEditing(null);
        if (running) await owInterrupt(wsId, mine).catch(() => {});
        try {
          await owRevert(wsId, mine, target);
          if (sessionIdRef.current !== mine) return;
          setRevertId(target);
          // Con trỏ này CHỈ để vẽ đúng trạng thái trong khoảnh ngắn giữa lúc
          // hoàn tác xong và tin mới vừa nhảy lên. Giữ nó tới sau khi gửi sẽ cắt
          // luôn tin mới: applyRevertCursor cắt từ vị trí con trỏ trở đi, mà tin
          // mới nối ở CUỐI mảng. Nên nhảy con trỏ khi tin mới đã hiện.
          revertForNewMessageRef.current = true;
        } catch (e) {
          setError(`Could not revert to that message (${errorSentence(e)}) — the new message will follow after.`);
        }
        loadMessages();
      }
      // Upload file đính kèm trước (vào mobile-uploads/), rồi gửi prompt kèm
      // đường dẫn để agent đọc — engine không có part file riêng.
      setSending(true);
      const uploaded = [];
      let failed = false;
      if (attached.length) {
        setAttached((prev) => prev.map((a) => ({ ...a, status: "uploading", error: "" })));
        for (const item of attached) {
          try {
            const path = await owUploadFile(wsId, "mobile-uploads", item.file);
            uploaded.push(path);
            setAttached((prev) => prev.map((a) => (a === item ? { ...a, path, status: "done" } : a)));
          } catch (e) {
            failed = true;
            setAttached((prev) => prev.map((a) => (a === item ? { ...a, status: "error", error: errorSentence(e) } : a)));
          }
        }
      }
      // Ghép khối file + chữ, và chữ hiển thị tạm — luật ở lib/chat-outbox (test).
      const { fullText, optimisticText } = composeOutgoing({ text, uploaded });
      setDraft("");
      setAttached([]);
      // Upload mất mấy giây — người dùng có thể đã bấm sang phiên khác. Tin
      // optimistic gắn vào phiên nào thì phải là phiên đang mở, không phải phiên
      // mà `send()` khởi đầu.
      if (sessionIdRef.current !== mine) {
        setSending(false);
        return;
      }
      // Message local gắn tạm (id + localSentText) — luật ở lib/chat-outbox.
      const { localId, message: localMsg } = optimisticMessage(fullText, optimisticText);
      commitMessages([...(messagesRef.current ?? []), localMsg]);
      // Sửa tin: vừa đặt con trỏ hoàn tác ở nhánh trên, mà `applyRevertCursor`
      // cắt TỪ con trỏ trở đi — tin vừa gửi nối ở CUỐI mảng nên bị cắt mất và
      // người dùng không thấy tin mình vừa bấm. Nhảy con trỏ ngay khi tin mới
      // đã hiện, và cả khi gửi hỏng — nếu không, tin nằm ẩn vĩnh viễn sau
      // thanh "N tin nhắn phía sau đang ẩn" mà không có lý do gì để bấm "Hiện
      // lại". Đây cũng là lý do cờ `revertForNewMessageRef` tồn tại: nó nhớ
      // việc con trỏ do chính lượt gửi này đặt ra, khác con trổ do người dùng
      // bấm "Hoàn tác" từ trước (cái đó phải giữ tới khi họ gửi tin mới).
      if (revertForNewMessageRef.current) {
        revertForNewMessageRef.current = false;
        setRevertId("");
      }
      try {
        await owPrompt(wsId, mine, promptArgs(fullText));
        sent = true;
        if (sessionIdRef.current !== mine) return;
        setError("");
        // Con trỏ do người dùng bấm "Hoàn tác" từ trước (không phải do lượt
        // gửi này đặt) thì nhảy khi tin mới đã vào lịch sử. Con trỏ do chính
        // lượt sửa tin này đặt đã được nhả ở trên, lúc tin mới vừa hiện.
        if (shouldClearRevertCursor({ sentNewMessage: true, revertMessageId: revertId })) {
          revertForNewMessageRef.current = false;
          setRevertId("");
        }
        loadMessages();
        loadStatus();
      } catch (e) {
        if (sessionIdRef.current !== mine) return;
        const queued = isRetryableSendError(e);
        if (queued) {
          // Mất mạng giữa đường: xếp lại. Tin chờ sẵn có thì GỘP với tin mới
          // thành MỘT prompt nối bằng dòng trống (không tự chèn nhãn/đánh số —
          // đó là chỉ dẫn người dùng không gõ, agent đọc lệch rồi lặp lại).
          queueRef.current = queueAdd(queueRef.current, mine, [fullText]);
          const n = queueFor(queueRef.current, mine).length;
          setQueueCount(n);
          // KHÔNG nhét tin chờ vào banner lỗi đỏ: mất mạng là chuyện thường, và
          // dòng trạng thái dưới transcript đã nói "Đang gửi lại n tin nhắm…".
        } else {
          // Máy đã trả lời và nói không (4xx): tin sẽ không bao giờ đi. Gỡ bản
          // optimistic — để lại thì transcript hiện vĩnh viễn một tin chưa từng
          // tới máy, và `mergeRefetchKeepInflight` cứ giữ nó mãi. Trả nội dung
          // về ô gõ để sửa rồi gửi lại, thay vì bắt gõ lại từ đầu.
          const list = (messagesRef.current ?? []).filter((m) => messageIdOf(m) !== localId);
          if (list.length !== (messagesRef.current ?? []).length) commitMessages(list);
          if (shouldRestoreComposer({ queued: false })) setDraft(fullText);
          setError(`Could not send the message: ${errorSentence(e)}`);
        }
      } finally {
        setSending(false);
      }
      if (failed && sent) setError("Some files failed to upload — the agent only sees the files that uploaded successfully.");
    } finally {
      sendGuard.end();
    }
  }

  function pickFiles(fileList) {
    const fresh = [...fileList].map((file) => ({ file, path: "", status: "ready", error: "" }));
    setAttached((prev) => [...prev, ...fresh].slice(0, 5));
  }

  /** Bỏ tin chờ của phiên đang mở (xem nút "Bỏ" ở dòng trạng thái). */
  function discardQueue() {
    queueRef.current = queueSet(queueRef.current, sessionId, []);
    setQueueCount(0);
  }

  async function abort() {
    // Khoá bằng guard (lib/tap-guard.js): `aborting` chỉ đổi ở render kế tiếp,
    // nên chạm kép vào nút Dừng vẫn chạy cả hai nhánh và bắn hai request abort
    // (lượt hai rơi vào phiên đã rảnh).
    if (!abortGuard.begin()) return;
    const mine = sessionId;
    setAborting(true);
    try {
      await owInterrupt(wsId, mine);
      if (sessionIdRef.current !== mine) return;
      // Tắt busy NGAY. Chờ `session.idle` qua SSE là đợi mạng — mà chính lúc
      // đó luồng thường đang yếu nhất. Không tắt thì nút Dừng cứ quay vô
      // hạnh khiến người dùng bấm hoài, và ô gõ cứ báo "agent đang chạy" dù
      // máy đã đứng. `loadStatus` bên dưới vẫn chốt lại nếu máy còn chạy.
      setRunning(false);
      loadStatus();
      loadMessages();
    } catch (e) {
      if (sessionIdRef.current !== mine) return;
      setError(errorSentence(e));
      // Request abort hỏng không có nghĩa agent còn chạy (mất mạng đúng lúc
      // bấm, tunnel chết, 404 vì session vốn đã rảnh). Để màn kẹt ở "đang
      // chạy" thì người dùng bấm Dừng hoài không được và ô gõ cứ báo sai;
      // nói thẳng lỗi rồi để họ tự quyết định gửi tiếp hay không.
      setRunning(false);
    } finally {
      abortGuard.end();
      setAborting(false);
    }
  }

  async function replyPermission(permission, reply) {
    const pid = permission.id ?? permission.requestID;
    // Khoá bằng guard với chìa = pid (lib/tap-guard.js): chạm kép không bắn
    // hai reply cho cùng một thẻ, còn hai thẻ KHÁC pid vẫn trả lời song song
    // được; state bên cạnh chỉ để khoá nút (guard đổi không render lại).
    if (!permissionGuard.begin(pid)) return;
    setPermissionBusy(pid);
    try {
      // v2 hỏi permission ở route của PHIÊN; body là `{decision}` (một trong
      // once|always|reject — đúng ba giá trị của ba nút bên dưới).
      await owPermissionReply(wsId, permission.sessionID ?? sessionId, pid, reply);
      setPermissions((prev) => prev.filter((p) => p !== permission));
      loadMessages();
      loadStatus();
    } catch (e) {
      setError(`Could not answer the agent's question: ${errorSentence(e)}`);
    } finally {
      permissionGuard.end(pid);
      setPermissionBusy("");
    }
  }

  // Tin đang bị con trỏ revert che khuất — engine vẫn trả về đủ, nên số phải
  // tự đếm để nói "mấy tin đang ẩn" (giống desktop).
  const visible = applyRevertCursor(messages, revertId);
  const hiddenCount = hiddenCountByRevert(messages, revertId);
  const myQuestions = questionsForSession(questions, sessionId);
  // Tool `question` đang chờ trong transcript: ghép với form đang chờ (1-1
  // theo thứ tự) để vẽ thẻ trả lời NGAY tại chỗ tool gọi. Form đã vẽ inline
  // thì đầu trang không lặp lại.
  const toolQuestionMatches = useMemo(() => matchQuestionForms(visible, myQuestions), [visible, myQuestions]);
  const inlineFormIds = useMemo(() => inlineQuestionFormIds(toolQuestionMatches), [toolQuestionMatches]);
  const topQuestions = useMemo(
    () => myQuestions.filter((q) => !inlineFormIds.has(String(q?.id ?? ""))),
    [myQuestions, inlineFormIds]
  );
  const questionFormByPart = useMemo(() => {
    const map = new WeakMap();
    for (const m of toolQuestionMatches) map.set(m.part, m.form ? { form: m.form } : { tool: true });
    return map;
  }, [toolQuestionMatches]);
  const questionFormFor = useCallback((part) => questionFormByPart.get(part) ?? null, [questionFormByPart]);
  const todo = todoProgress(todos);
  // Tiền phiên: cộng theo tin assistant (lib/session-cost). `label` rỗng nghĩa
  // là chưa có gì để hiện — ẩn luôn, đừng in "$0.00" ra màn.
  const costView = useMemo(() => costViewModel(session, messages), [session, messages]);
  // Có nên gợi ý nén + thẻ tóm tắt mới nhất (cùng một lần quét transcript).
  const compact = useMemo(() => shouldSuggestCompact({ messages, running }), [messages, running]);
  const summary = useMemo(() => summaryView(messages), [messages]);
  const title = sessionTitleOf(session);
  // Dòng trạng thái dưới transcript: đang chạy + hàng đợi offline gộp làm một
  // câu (lib/session-steer) để không phải tự chuỗi ở hai chỗ khác nhau.
  const statusLine = pendingStatus({ running, sending, pendingCount: queueCount });
  const statusBusy = statusLineIsBusy({ running, sending });

  return (
    <>
      {error && <div class="banner err" role="alert" aria-live="polite"><span>{error}</span></div>}
      {notice && !error && (
        <div class="banner ok" role="status" aria-live="polite">
          <span>{notice}</span>
        </div>
      )}

      {/* Dải tiêu đề phiên + tiền + hai nút phụ. Nút chính của màn vẫn là ô
          gửi ở dưới; hai nút này là ghost để không cạnh tranh chỗ ngón cái. */}
      <div class="page-head">
        <span class="hint" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title={title}>
          {title}
          {costView.label ? ` · ${costView.label}` : ""}
        </span>
        <div class="page-actions">
          {/* Branch = fork toàn bộ phần đang thấy sang phiên mới (engine chép
              hết lịch sử khi không có `before`). Chưa có tin nào thì không có
              gì để nhánh — khoá lại thay vì tạo phiên rỗng. */}
          <button
            type="button"
            class="btn small ghost"
            onClick={branchSession}
            disabled={Boolean(busyAction) || visible.length === 0}
          >
            {busyAction === "fork" ? "Branching…" : "Branch"}
          </button>
          <button type="button" class="btn small ghost" onClick={openRename} disabled={Boolean(busyAction)}>
            Rename
          </button>
        </div>
      </div>

      {compact.suggest && (
        <Banner
          kind="warn"
          actionLabel={compacting ? "Compacting…" : "Compact conversation"}
          onAction={compactNow}
        >
          {compactHint(compact.level, { turnsSince: compact.turnsSince })}
        </Banner>
      )}

      <div class="chat-list">
        {/* Tóm tắt sinh ra lúc nén — mặc định ĐÓNG giống hàng tool/suy luận,
            mở mới đọc, không đẩy tin nhắn xuống dưới màn hình. */}
        {summary && (
          <details class="fold-row reasoning">
            <summary>
              <ThoughtIcon size={14} />
              <span class="fold-title">Session summary</span>
              {summary.truncated && <span class="fold-status">truncated</span>}
              <ChevronDownIcon size={12} />
            </summary>
            <div class="fold-body reasoning-body">{summary.text}</div>
          </details>
        )}
        {hiddenCount > 0 && (
          <div class="revert-bar">
            <span>{hiddenCount} older messages hidden</span>
            <button class="btn small" onClick={unrevert} disabled={Boolean(busyAction)}>
              {busyAction === "unrevert" ? "Showing…" : "Show hidden"}
            </button>
          </div>
        )}
        {messages === null && <Loading />}
        {messages?.length === 0 && (
          <Empty title="Empty session" hint="Send the first prompt to the agent." />
        )}
        {visible.length === 0 && messages?.length > 0 && (
          <Empty title="Nothing left to revert" hint="Tap “Show hidden” above to review the hidden messages." />
        )}
        {visible.map((m, i) => (
          <MessageBubble
            key={messageIdOf(m) || `msg-${i}`}
            message={m}
            wsId={wsId}
            onMenu={setMenu}
            onZoom={setZoom}
            questionFormFor={questionFormFor}
            onAnswerQuestion={answerQuestion}
            onRejectQuestion={rejectQuestion}
            answerBusy={busyAction === "answer"}
          />
        ))}
        {/* Dòng trạng thái DUY NHẤT phát ngôn cho screen reader (aria-live):
            trước đây thuộc tính này bọc TOÀN BỘ list tin nhắn — mỗi delta stream
            là đọc lại cả transcript. Vừa làm chỉ báo hàng đợi offline:
            "Đang gửi lại (n)" — hiện duy nhất khi có tin chờ/tác vụ chạy. */}
        <div class="msg assistant chat-status" role="status" aria-live="polite">
          {statusLine && (
            <>
              <span class="spinner" aria-hidden={statusBusy ? undefined : "true"} /> {statusLine}
              {/* Bỏ hàng đợi: mất mạng rồi người dùng gõ nhầm, hoặc đã gửi
                  tay trên máy tính — không có đường thoát thì tin sẽ cứ tự
                  bay lên máy lúc có mạng. Một chạm, không hộp thoại. */}
              {queueCount > 0 && (
                <button
                  type="button"
                  class="btn small ghost"
                  style={{ marginLeft: 8 }}
                  onClick={discardQueue}
                  aria-label={`Discard ${queueCount} queued messages`}
                >
                  Discard
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Thẻ câu hỏi + xin phép neo NGAY TRÊN composer (dưới transcript) thay
          vì trên đầu trang: mở phiên dài là app tự cuộn xuống đáy, thẻ ở đầu
          lóe lên một thoáng rồi cuộn khỏi màn hình ("hiện rồi biến mất"). Ở
          đây thẻ luôn nằm trong tầm mắt, cạnh nút gửi. Thẻ đã vẽ inline theo
          tool (topQuestions loại trừ) thì không lặp lại ở đây. */}
      {topQuestions.map((q) => (
        <QuestionCard
          key={q.id}
          request={q}
          busy={busyAction === "answer"}
          onAnswer={answerQuestion}
          onReject={() => rejectQuestion(q)}
        />
      ))}

      {permissions.map((p) => {
        const pid = p.id ?? p.requestID;
        const busy = permissionBusy === pid;
        return (
        <div class="permission-card" key={pid}>
          <b>Agent needs permission</b>
          <div style="margin-top:6px" class="mono">
            {p.title ?? p.pattern ?? JSON.stringify(p).slice(0, 160)}
          </div>
          <div class="actions">
            {/* Ba nút khớp đúng ba giá trị engine nhận (`reply`). Trước đây
                gộp còn hai nút và gửi field sai nên thẻ không bao giờ biến mất
                — xem permissionReplyBody trong lib/session-steer. */}
            <button class="btn small" disabled={busy} onClick={() => replyPermission(p, "once")}>
              Allow
            </button>
            <button class="btn small ghost" disabled={busy} onClick={() => replyPermission(p, "always")}>
              Always allow
            </button>
            <button class="btn small danger" disabled={busy} onClick={() => replyPermission(p, "reject")}>
              Deny
            </button>
          </div>
        </div>
        );
      })}

      {/* Nút "về tin mới nhất" neo ngay TRÊN composer. `.composer` đã là
          `position: sticky` nên nó là containing block của phần tử absolute
          bên trong — không phải đoán chiều cao composer (cao không cố định:
          có thêm hàng pill, file đính kèm, dòng todo). */}
      <div class="composer">
        <div style="flex:1;min-width:0">
          <div class="composer-pills">
            <ModelPicker
              models={models}
              value={model}
              loading={modelsLoading}
              onChange={(v) => {
                setModel(v);
                localStorage.setItem("owm_model", v);
                pushRecentModel(v);
              }}
            />
            {/* Mức suy luận: tự ẩn khi model không khai mức nào (chọn xong mới
                biết) — có nút mà bấm không đổi gì thì hỏng trải nghiệm. */}
            <EffortPicker
              modelValue={model}
              variants={models.find((m) => m.value === model)?.variants}
              effort={effort}
              onChange={setEffort}
            />
            {agents.length > 1 && (
              <AgentPicker
                agents={agents}
                value={agent}
                open={agentOpen}
                onToggle={() => setAgentOpen((v) => !v)}
                onClose={() => setAgentOpen(false)}
                onChange={(name) => {
                  setAgent(name);
                  if (name) localStorage.setItem("owm_agent", name);
                  else localStorage.removeItem("owm_agent");
                }}
              />
            )}
          </div>
          {todo.total > 0 && (
            <div class="todo-row" title={todo.next}>
              <span class="todo-count">{todo.done}/{todo.total}</span>
              <span class="todo-next">{todo.next}</span>
            </div>
          )}
          {editing && (
            <div class="editing-bar">
              <span>Edit sent message — resending replaces everything after it</span>
              <button
                class="btn small"
                onClick={() => {
                  setEditing(null);
                  setDraft("");
                }}
              >
                Cancel
              </button>
            </div>
          )}
          {draft.startsWith("/") && commands.length > 0 && (
            <div class="cmd-pop" role="listbox" aria-label="Quick actions">
              {filterCommands(commands, draft).map((c) => (
                <button
                  key={c.name}
                  role="option"
                  aria-selected="false"
                  class="cmd-item"
                  onClick={() => {
                    setDraft("");
                    run("command", async () => {
                      await owRunCommand(wsId, sessionId, { command: c.name });
                    });
                  }}
                >
                  <span class="cmd-name">/{c.name}</span>
                  <span class="cmd-desc">{c.description ?? c.source}</span>
                </button>
              ))}
            </div>
          )}
          <div style="display:flex;gap:8px">
            <button
              class="btn btn-send"
              style="background:var(--bg-raised);color:var(--text)"
              aria-label="Attach files from the phone"
              disabled={sending}
              onClick={() => attachRef.current?.click()}
            >
              <ClipIcon size={20} />
            </button>
            <input
              ref={attachRef}
              type="file"
              multiple
              hidden
              aria-hidden="true"
              tabindex="-1"
              onChange={(e) => {
                pickFiles([...e.currentTarget.files]);
                e.currentTarget.value = "";
              }}
            />
            <textarea
              aria-label="Enter prompt for the agent"
              rows="1"
              value={draft}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            {/* Dừng và Gửi cùng hiện lúc agent chạy: ■ dừng lượt, ➤ chèn tin
                mới vào chính lượt đang dở. Trước đây nút gửi biến mất hẳn
                lúc busy nên không gõ xen được gì. */}
            {busy && (
              <button
                class="btn btn-send stop"
                aria-label="Stop the agent"
                title="Stop the agent"
                disabled={aborting}
                onClick={abort}
              >
                <StopIcon size={20} />
              </button>
            )}
            <button
              class="btn btn-send"
              aria-label={busy ? "Send now, insert into the running turn" : "Send prompt"}
              title={busy ? "Insert this message into the running turn" : "Send prompt"}
              disabled={(!draft.trim() && !attached.length) || sending}
              onClick={send}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m22 2-7 20-4-9-9-4z" />
                <path d="M22 2 11 13" />
              </svg>
            </button>
          </div>
          {attached.length > 0 && (
            <div class="attach-list">
              {attached.map((a, i) => (
                <span class="attach-chip" key={i}>
                  <span class="name">{a.file.name}</span>
                  <span class="size">
                    {a.status === "uploading" ? "uploading…" : a.status === "error" ? "error" : formatBytes(a.file.size)}
                  </span>
                  <button aria-label={`Remove ${a.file.name}`} onClick={() => setAttached((prev) => prev.filter((x) => x !== a))}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
        {/* Nút "về tin mới nhất" đặt CUỐI composer (dù hình thức nó nằm bên
            phải, cạnh hàng pill) để thứ tự Tab khớp thứ tự nhìn: người dùng đi
            hết ô gõ mới tới nút, không bị dừng ở một nút vô hình giữa
            chừng. Nó là absolute so với `.composer` nên không đẩy layout. */}
        {shouldShowJump({ atBottom, visibleCount: visible.length }) && (
          <button
            type="button"
            class="jump-latest"
            onClick={jumpToLatest}
            aria-label={unseen > 0 ? `Jump to the latest message — ${unseen} new` : "Jump to the latest message"}
          >
            <ChevronDownIcon size={14} />
            {/* aria-live: số "N tin mới" tăng lên là thông tin duy nhất báo
                cho người đọc bằng screen reader rằng có tin mới — không có nó
                thì nút đổi accessible name mà không ai được báo. */}
            <span aria-live="polite">{jumpLabel(unseen)}</span>
          </button>
        )}
      </div>

      {menu && (
        <MessageActionSheet
          message={menu}
          busy={busyAction}
          onClose={() => setMenu(null)}
          onCopy={copyMessage}
          onEdit={startEdit}
          onFork={forkFrom}
          onRevert={revertTo}
          onDelete={deleteMessage}
        />
      )}

      {renaming && (
        <RenameSheet
          initial={renameDraft}
          error={renameErr}
          busy={busyAction === "rename"}
          inputRef={renameInputRef}
          onSave={saveRename}
          onClose={() => setRenaming(false)}
        />
      )}

      <Lightbox item={zoom} onClose={() => setZoom(null)} />
    </>
  );
}

