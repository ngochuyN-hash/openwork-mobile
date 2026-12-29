// Logic thuần cho MỘT session — tách khỏi chat.jsx để test được, học cách
// dự án vẫn làm với lib/chat-stream.js.
//
// Nguồn: source OpenWork desktop (different-ai/openwork, branch dev) —
// apps/app/src/react-app/domains/session/sync/transcript-reconcile.ts (quy tắc
// revert + mốc fork) và hợp đồng engine opencode kiểm chứng bằng /doc live.
//
// Hai quy tắc dễ sai, đã đối chiếu từng dòng:
//  1. revert: session.revert.messageID là con trỏ, tin khỏi ĐÚNG message đó trở
//     đi bị ẩn (slice(0, idx)), và transcript API vẫn trả về đủ — phía client
//     phải tự cắt, không có chỗ nào server cắt hộ.
//  2. fork: engine chép tin CHẶT TRƯỚC messageID. Muốn "nhánh từ tin M" (bao
//     gồm M) thì phải gửi id của tin KẾ TIẾP M; nếu M là tin cuối thì fork
//     toàn bộ (messageID rỗng).

import { imageContentsV1, videoContentsV1 } from "./v2-api.js";

/** Id thật của message trên server (bỏ qua id tự sinh phía client). */
export function isRealMessageId(id) {
  return typeof id === "string" && id.startsWith("msg_");
}

export function messageIdOf(message) {
  return message?.info?.id ?? message?.id ?? "";
}

export function messageRoleOf(message) {
  return message?.info?.role ?? message?.role ?? "";
}

/**
 * Lỗi của một message (`info.error`), rút ra chữ đọc được.
 *
 * Engine đặt lỗi ở `info.error` và để `parts` RỖNG. Không đọc nó thì lượt
 * chạy hỏng hiện ra là im lặng: người dùng thấy tin đã gửi, không có trả lời,
 * không báo gì. Thật đã gặp 04/10: `APIError: No endpoints found that support
 * tool use` khi model được chọn không làm được tool — UI không hiện gì.
 *
 * Shape quan sát được: `{name, data: {message, ...}}`, có thể chỉ có `message`
 * phẳng. Trả "" nếu không có lỗi.
 */
export function messageErrorOf(message) {
  const error = message?.info?.error ?? message?.error;
  if (!error) return "";
  if (typeof error === "string") return error.trim();
  const text = String(error.data?.message ?? error.message ?? "").trim();
  return text || String(error.name ?? "").trim();
}

/** Ghép mọi part text của 1 message (bỏ part rỗng) — dùng cho Sửa / Chép. */
export function messageTextOf(message) {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string" && p.text.trim())
    .map((p) => p.text)
    .join("\n")
    .trim();
}

/**
 * Cắt transcript tại con trỏ revert. Không có con trỏ (hoặc không tìm thấy
 * message — ví dụ vừa bị xoá) thì trả nguyên list như cũ.
 */
export function applyRevertCursor(messages, revertMessageId) {
  const list = Array.isArray(messages) ? messages : [];
  if (!revertMessageId) return list;
  const idx = list.findIndex((m) => messageIdOf(m) === revertMessageId);
  if (idx < 0) return list;
  return list.slice(0, idx);
}

/** Số tin đang bị ẩn sau con trỏ revert (0 = chưa hoàn tác gì). */
export function hiddenCountByRevert(messages, revertMessageId) {
  const list = Array.isArray(messages) ? messages : [];
  const visible = applyRevertCursor(list, revertMessageId);
  return Math.max(0, list.length - visible.length);
}

/**
 * Id cần gửi cho `POST /session/:id/fork` để nhánh TỪ messageId (bao gồm nó).
 * Engine cần tin kế tiếp; nếu messageId là tin cuối thì null = fork toàn bộ.
 * Message client tự sinh (không có trên server) bị bỏ qua khi dò mốc.
 */
export function resolveForkBoundaryId(messages, messageId) {
  const list = Array.isArray(messages) ? messages : [];
  const idx = list.findIndex((m) => messageIdOf(m) === messageId);
  if (idx < 0) return null;
  for (let i = idx + 1; i < list.length; i += 1) {
    const candidate = messageIdOf(list[i]);
    if (isRealMessageId(candidate)) return candidate;
  }
  return null;
}

/**
 * Mốc `before` cho nút Branch ở đầu màn (nhánh TOÀN BỘ phần đang thấy).
 * Không có con trỏ revert → null (engine chép trọn lịch sử). Có tin đang bị
 * revert che → mốc là tin THẬT kế tiếp sau tin cuối cùng đang thấy, tức tin
 * đầu tiên bị che: nhánh chỉ chép phần người dùng đang nhìn.
 */
