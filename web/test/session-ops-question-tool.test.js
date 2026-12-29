// Tool `question` đang chờ phải được nhận diện trong transcript và ghép với
// form đang chờ để vẽ thẻ trả lời inline (ảnh báo lỗi: chỉ thấy JSON thô).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isPendingQuestionTool,
  toolQuestionView,
  matchQuestionForms,
  inlineQuestionFormIds,
  mergeQuestionLists,
  questionAnswered,
} from "../src/lib/session-ops.js";

const toolPart = (over = {}) => ({
  type: "tool",
  tool: "question",
  id: "call_1",
  state: {
    status: "running",
    input: {
      questions: [
        {
          header: "Rendering",
          question: "Should we render?",
          options: [{ label: "Yes" }, { label: "No" }],
          multiSelect: false,
        },
      ],
    },
    ...over,
  },
});

test("isPendingQuestionTool: chỉ tool question đang chạy và có câu hỏi", () => {
  assert.equal(isPendingQuestionTool(toolPart()), true);
  assert.equal(isPendingQuestionTool({ ...toolPart(), tool: "bash" }), false);
  assert.equal(isPendingQuestionTool(toolPart({ status: "completed" })), false);
  assert.equal(isPendingQuestionTool(toolPart({ output: "done" })), false);
  assert.equal(
    isPendingQuestionTool({ type: "tool", tool: "question", state: { status: "running", input: {} } }),
    false
  );
  assert.equal(isPendingQuestionTool(null), false);
});

test("toolQuestionView: multiSelect -> multiple, thiếu custom thì cho gõ", () => {
  const view = toolQuestionView(toolPart());
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].question, "Should we render?");
  assert.equal(view.items[0].multiple, false);
  assert.equal(view.items[0].custom, true);
  assert.deepEqual(
    view.items[0].options.map((o) => o.label),
    ["Yes", "No"]
  );
  // Trả lời được bằng QuestionCard cũ (chọn 1 nhãn là đủ).
  assert.equal(questionAnswered(view, [["Yes"]], [""]), true);
  assert.equal(questionAnswered(view, [[]], [""]), false);
});

const form = (id) => ({ id, sessionID: "ses_abc", form: { id }, questions: [] });

test("matchQuestionForms: ghép 1-1 theo thứ tự, form thừa ở lại đầu trang", () => {
  const messages = [
    { info: { id: "msg_1" }, parts: [{ type: "text", text: "hi" }] },
    { info: { id: "msg_2" }, parts: [toolPart(), { type: "text", text: "x" }] },
  ];
  const matches = matchQuestionForms(messages, [form("frm_1"), form("frm_2")]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].form.id, "frm_1");
  // Form đã vẽ inline thì đầu trang bỏ qua.
  assert.deepEqual([...inlineQuestionFormIds(matches)], ["frm_1"]);
});

test("matchQuestionForms: chưa có form thì vẫn đánh dấu để hiện chỉ-đọc", () => {
  const messages = [{ info: { id: "msg_1" }, parts: [toolPart()] }];
  const matches = matchQuestionForms(messages, []);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].form, null);
  assert.deepEqual([...inlineQuestionFormIds(matches)], []);
});

test("mergeQuestionLists: cả hai rớt thì giữ thẻ cũ, một bên rớt thì lấy bên còn", () => {
  assert.equal(mergeQuestionLists(null, null), null);
  const a = [{ id: "frm_1" }];
  const b = [{ id: "frm_1" }, { id: "frm_2" }];
  assert.deepEqual(mergeQuestionLists(a, null), a);
  assert.deepEqual(mergeQuestionLists(null, b), b);
  // Dedupe theo id, form riêng của phiên thắng khi trùng.
  const mine = [{ id: "frm_1", mine: true }];
  assert.deepEqual(mergeQuestionLists(mine, b), [{ id: "frm_1", mine: true }, { id: "frm_2" }]);
  assert.deepEqual(mergeQuestionLists([], []), []);
});

test("webBuildId: rút mã bundle từ import.meta.url", async () => {
  const { webBuildId } = await import("../src/lib/format.js");
  assert.equal(webBuildId("https://your-worker.workers.dev/assets/index-oqG9HHlG.js"), "oqG9HHlG");
  assert.equal(webBuildId(""), "");
  assert.equal(webBuildId(null), "");
});
