// Video support in tool output. Nothing in the current v2 history embeds video
// (full scan: only image/png, image/jpeg, application/pdf appear), so these
// tests pin the forward-looking pipeline: the day the engine sends a
// {type:"file", uri, mime:"video/mp4"} item, the chat renders a <video>.
import { test } from "node:test";
import assert from "node:assert/strict";
import { videoContentsV1, toolStateV1, VIDEO_DATA_URI_MAX_CHARS } from "../src/lib/v2-api.js";
import { toolVideos, toolRowView } from "../src/lib/session-ops.js";

const MP4 = "data:video/mp4;base64,AAAAIGZ0eXBpc29t";
const videoItem = { type: "file", uri: MP4, mime: "video/mp4" };

test("videoContentsV1: extracts video data URIs", () => {
  const out = videoContentsV1([{ type: "text", text: "clip" }, videoItem]);
  assert.deepEqual(out, [{ mime: "video/mp4", uri: MP4 }]);
});

test("videoContentsV1: does not pick up images", () => {
  const out = videoContentsV1([{ type: "file", uri: "data:image/png;base64,AAA", mime: "image/png" }]);
  assert.deepEqual(out, []);
});

test("videoContentsV1: rejects unsafe schemes and junk", () => {
  for (const bad of [
    { type: "file", uri: "javascript:alert(1)", mime: "video/mp4" },
    { type: "file", uri: "file:///movie.mp4", mime: "video/mp4" },
    { type: "file", uri: "", mime: "video/mp4" },
    { type: "file", uri: "data:video/mp4;base64,AAA", mime: "application/pdf" },
  ]) {
    assert.deepEqual(videoContentsV1([bad]), [], `should reject ${bad.uri} ${bad.mime}`);
  }
  assert.deepEqual(videoContentsV1(null), []);
  assert.deepEqual(videoContentsV1([null, 7]), []);
});

test("videoContentsV1: allows http(s) sources", () => {
  const out = videoContentsV1([
    { type: "file", uri: "https://example.com/a.mp4", mime: "video/mp4" },
    { type: "file", url: "http://example.com/b.webm", mime: "video/webm" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].mime, "video/mp4");
  assert.equal(out[1].mime, "video/webm");
});

test("videoContentsV1: caps oversized data URIs but never caps streamed ones", () => {
  assert.equal(VIDEO_DATA_URI_MAX_CHARS, 64 * 1024 * 1024);
  // Small threshold keeps the test cheap; the real constant is asserted above.
  const big = { type: "file", uri: `data:video/mp4;base64,${"A".repeat(200)}`, mime: "video/mp4" };
  const streamed = { type: "file", uri: `https://example.com/${"a".repeat(200)}.mp4`, mime: "video/mp4" };
  assert.deepEqual(videoContentsV1([big], 100), []);
  assert.equal(videoContentsV1([streamed], 100).length, 1);
  assert.equal(videoContentsV1([big]).length, 1); // under the real cap
});

test("toolStateV1: videos survive in every status branch", () => {
  for (const status of ["streaming", "running", "error", "completed"]) {
    const state = toolStateV1({ status, content: [videoItem] });
    assert.deepEqual(state.videos, [{ mime: "video/mp4", uri: MP4 }], `status ${status}`);
  }
});

test("toolStateV1: images and videos coexist, text-only stays empty", () => {
  const both = toolStateV1({
    status: "completed",
    content: [
      { type: "text", text: "see" },
      { type: "file", uri: "data:image/png;base64,AAA", mime: "image/png" },
      videoItem,
    ],
  });
  assert.equal(both.images.length, 1);
  assert.equal(both.videos.length, 1);

  const plain = toolStateV1({ status: "completed", content: [{ type: "text", text: "ok" }] });
  assert.deepEqual(plain.videos, []);
  assert.deepEqual(plain.images, []);
});

test("toolVideos: prefers the translated shape, scans the raw one", () => {
  assert.deepEqual(toolVideos({ videos: [{ mime: "video/mp4", uri: MP4 }] }), [
    { mime: "video/mp4", uri: MP4 },
  ]);
  assert.deepEqual(toolVideos({ status: "running", content: [videoItem] }), [
    { mime: "video/mp4", uri: MP4 },
  ]);
  assert.deepEqual(toolVideos({ videos: [{ mime: "video/mp4" }, null] }), []);
  assert.deepEqual(toolVideos(undefined), []);
});

test("toolRowView: exposes images and videos together", () => {
  const v = toolRowView({
    tool: "read",
    state: toolStateV1({
      status: "completed",
      content: [
        { type: "text", text: "clip" },
        { type: "file", uri: "data:image/png;base64,AAA", mime: "image/png" },
        videoItem,
      ],
    }),
  });
  assert.equal(v.images.length, 1);
  assert.equal(v.videos.length, 1);
  assert.equal(v.body, "clip");

  const none = toolRowView({ tool: "bash", state: { status: "completed", output: "done" } });
  assert.deepEqual(none.videos, []);
  assert.deepEqual(none.images, []);
});