export function resolveBranchBoundaryId(messages, revertMessageId = "") {
  const list = Array.isArray(messages) ? messages : [];
  const visible = applyRevertCursor(list, revertMessageId);
  const last = visible[visible.length - 1];
  if (!last) return null;
  return resolveForkBoundaryId(list, messageIdOf(last));
}

/** Tiến độ todo của session: engine trả [{content,status,priority}]. */
export function todoProgress(todos) {
  const list = Array.isArray(todos) ? todos : [];
  const done = list.filter((t) => t?.status === "completed").length;
  const current = list.find((t) => t?.status === "in_progress" || t?.status === "pending");
  return {
    total: list.length,
    done,
    pct: list.length ? Math.round((done / list.length) * 100) : 0,
    next: String(current?.content ?? ""),
  };
}

/**
 * Tool `question` đang chờ trả lời trong transcript.
 *
 * Có lúc câu hỏi chỉ sống trong part tool (status running/pending) với args
 * `{questions:[{header,question,options:[{label,description}],multiple|multiSelect,custom}]}`.
 * Không nhận diện part này thì người dùng chỉ thấy JSON thô.
 */
export function isPendingQuestionTool(part) {
  if (!part || part.type !== "tool") return false;
  const name = String(part.tool ?? part.name ?? "");
  if (name !== "question") return false;
  const state = part.state ?? {};
  const status = String(state.status ?? "");
  if (status && !["pending", "running", "waiting"].includes(status)) return false;
  if (typeof state.output === "string" && state.output) return false;
  if (state.error) return false;
  const input = state.input;
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  return questions.length > 0;
}

/** Chuẩn hoá args của tool `question` về đúng view model của QuestionCard
 *  (questionView đọc `multiple`/`custom` — tool dùng `multiSelect`, có thể
 *  thiếu `custom` nên mặc định cho gõ tự do). */
export function toolQuestionView(part) {
  const input = part?.state?.input ?? {};
  const list = Array.isArray(input.questions) ? input.questions : [];
  return {
    id: "",
    items: list.map((q) => ({
      question: String(q?.question ?? ""),
      multiple: Boolean(q?.multiple ?? q?.multiSelect ?? false),
      custom: q?.custom !== false,
      options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({
        label: String(o?.label ?? ""),
        description: String(o?.description ?? ""),
      })),
    })),
  };
}

/**
 * Ghép tool `question` đang chờ với form đang chờ của phiên (thường là 1-1,
 * theo thứ tự xuất hiện). Trả về [{key, part, form|null}] để chat.jsx vẽ thẻ
 * trả lời NGAY tại chỗ tool gọi thay vì chỉ ở đầu trang.
 */
export function matchQuestionForms(messages, forms) {
  const list = Array.isArray(messages) ? messages : [];
  const pending = Array.isArray(forms) ? forms : [];
  const out = [];
  let fi = 0;
  for (const message of list) {
    const parts = Array.isArray(message?.parts) ? message.parts : [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!isPendingQuestionTool(part)) continue;
      const form = fi < pending.length ? pending[fi] : null;
      fi += 1;
      out.push({
        key: String(part?.id ?? part?.callId ?? `${messageIdOf(message)}#${i}`),
        part,
        form,
      });
    }
  }
  return out;
}

/** Id các form đã được vẽ inline theo tool — đầu trang chỉ hiện số còn lại. */
export function inlineQuestionFormIds(matches) {
  const ids = new Set();
  for (const m of Array.isArray(matches) ? matches : []) {
    const id = String(m?.form?.id ?? "");
    if (id) ids.add(id);
  }
  return ids;
}

/** Gộp form riêng của phiên + form chung, dedupe theo id (riêng thắng).
 *  Cả hai fetch đều lỗi (null, null) thì trả null để UI GIỮ thẻ đang hiện
 *  thay vì xoá — mạng rớt một nhịp không được ăn mất câu hỏi vẫn đang chờ. */
