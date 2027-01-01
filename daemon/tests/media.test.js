// Tests for daemon/media.js.
//
// These do NOT call a real provider. Generating a picture costs the owner
// money and a video costs dollars per clip, so what is asserted here is
// everything that can be wrong without spending any: the request the office
// builds, the way it falls from one provider to the next, whether a failure
// says something useful, and the video poll's state machine.
//
// The provider calls go through https, so the tests swap https.request for a
// recorder. That is the seam the module actually uses.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const { EventEmitter } = require("node:events");

const M = require("../media");

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "bagidea-media-"));

// A fake https.request: records what was asked for, replies with a queued answer.
let sent = [];
let replies = [];
const realRequest = https.request;

function fakeHttps() {
  https.request = (opts, cb) => {
    const rec = { opts, body: "" };
    sent.push(rec);
    const req = new EventEmitter();
    req.write = (b) => { rec.body += b; };
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = () => {
      const next = replies.shift() || { status: 200, body: "{}" };
      setImmediate(() => {
        if (next.lost) return req.emit("error", new Error(next.lost));
        const res = new EventEmitter();
        res.statusCode = next.status;
        cb(res);
        res.emit("data", Buffer.isBuffer(next.body) ? next.body : Buffer.from(String(next.body)));
        if (next.cut) return res.emit("error", new Error(next.cut));
        res.emit("end");
      });
    };
    return req;
  };
}
test.before(fakeHttps);
test.after(() => { https.request = realRequest; });
const reset = () => { sent = []; replies = []; };

const pngB64 = Buffer.from("fake-png-bytes").toString("base64");

// ── image ──────────────────────────────────────────────────────────────
test("image: OpenAI is asked first when its key is present", async () => {
  reset();
  replies = [{ status: 200, body: JSON.stringify({ data: [{ b64_json: pngB64 }] }) }];
  const out = await M.image("a cat", { keys: { OPENAI_API_KEY: "k" }, uploads: tmpDir() });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].opts.host, "api.openai.com");
  assert.match(out.url, /^\/uploads\/gen_.*\.png$/);
  assert.strictEqual(fs.readFileSync(out.path, "utf8"), "fake-png-bytes");
});

test("image: falls through to Gemini when OpenAI errors", async () => {
  reset();
  replies = [
    { status: 400, body: JSON.stringify({ error: { message: "billing hard limit reached" } }) },
    { status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: pngB64 } }] } }] }) },
  ];
  const out = await M.image("a cat", { keys: { OPENAI_API_KEY: "k", GEMINI_API_KEY: "g" }, uploads: tmpDir() });
  assert.strictEqual(sent.length, 2);
  assert.match(sent[1].opts.host, /googleapis/);
  assert.ok(out.path);
});

test("image: when everything fails, the message says what each provider said", async () => {
  // "failed" is not something anyone can act on. The reason each provider gave
  // is.
  reset();
  replies = [
    { status: 400, body: JSON.stringify({ error: { message: "billing hard limit reached" } }) },
    { status: 429, body: JSON.stringify({ error: { message: "quota exceeded" } }) },
  ];
  await assert.rejects(
    () => M.image("a cat", { keys: { OPENAI_API_KEY: "k", GEMINI_API_KEY: "g" }, uploads: tmpDir() }),
    (e) => /billing hard limit/.test(e.message) && /quota exceeded/.test(e.message));
});

test("image: with no keys at all it names the keys it needs", async () => {
  reset();
  await assert.rejects(() => M.image("a cat", { keys: {}, uploads: tmpDir() }),
    /no OPENAI_API_KEY.*no GEMINI_API_KEY/s);
});

test("image: an empty prompt is refused before any request is made", async () => {
  reset();
  await assert.rejects(() => M.image("", { keys: { OPENAI_API_KEY: "k" }, uploads: tmpDir() }), /no prompt/);
  assert.strictEqual(sent.length, 0, "a request was made for an empty prompt");
});

// ── edit ───────────────────────────────────────────────────────────────
test("edit: sends the picture inline, with the instruction after it", async () => {
  reset();
  const dir = tmpDir();
  const src = path.join(dir, "in.png");
  fs.writeFileSync(src, "original-bytes");
  replies = [{ status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: pngB64 } }] } }] }) }];
  const out = await M.edit(src, "make the sky darker", { keys: { GEMINI_API_KEY: "g" }, uploads: dir });
  const body = JSON.parse(sent[0].body);
  const parts = body.contents[0].parts;
  assert.ok(parts[0].inlineData, "the image is not the first part");
  assert.strictEqual(Buffer.from(parts[0].inlineData.data, "base64").toString(), "original-bytes");
  assert.strictEqual(parts[1].text, "make the sky darker");
  assert.notStrictEqual(out.path, src, "the edit overwrote the original");
  assert.strictEqual(fs.readFileSync(src, "utf8"), "original-bytes", "the original was modified");
});

