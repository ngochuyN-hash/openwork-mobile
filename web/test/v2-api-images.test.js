// Image support in tool output: the v2 engine embeds pictures a tool read as
// {type:"file", uri:"data:image/...", mime:"image/..."} inside state.content.
// textOfContent keeps text only, so these used to be dropped and the mobile
// chat never drew them. These tests pin the extraction + both part shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { imageContentsV1, toolStateV1 } from "../src/lib/v2-api.js";
import { toolImages, toolRowView } from "../src/lib/session-ops.js";

// Real shape taken from a live v2 history DB (tool `read` returning a PNG).
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg";
const imageItem = { type: "file", uri: PNG, mime: "image/png" };

test("imageContentsV1: extracts data-URI images from tool content", () => {
  const out = imageContentsV1([{ type: "text", text: "here it is" }, imageItem]);
  assert.deepEqual(out, [{ mime: "image/png", uri: PNG }]);
});

test("imageContentsV1: keeps multiple images in order", () => {
  const second = { type: "file", uri: "data:image/jpeg;base64/abc", mime: "image/jpeg" };
  const out = imageContentsV1([imageItem, second]);
  assert.equal(out.length, 2);
  assert.equal(out[1].mime, "image/jpeg");
});

test("imageContentsV1: ignores non-image content", () => {
  const out = imageContentsV1([
    { type: "text", text: "note" },
    { type: "file", uri: "data:application/pdf;base64,zz", mime: "application/pdf" },
  ]);
  assert.deepEqual(out, []);
});

test("imageContentsV1: rejects unsafe uri schemes", () => {
  // uri goes straight into <img src>; anything that is not a data:image/ or
  // http(s) URL must be dropped.
  for (const bad of [
    { type: "file", uri: "javascript:alert(1)", mime: "image/png" },
    { type: "file", uri: "file:///etc/passwd", mime: "image/png" },
    { type: "file", uri: "data:text/html;base64,PHNjcmlwdD4=", mime: "image/png" },
    { type: "file", uri: "", mime: "image/png" },
  ]) {
    assert.deepEqual(imageContentsV1([bad]), [], `should reject ${bad.uri}`);
  }
});

test("imageContentsV1: allows https image URLs and falls back to `url`", () => {
  const out = imageContentsV1([
    { type: "file", uri: "https://example.com/a.png", mime: "image/png" },
    { type: "file", url: "http://example.com/b.png", mime: "image/png" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].uri, "https://example.com/a.png");
  assert.equal(out[1].uri, "http://example.com/b.png");
});

test("imageContentsV1: tolerates junk input", () => {
  assert.deepEqual(imageContentsV1(null), []);
  assert.deepEqual(imageContentsV1("nope"), []);
  assert.deepEqual(imageContentsV1([null, 3, {}]), []);
});

test("toolStateV1: completed keeps text output AND images", () => {
  const state = toolStateV1({
    status: "completed",
    input: { filePath: "shot.png" },
    content: [{ type: "text", text: "read shot.png" }, imageItem],
  });
  assert.equal(state.status, "completed");
  assert.equal(state.output, "read shot.png");
  assert.deepEqual(state.images, [{ mime: "image/png", uri: PNG }]);
});

test("toolStateV1: images survive in every status branch", () => {
  for (const status of ["streaming", "running", "error", "completed"]) {
    const state = toolStateV1({ status, content: [imageItem] });
    assert.equal(state.status, status === "streaming" ? "pending" : status);
    assert.deepEqual(state.images, [{ mime: "image/png", uri: PNG }], `status ${status}`);
  }
});

test("toolStateV1: text-only tool state gains an empty images list (no regression)", () => {
  const state = toolStateV1({ status: "completed", content: [{ type: "text", text: "ok" }] });
  assert.deepEqual(state.images, []);
  assert.equal(state.output, "ok");
});

test("toolImages: prefers the translated shape (state.images)", () => {
  const state = { images: [{ mime: "image/png", uri: PNG }], content: [{ type: "text", text: "x" }] };
  assert.deepEqual(toolImages(state), [{ mime: "image/png", uri: PNG }]);
});

test("toolImages: scans the raw v2 shape while streaming", () => {
  // Live stream upserts raw part snapshots: no `images`, pictures live in content.
  const state = { status: "running", content: [imageItem] };
  assert.deepEqual(toolImages(state), [{ mime: "image/png", uri: PNG }]);
});

test("toolImages: drops entries without a usable uri", () => {
  assert.deepEqual(toolImages({ images: [{ mime: "image/png" }, null] }), []);
});

test("toolRowView: exposes images for both shapes and stays empty otherwise", () => {
  const translated = toolRowView({
    tool: "read",
    state: toolStateV1({ status: "completed", content: [imageItem] }),
  });
  assert.deepEqual(translated.images, [{ mime: "image/png", uri: PNG }]);

  const raw = toolRowView({ tool: "read", state: { status: "running", content: [imageItem] } });
  assert.deepEqual(raw.images, [{ mime: "image/png", uri: PNG }]);

  const plain = toolRowView({ tool: "bash", state: { status: "completed", output: "done" } });
  assert.deepEqual(plain.images, []);
  assert.equal(plain.body, "done");
});

test("toolRowView: existing fields unchanged when images are present", () => {
  const v = toolRowView({
    tool: "read",
    state: toolStateV1({
      status: "completed",
      input: { filePath: "shot.png" },
      content: [{ type: "text", text: "read shot.png" }, imageItem],
      metadata: { preview: "p" },
    }),
  });
  assert.equal(v.tool, "read");
  assert.equal(v.status, "completed");
  assert.equal(v.body, "read shot.png");
  assert.deepEqual(v.input, { filePath: "shot.png" });
});