export function mergeQuestionLists(mine, all) {
  if (mine === null && mine === all) return null;
  const seen = new Set();
  const merged = [];
  const lists = [...(Array.isArray(mine) ? mine : []), ...(Array.isArray(all) ? all : [])];
  for (const q of lists) {
    const id = String(q?.id ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(q);
  }
  return merged;
}

/** Câu hỏi đang chờ của CHÍNH session này. */
export function questionsForSession(questions, sessionId) {
  const list = Array.isArray(questions) ? questions : [];
  const bare = String(sessionId ?? "").replace(/^ses_/, "");
  return list.filter((q) => {
    const sid = String(q?.sessionID ?? "").replace(/^ses_/, "");
    return Boolean(sid) && sid === bare;
  });
}

/** Chuẩn hoá 1 QuestionRequest thành view model cho UI trả lời. */
export function questionView(request) {
  const list = Array.isArray(request?.questions) ? request.questions : [];
  return {
    id: String(request?.id ?? ""),
    items: list.map((q) => ({
      question: String(q?.question ?? ""),
      multiple: Boolean(q?.multiple),
      custom: Boolean(q?.custom),
      options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({
        label: String(o?.label ?? ""),
        description: String(o?.description ?? ""),
      })),
    })),
  };
}

/** Body trả lời: answers = mảng, mỗi câu một mảng nhãn đã chọn (thứ tự câu). */
export function buildQuestionAnswers(selections) {
  return selections.map((labels) => (Array.isArray(labels) ? labels : [labels]).filter(Boolean));
}

// ---- Tool row: tiêu đề ngắn + tiền tố xem nhanh thay vì đổ JSON thô ----

const TOOL_VI = {
  bash: "Command",
  read: "Read file",
  write: "Ghi file",
  edit: "Edit file",
  patch: "Edit file",
  multiedit: "Edit file",
  grep: "Search in file",
  glob: "Find file",
  list: "List directory",
  webfetch: "Fetch page",
  websearch: "Web search",
  todowrite: "Todo list",
  question: "Ask you",
  skill: "Skill",
};

export function toolLabel(tool) {
  return TOOL_VI[tool] ?? tool ?? "tool";
}