test("edit: the mime type follows the file, not a guess", async () => {
  reset();
  const dir = tmpDir();
  const src = path.join(dir, "in.jpg");
  fs.writeFileSync(src, "jpeg-bytes");
  replies = [{ status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: pngB64 } }] } }] }) }];
  await M.edit(src, "brighter", { keys: { GEMINI_API_KEY: "g" }, uploads: dir });
  assert.strictEqual(JSON.parse(sent[0].body).contents[0].parts[0].inlineData.mimeType, "image/jpeg");
});

test("edit: a missing file says which file", async () => {
  reset();
  await assert.rejects(() => M.edit("C:/nope/missing.png", "x",
    { keys: { GEMINI_API_KEY: "g" }, uploads: tmpDir() }), /cannot read .*missing\.png/);
});

// ── video ──────────────────────────────────────────────────────────────
// What GET /v1beta/interactions/<id> answers once the clip is there.
const finished = (content) => JSON.stringify({ id: "v1_abc", status: "completed", steps: [
  { type: "user_input", content: [{ type: "text", text: "a lobster walking" }] },
  { type: "model_output", content: [content] },
] });
const mp4B64 = Buffer.from("mp4-bytes").toString("base64");

test("video: the request carries the prompt, the aspect ratio and the length that is priced", async () => {
  reset();
  replies = [{ status: 200, body: JSON.stringify({ id: "v1_abc", status: "in_progress" }) }];
  const started = await M.videoStart("a lobster walking", { keys: { GEMINI_API_KEY: "g" } }, { aspectRatio: "9:16" });
  assert.strictEqual(started.op, "interactions/v1_abc");
  assert.match(sent[0].opts.path, /^\/v1beta\/interactions\?/);
  const body = JSON.parse(sent[0].body);
  assert.deepStrictEqual(body.input, [{ type: "text", text: "a lobster walking" }]);
  assert.deepStrictEqual(body.response_format, { type: "video", aspect_ratio: "9:16", duration: "10s" });
  assert.strictEqual(body.background, true, "the request would be held open for the whole generation");
});

test("video: the model is not one Google has shut down", async () => {
  // Every Veo model in the Gemini API is: 3.0 on 30 June 2026, 3.1 on 22 October.
  reset();
  replies = [{ status: 200, body: JSON.stringify({ id: "v1_abc", status: "in_progress" }) }];
  await M.videoStart("x", { keys: { GEMINI_API_KEY: "g" } });
  assert.doesNotMatch(sent[0].opts.path + sent[0].body, /veo-/);
});

test("video: an image becomes the first frame", async () => {
  reset();
  const dir = tmpDir();
  const src = path.join(dir, "first.png");
  fs.writeFileSync(src, "frame-bytes");
  replies = [{ status: 200, body: JSON.stringify({ id: "v1_abc", status: "in_progress" }) }];
  await M.videoStart("pan left", { keys: { GEMINI_API_KEY: "g" } }, { image: src });
  const body = JSON.parse(sent[0].body);
  assert.strictEqual(Buffer.from(body.input[0].data, "base64").toString(), "frame-bytes");
  assert.strictEqual(body.input[0].mime_type, "image/png");
  assert.strictEqual(body.input[1].text, "pan left");
  // Without it the model decides from the prompt what the picture is for.
  assert.strictEqual(body.generation_config.video_config.task, "image_to_video");
});

test("video: a rejected request surfaces the API's own words", async () => {
  reset();
  replies = [{ status: 403, body: JSON.stringify({ error: { message: "Veo is not enabled for this project" } }) }];
  await assert.rejects(() => M.videoStart("x", { keys: { GEMINI_API_KEY: "g" } }),
    /Veo is not enabled/);
});

test("video: without a key it says which key, before spending anything", async () => {
  reset();
  await assert.rejects(() => M.videoStart("x", { keys: {} }), /GEMINI_API_KEY/);
  assert.strictEqual(sent.length, 0);
});

test("video: an unfinished operation reports not-done rather than failing", async () => {
  reset();
  replies = ["queued", "in_progress"].map((status) => ({ status: 200, body: JSON.stringify({ id: "v1_abc", status }) }));
  for (let i = 0; i < 2; i++)
    assert.deepStrictEqual(await M.videoPoll("interactions/v1_abc", { keys: { GEMINI_API_KEY: "g" } }), { done: false });
  assert.strictEqual(sent[0].opts.path, "/v1beta/interactions/v1_abc?key=g");
});

test("video: a finished operation writes the file and counts the cost once", async () => {
  reset();
  const costs = [];
  replies = [{ status: 200, body: finished({ type: "video", mime_type: "video/mp4", data: mp4B64 }) }];
  const out = await M.videoPoll("interactions/v1_abc", { keys: { GEMINI_API_KEY: "g" }, uploads: tmpDir(),
    onCost: (...c) => costs.push(c) });
  assert.strictEqual(out.done, true);
  assert.match(out.url, /\.mp4$/);
  assert.strictEqual(fs.readFileSync(out.path, "utf8"), "mp4-bytes");
  assert.deepStrictEqual(costs, [["gemini", "video"]]);
});