function firstLine(value, max) {
  const line = String(value ?? "").split("\n")[0].trim();
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1)}…`;
}

function shortPath(value) {
  const raw = String(value ?? "").replace(/\\/g, "/");
  const parts = raw.split("/").filter(Boolean);
  return parts.length <= 2 ? raw : `…/${parts.slice(-2).join("/")}`;
}

/**
 * Tiêu đề một dòng cho hàng tool. `state.title` của engine là câu lệnh/bash
 * đầy đủ (rất dài) nên ưu tiên trường input đặc trưng trước, rồi mới tới title.
 */
export function toolTitle(part, max = 52) {
  const tool = part?.tool ?? "";
  const input = part?.state?.input ?? {};
  let raw = "";
  if (tool === "bash") raw = input.command ?? "";
  else if (["read", "write", "edit", "patch", "multiedit"].includes(tool)) raw = shortPath(input.filePath);
  else if (tool === "glob") raw = input.pattern ?? "";
  else if (tool === "grep") raw = input.pattern ?? input.query ?? "";
  else if (tool === "websearch") raw = input.query ?? "";
  else if (tool === "webfetch") raw = input.url ?? "";
  else if (tool === "list") raw = shortPath(input.path);
  if (!raw) raw = part?.state?.title ?? tool;
  return firstLine(raw, max);
}

/** View model cho một hàng tool đã gộp. */
/**
 * Ảnh của một tool part. Trong chat có HAI shape cùng chạy:
 *  - bản đã dịch (transcript refetch): toolStateV1 để sẵn `state.images`;
 *  - bản thô (đang stream): part v2 nguyên khối, ảnh nằm trong `state.content`.
 * Quét cả hai để ảnh hiện ngay khi agent vừa trả về, không phải chờ refetch.
 */
export function toolImages(state) {
  const pre = Array.isArray(state?.images)
    ? state.images.filter((i) => i && typeof i.uri === "string")
    : [];
  if (pre.length) return pre;
  return imageContentsV1(state?.content);
}

/** Videos of a tool part — same two shapes as toolImages. */
export function toolVideos(state) {
  const pre = Array.isArray(state?.videos)
    ? state.videos.filter((v) => v && typeof v.uri === "string")
    : [];
  if (pre.length) return pre;
  return videoContentsV1(state?.content);
}

export function toolRowView(part) {
  const state = part?.state ?? {};
  const status = String(state.status ?? "");
  const output = typeof state.output === "string" ? state.output : "";
  const preview = typeof state.metadata?.preview === "string" ? state.metadata.preview : "";
  const input = state.input && Object.keys(state.input).length ? state.input : null;
  return {
    tool: part?.tool ?? "",
    label: toolLabel(part?.tool),
    title: toolTitle(part),
    status,
    // Engine cắt output dài và đẩy vào metadata.preview — dùng cái đó khi
    // output rỗng, nếu không body fold sẽ trống với tool vừa chạy xong.
    body: output || preview,
    input,
    images: toolImages(state),
    videos: toolVideos(state),
  };
}

const STATUS_VI = {
  pending: "pending",
  running: "running",
  completed: "xong",
  error: "error",
};

export function toolStatusVi(status) {
  return STATUS_VI[status] ?? status;
}

/** Lọc slash command theo tên/mô tả (composer gõ "/"). */
export function filterCommands(commands, query, limit = 8) {
  const list = Array.isArray(commands) ? commands : [];
  const q = String(query ?? "").trim().replace(/^\//, "").toLowerCase();
  if (!q) return list.slice(0, limit);
  return list
    .filter((c) => `${c?.name ?? ""} ${c?.description ?? ""}`.toLowerCase().includes(q))
    .slice(0, limit);
}

// ---- Trạng thái chạy + thao tác xoá trên danh sách (sessions.jsx / home.jsx) ----
//
// Engine báo trạng thái qua `GET /opencode/session/status` → `{ [sid]: {type} }`.
// type CÓ NHIỀU GIÁ TRỊ, không chỉ "busy":
//   - engine v1: "idle" | "busy" | "retry" — apps/app/src/react-app/domains/
//     session/surface/session-admission-outcome.ts:59 và :sync/session-sync.ts:481.
//   - server adapter v2 rút về busy/idle — apps/server/src/opencode-v2-read-adapter.ts:46-50.
//   - desktop coi MỌI trạng thái trong danh sách dưới đây là "đang chạy" —
//     apps/app/src/react-app/domains/session/sidebar/utils.ts:24-30.
// Chỉ so `status === "busy"` thì phiên đang RETRY (agent thử lại, vẫn sẽ có tin
// mới) hiện chấm xanh "rảnh" và đếm sai số phiên đang chạy trên Home.

const BUSY_STATUS = new Set([
  "busy",
  "retry",
  "running",
  "streaming",
  "thinking",
  "responding",
  "compacting",
]);

/**
 * Phiên này đang chạy chưa. Nhận cả `{type}` (shape engine) lẫn chuỗi thô
 * (nếu chỗ gọi đã lấy sẵn `.type`).
 */
export function isSessionBusy(status) {
  const type = typeof status === "string" ? status : status?.type ?? "";
  return BUSY_STATUS.has(String(type).trim().toLowerCase());
}

/**
 * Bỏ một phiên khỏi danh sách — phần thuần của xoá kiểu lạc quan (xoá ngay
 * trên UI rồi mới gọi máy tính). Trả MẢNG MỚI để useState nhận ra đổi; id
 * rỗng là no-op vì lúc đó không xoá được phiên nào cụ thể.
 */
export function dropSessionById(list, id) {
  const rows = Array.isArray(list) ? list : [];
  const sid = String(id ?? "");
  if (!sid) return rows;
  return rows.filter((s) => String(s?.id ?? "") !== sid);
}

/**
 * Bỏ một phiên khỏi danh sách GỘP nhiều workspace của Home. Mỗi hàng ở đó là
 * `{ws, session}`, key phải là `${wsId}:${sid}` — cùng key với `statuses`.
 */
export function dropSessionItem(items, wsId, sessionId) {
  const rows = Array.isArray(items) ? items : [];
  const key = `${String(wsId ?? "")}:${String(sessionId ?? "")}`;
  return rows.filter((row) => `${String(row?.ws?.id ?? "")}:${String(row?.session?.id ?? "")}` !== key);
}

/** Xoá luôn trạng thái của phiên vừa bị xoá (nếu còn) — không để lại chấm cũ. */
export function dropStatusById(map, id) {
  const src = map && typeof map === "object" ? map : {};
  const key = String(id ?? "");
  if (!key || !(key in src)) return src;
  const next = { ...src };
  delete next[key];
  return next;
}

/**
 * Xoá kiểu lạc quan cho list page — invariant rủi nhất của màn danh sách,
 * từng sống song song ở home.jsx VÀ sessions.jsx (home tự comment "cùng ba
 * lỗi đã sửa ở sessions.jsx"): (1) chặn xoá hai lần trên cùng một dòng,
 * (2) mất dòng NGAY để người dùng đỡ bấm tiếp tưởng chưa xoá, (3) API hỏng
 * thì hoàn tác — nhưng CHỈ khi chưa có lượt load() nào về đè: so REF (bản
 * mới nhất) chứ không so state chụp lúc bấm, hoàn tác mù là đè mất danh sách
 * mới hơn. dropSessionById/dropSessionItem/dropStatusById là phần thuần bỏ
 * dòng; đây là phần sở hữu vòng đời (khoá in-flight + hoàn-tác-có-điều-kiện),
 * node --test được với ref giả.
 */
export function createOptimisticRemove() {
  const inFlight = new Set();
  return {
    /** false = key này đang có lượt xoá bay (vuốt hai lần bị chặn). */
    remove(key, entries, del, { onDone, onFail } = {}) {
      if (!key || inFlight.has(key)) return false;
      inFlight.add(key);
      (async () => {
        // Áp drop lạc quan cho MỖI list (sessions có HAI list: phiên + trạng
        // thái), nhớ cặp before/after của từng list để hoàn tác đúng cặp đó.
        const undos = entries.map(({ ref, drop, commit }) => {
          const before = ref.current;
          const after = drop(before);
          commit(after);
          return () => {
            if (ref.current === after) commit(before);
          };
        });
        try {
          await del();
          onDone?.();
        } catch (e) {
          for (const undo of undos) undo();
          onFail?.(e);
        } finally {
          inFlight.delete(key);
        }
      })();
      return true;
    },
  };
}

/**
 * Ghép feed Home: `groups` — mỗi workspace một mảng hàng `{ws, session}` —
 * thành một danh sách GỘP sort theo `time.updated` (mới nhất trên cùng) và
 * giữ 30 dòng; `statusResults` — mỗi lượt /session/status một entry
 * `{wsId, map}` — thành map key \`\${wsId}:\${sid}\` -> type. Thuần, test được.
 * Caller tự quyết có áp `statuses` hay không (lượt status hỏng thì GIỮ map cũ
 * — chấm "đang chạy" không tắt oan chỉ vì một lượt poll lỗi).
 */
export function mergeHomeFeed(groups, statusResults) {
  const merged = (Array.isArray(groups) ? groups : [])
    .flat()
    .sort((a, b) => (b?.session?.time?.updated ?? 0) - (a?.session?.time?.updated ?? 0));
  const statuses = {};
  for (const entry of Array.isArray(statusResults) ? statusResults : []) {
    if (!entry || typeof entry !== "object") continue;
    for (const [sid, info] of Object.entries(entry.map ?? {})) {
      statuses[`${String(entry.wsId ?? "")}:${sid}`] = info?.type;
    }
  }
  return { items: merged.slice(0, 30), statuses };
}

/** Chi phí phiên: engine trả `cost` (USD) — hiện "$0.0123" hoặc "—". */
export function formatCost(cost) {
  const n = Number(cost);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}
/**
 * Con trỏ hoàn tác còn ý nghĩa không, theo nghĩa: đã có TIN MỚI nối sau nó chưa.
 *
 * `applyRevertCursor` cắt từ đúng vị trí con trỏ trở đi. Tin vừa gửi luôn nối
 * ở CUỐI danh sách nên nằm ngoài lát cắt và biến mất khỏi màn hình — đúng cái
 * lỗi "sửa tin xong thì tin mới biến mất". Vì vậy sau khi tin mới đã vào lịch
 * sử, con trỏ phải được nhả.
 *
 * @returns true nếu nên bỏ con trỏ (đã gửi thành công sau lúc hoàn tác).
 */
export function shouldClearRevertCursor({ sentNewMessage, revertMessageId }) {
  return Boolean(sentNewMessage && revertMessageId);
}

/**
 * Đã trả lời đủ câu hỏi của agent chưa? Mỗi câu phải thoả MỘT trong hai:
 * đã chọn ít nhất một nhãn, hoặc (cho phép tự nhập) đã gõ chữ.
 *
 * Câu KHÔNG có lựa chọn nào mà chỉ có ô tự nhập vẫn phải trả lời được bằng
 * chữ — khoá nút vì "chưa chọn gì" là khoá vĩnh viện (lối thoát duy nhất còn
 * lại là bỏ qua, mà người dùng đã gõ rồi thì họ muốn gửi).
 */
export function questionAnswered(view, selections, custom) {
  const items = Array.isArray(view?.items) ? view.items : [];
  return items.every((item, i) => {
    const picked = Array.isArray(selections?.[i]) && selections[i].length > 0;
    const typed = Boolean(item.custom && String(custom?.[i] ?? "").trim());
    if (!item.options.length) return typed;
    return picked || typed;
  });
}