test("video: a file that comes as an address is downloaded with the key, and asked for again when that fails", async () => {
  reset();
  const byAddress = finished({ type: "video", mime_type: "video/mp4",
    uri: "https://generativelanguage.googleapis.com/v1beta/files/x:download?alt=media" });
  replies = [
    { status: 200, body: byAddress }, { status: 503, body: "" },
    { status: 200, body: byAddress }, { status: 200, body: Buffer.from("mp4-bytes") },
  ];
  const ctx = { keys: { GEMINI_API_KEY: "g" }, uploads: tmpDir() };
  const first = await M.videoPoll("interactions/v1_abc", ctx);
  assert.strictEqual(first.done, false);
  assert.match(first.why, /download the video \(503\)/);
  const out = await M.videoPoll("interactions/v1_abc", ctx);
  assert.strictEqual(fs.readFileSync(out.path, "utf8"), "mp4-bytes");
  assert.strictEqual(sent[3].opts.path, "/v1beta/files/x:download?alt=media&key=g", "the download did not carry the key");
  // A lost connection is asked again too. A file that is gone is not: the Studio would wait for ever.
  replies = [{ status: 200, body: byAddress }, { lost: "socket hang up" }, { status: 200, body: byAddress }, { status: 404, body: "" }];
  assert.match((await M.videoPoll("interactions/v1_abc", ctx)).why, /download the video \(socket hang up\)/);
  await assert.rejects(() => M.videoPoll("interactions/v1_abc", ctx), /download the video \(404\)/);
});

test("video: a poll that does not get through never ends the job", async () => {
  // The caller holds the only copy of the operation name and drops it on an
  // error, so a blip here would cost a clip that is already paid for.
  const ctx = { keys: { GEMINI_API_KEY: "g" }, uploads: tmpDir() };
  for (const [blip, why] of [
    [{ status: 503, body: JSON.stringify({ error: { message: "the service is overloaded" } }) }, /overloaded/],
    [{ status: 429, body: JSON.stringify({ error: { message: "slow down" } }) }, /slow down/],
    [{ status: 502, body: "<html>Bad Gateway</html>" }, /502/],
    [{ lost: "socket hang up" }, /socket hang up/],
    [{ status: 200, body: '{"id":"v1_abc","sta', cut: "aborted" }, /aborted/],
  ]) {
    reset();
    replies = [blip, { status: 200, body: finished({ type: "video", data: mp4B64 }) }];
    const st = await M.videoPoll("interactions/v1_abc", ctx);
    assert.strictEqual(st.done, false);
    assert.match(st.why, why);
    assert.strictEqual((await M.videoPoll("interactions/v1_abc", ctx)).done, true);
  }
});

test("video: 'done' with no video in it is an error, not a silent success", async () => {
  reset();
  replies = [
    { status: 200, body: finished({ type: "text", text: "blocked by the safety filter" }) },
    { status: 200, body: JSON.stringify({ id: "v1_abc", status: "failed", errors: [{ message: "quota exceeded" }] }) },
  ];
  const ctx = { keys: { GEMINI_API_KEY: "g" }, uploads: tmpDir() };
  await assert.rejects(() => M.videoPoll("interactions/v1_abc", ctx), /finished without a video.*blocked/s);
  await assert.rejects(() => M.videoPoll("interactions/v1_abc", ctx), /finished without a video.*quota exceeded/s);
});

test("video: an operation that errored reports the reason", async () => {
  reset();
  replies = [{ status: 404, body: JSON.stringify({ error: { message: "no such interaction" } }) },
    { status: 403, body: "<html>Forbidden</html>" }];
  await assert.rejects(() => M.videoPoll("interactions/nope", { keys: { GEMINI_API_KEY: "g" } }), /no such interaction/);
  await assert.rejects(() => M.videoPoll("interactions/nope", { keys: { GEMINI_API_KEY: "g" } }), /\(403\)/);
});

test("video: the waiting form gives up with a message that says it may still finish", async () => {
  reset();
  replies = Array(9).fill({ status: 200, body: JSON.stringify({ id: "v1_abc", status: "in_progress" }) });
  await assert.rejects(
    () => M.video("x", { keys: { GEMINI_API_KEY: "g" }, uploads: tmpDir() }, { pollMs: 5, maxMs: 10 }),
    /still generating.*may still finish/s);
});

test("saveFile: two files made in the same millisecond do not collide", () => {
  const dir = tmpDir();
  const a = M.saveFile(dir, ".png", Buffer.from("a"));
  const b = M.saveFile(dir, ".png", Buffer.from("b"));
  assert.notStrictEqual(a.path, b.path);
  assert.strictEqual(fs.readFileSync(a.path, "utf8"), "a");
  assert.strictEqual(fs.readFileSync(b.path, "utf8"), "b");
});
