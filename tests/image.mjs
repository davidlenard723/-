// 端到端测试：粘贴图片识别文字。用本地假服务器模拟接口，图片走真实的系统剪贴板。
// 运行：npm test（会和 e2e.mjs 依次运行）；单独运行：node build.mjs && node tests/image.mjs
import { _electron as electron } from "playwright";
import electronPath from "electron";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { planSlices } from "../src/renderer/image-input.js";

// 0. 图片尺寸：普通图片不切，长截图切段且首尾相接
{
  assert.deepEqual(planSlices(1200, 800), { width: 1200, height: 800, slices: [{ top: 0, height: 800 }] });
  const big = planSlices(3840, 2160);
  assert.deepEqual([big.width, big.height, big.slices.length], [2576, 1449, 1]);
  assert.equal(planSlices(300, 40).width, 600, "很小的图放大");
  for (const [w, h] of [[1080, 2400], [1080, 9000], [1440, 60000], [300, 5000], [10, 100000]]) {
    const p = planSlices(w, h);
    assert.ok(p.slices.length <= 12, `${w}×${h} 段数`);
    assert.equal(p.slices[0].top, 0);
    assert.equal(p.slices.at(-1).top + p.slices.at(-1).height, p.height, `${w}×${h} 应覆盖到底部`);
    p.slices.forEach((s, i) => {
      assert.ok(s.height > 0 && s.height <= 1500);
      if (i) assert.ok(s.top < p.slices[i - 1].top + p.slices[i - 1].height, "相邻两段应有重叠");
    });
  }
  console.log("✓ 图片缩放和长截图分段");
}

const OCR_TEXT = "Quarterly report\n\nRevenue grew 12% in 2026.";
const requests = [];
let mode = "ok"; // ok | hold | notext | blind | unsupported
let release = null;

const isOcr = (json) => JSON.stringify(json).includes("转录出来");
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const json = body ? JSON.parse(body) : {};
    const openai = req.url.includes("/chat/completions");
    if (!openai && !req.url.startsWith("/v1/messages")) return res.writeHead(404).end();
    const ocr = isOcr(json);
    requests.push({ ocr, openai, body: json });
    if (ocr && mode === "unsupported") {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "unknown variant `image_url`, expected `text`" } }));
    }
    const text = !ocr ? "这是处理结果。" : mode === "notext" ? "[无文字]" : mode === "blind" ? "[看不到图片]" : OCR_TEXT;
    const chunks = text.match(/[\s\S]{1,8}/g);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (e) => res.write(openai ? `data: ${JSON.stringify(e)}\n\n` : `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    const delta = (t) =>
      openai
        ? { id: "c", object: "chat.completion.chunk", created: 1, model: json.model, choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }
        : { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } };
    if (!openai) {
      send({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
      send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    }
    send(delta(chunks[0]));
    if (ocr && mode === "hold") await new Promise((r) => (release = r));
    for (const c of chunks.slice(1)) send(delta(c));
    if (openai) {
      send({ id: "c", object: "chat.completion.chunk", created: 1, model: json.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      res.write("data: [DONE]\n\n");
    } else {
      send({ type: "content_block_stop", index: 0 });
      send({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      send({ type: "message_stop" });
    }
    res.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const tmp = mkdtempSync(path.join(os.tmpdir(), "ai-sidebar-img-"));
writeFileSync(
  path.join(tmp, "settings.json"),
  JSON.stringify({
    provider: "anthropic-compatible",
    providers: { "anthropic-compatible": { baseURL: base, model: "claude-opus-5-5" }, "openai-compatible": { baseURL: `${base}/v1`, model: "gpt-test" } },
    apiKeys: { "anthropic-compatible": { plain: "sk-relay" }, "openai-compatible": { plain: "sk-oa" } },
  }),
);
const app = await electron.launch({ args: ["--no-sandbox", "."], env: { ...process.env, AI_SIDEBAR_USER_DATA: tmp } });
const writers = [];
let failed = false;
try {
  const page = await app.firstWindow();
  await page.waitForSelector("#view-main:not(.hidden)");
  for (let i = 0; i < 150; i++) {
    if (/剪贴板监听已就绪/.test(readFileSync(path.join(tmp, "logs", "main.log"), "utf8"))) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  // 用画布生成真实的 PNG 图片
  const makePng = async (file, w, h) => {
    const b64 = await page.evaluate(
      ([w, h]) => {
        const c = document.createElement("canvas");
        [c.width, c.height] = [w, h];
        const x = c.getContext("2d");
        x.fillStyle = "#fff";
        x.fillRect(0, 0, w, h);
        x.fillStyle = "#1d2030";
        x.font = "bold 40px sans-serif";
        x.fillText("Quarterly report", 40, 80);
        x.font = "28px sans-serif";
        for (let y = 150; y < h; y += 50) x.fillText("Revenue grew 12% in 2026.", 40, y);
        return c.toDataURL("image/png").split(",")[1];
      },
      [w, h],
    );
    writeFileSync(path.join(tmp, file), Buffer.from(b64, "base64"));
    return `image:${path.join(tmp, file)}`;
  };
  const copy = (arg) => {
    const w = spawn(electronPath, ["--no-sandbox", "tests/clip-writer", arg], { stdio: ["ignore", "pipe", "ignore"] });
    writers.push(w);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("clip-writer 超时")), 10000);
      w.stdout.on("data", (d) => String(d).includes("copied") && (clearTimeout(t), resolve()));
    });
  };
  // 真实粘贴：从系统剪贴板读取，和按 Ctrl + V 走同一条路径
  const paste = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste());
  const waitStatus = (re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector("#image-status").textContent), re.source, { timeout: 10000 });
  const waitReplies = (n) => page.waitForFunction((c) => document.querySelectorAll(".msg.assistant .meta").length === c, n, { timeout: 10000 });
  const waitValue = (v) => page.waitForFunction((t) => document.querySelector("#source").value === t, v, { timeout: 10000 });

  const normal = await makePng("shot.png", 900, 500);
  const long = await makePng("long.png", 1080, 6000);

  // 1. 没有点任何输入框，直接粘贴图片 → 显示缩略图，识别出的文字进入复制内容框
  await copy(normal);
  await page.evaluate(() => document.activeElement.blur());
  await paste();
  await waitStatus(/已识别出文字/);
  assert.equal(await page.inputValue("#source"), OCR_TEXT);
  assert.match(await page.textContent("#clip-label"), /图片文字 .* 7 字/);
  assert.ok(await page.evaluate(() => document.querySelector("#image-thumb").naturalWidth > 0), "缩略图应能显示");
  assert.equal(requests.length, 1);
  const content = requests[0].body.messages[0].content;
  assert.deepEqual(content.map((b) => b.type), ["image", "text"]);
  const png = Buffer.from(content[0].source.data, "base64");
  assert.equal(content[0].source.media_type, "image/png");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [900, 500], "图片应按原尺寸发送");
  console.log("✓ 粘贴图片后自动识别，文字进入复制内容框");

  // 2. 可以先修改，再翻译；识别过程不进入对话历史；历史里保存文字、不保存图片
  await page.fill("#source", `${OCR_TEXT} Edited`);
  await page.click('[data-action="translate"]');
  await waitReplies(1);
  assert.equal(requests.at(-1).body.messages.length, 1);
  assert.match(requests.at(-1).body.messages[0].content, /翻译成[\s\S]*Revenue grew 12% in 2026\. Edited/);
  const history = readFileSync(path.join(tmp, "history.json"), "utf8");
  assert.match(history, /Revenue grew/);
  assert.doesNotMatch(history, /base64|iVBOR/);
  if (process.env.SCREENSHOT_IMAGE) await page.screenshot({ path: process.env.SCREENSHOT_IMAGE });
  console.log("✓ 识别出的文字可以修改后翻译，历史只保存文字");

  // 3. 识别还没完成就点「总结」：完成后自动继续
  mode = "hold";
  await page.click("body", { position: { x: 5, y: 300 } });
  await paste();
  await page.waitForFunction(() => document.querySelector("#source").value.length > 0);
  assert.ok(await page.evaluate(() => document.querySelector("#source").readOnly));
  await page.click('[data-action="summarize"]');
  await waitStatus(/完成后自动总结/);
  assert.equal(requests.filter((r) => !r.ocr).length, 1, "识别完成前不应发送总结");
  if (process.env.SCREENSHOT_READING) await page.screenshot({ path: process.env.SCREENSHOT_READING });
  release();
  await waitReplies(2);
  assert.match(requests.at(-1).body.messages[0].content, /总结[\s\S]*Revenue grew/);
  assert.equal(await page.evaluate(() => document.querySelector("#source").readOnly), false);
  console.log("✓ 识别中点「总结」，完成后自动继续");

  // 4. 在输入框里粘贴并立刻提问：带着图片里的文字一起发送
  await page.click("#followup");
  await paste();
  await page.waitForFunction(() => document.querySelector("#image-card").classList.contains("reading"));
  await page.fill("#followup", "增长了多少？");
  await page.press("#followup", "Enter");
  await waitStatus(/完成后自动发送/);
  while (!release) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  release();
  await waitReplies(3);
  assert.match(requests.at(-1).body.messages.at(-1).content, /<material>\nQuarterly report[\s\S]*<\/material>\n\n增长了多少？$/);
  assert.equal(await page.inputValue("#followup"), "");
  console.log("✓ 在输入框里粘贴图片可以直接针对图片提问");

  // 5. 识别中移除图片、或复制了新的文字：旧结果不会再冒出来
  await page.click("#output", { position: { x: 5, y: 5 } });
  release = null;
  await paste();
  while (!release) await new Promise((r) => setTimeout(r, 50));
  await page.click("#btn-image-clear");
  release();
  await page.waitForTimeout(400);
  assert.ok(await page.locator("#image-card").isHidden());
  assert.equal(await page.inputValue("#source"), "");
  release = null;
  await paste();
  while (!release) await new Promise((r) => setTimeout(r, 50));
  await copy("New text copied");
  await waitValue("New text copied");
  release();
  await page.waitForTimeout(400);
  assert.equal(await page.inputValue("#source"), "New text copied");
  assert.ok(await page.locator("#image-card").isHidden());
  assert.equal(await page.evaluate(() => document.querySelector("#source").readOnly), false);
  mode = "ok";
  console.log("✓ 识别中移除图片或复制新文字，都能正确取消");

  // 6. 粘贴文字不受影响
  await page.fill("#source", "");
  await page.click("#source");
  await paste();
  await waitValue("New text copied");
  assert.ok(await page.locator("#image-card").isHidden());
  console.log("✓ 粘贴文字和以前一样");

  // 7. 长截图分段发送
  await copy(long);
  await paste();
  await waitStatus(/已识别出文字/);
  const parts = requests.at(-1).body.messages[0].content;
  assert.equal(parts.filter((b) => b.type === "image").length, 5);
  assert.match(parts.at(-1).text, /这 5 张图是同一张长截图/);
  console.log("✓ 长截图分段识别");

  // 8. 没有文字、模型看不到图片、接口不支持图片：给出提示，可以重试
  for (const [m, re] of [["notext", /没有识别到文字/], ["blind", /看不到图片.*换一个支持图片的模型/], ["unsupported", /可能不支持图片/]]) {
    mode = m;
    await page.evaluate(() => document.activeElement.blur());
    await paste();
    await waitStatus(re);
    assert.equal(await page.inputValue("#source"), "");
    assert.ok(await page.locator("#btn-image-retry").isVisible());
  }
  if (process.env.SCREENSHOT_FAILED) await page.screenshot({ path: process.env.SCREENSHOT_FAILED });
  mode = "ok";
  await page.click("#btn-image-retry");
  await waitStatus(/已识别出文字/);
  console.log("✓ 识别失败时有明确提示，可以重试");

  // 9. 快捷键：剪贴板里是图片时先识别再翻译
  const before = await page.locator(".msg.assistant .meta").count();
  await copy(normal);
  // 重新注册快捷键时截下处理函数，直接调用它，等同于按下快捷键（测试环境里没法模拟全局按键）
  await app.evaluate(({ globalShortcut }) => {
    globalThis.__shortcuts = {};
    globalShortcut.register = (acc, fn) => ((globalThis.__shortcuts[acc] = fn), true);
  });
  await page.evaluate(() => window.sidebar.saveSettings({ shortcuts: { translate: "Alt+Shift+T" } }));
  await app.evaluate(() => globalThis.__shortcuts["Alt+Shift+T"]());
  await waitReplies(before + 1);
  assert.match(requests.at(-1).body.messages[0].content, /翻译成[\s\S]*Revenue grew/);
  console.log("✓ 快捷键可以直接翻译剪贴板里的图片");

  // 10. OpenAI 兼容接口：图片用 image_url 发送
  await page.evaluate(() => window.sidebar.saveSettings({ provider: "openai-compatible" }));
  await page.evaluate(() => document.activeElement.blur());
  await paste();
  await waitStatus(/已识别出文字/);
  const oa = requests.at(-1);
  assert.ok(oa.openai);
  assert.match(oa.body.messages[1].content[0].image_url.url, /^data:image\/png;base64,/);
  assert.equal(oa.body.messages[1].content.at(-1).type, "text");
  assert.equal(await page.inputValue("#source"), OCR_TEXT);
  console.log("✓ OpenAI 兼容接口也能识别图片");
} catch (err) {
  failed = true;
  console.error("❌ 图片测试失败：", err);
  const page = app.windows()[0];
  if (page) console.error("界面：", await page.innerText("#clip-card").catch(() => ""));
  console.error("请求：", requests.map((r) => (r.ocr ? "识别" : "对话")).join(" "));
} finally {
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
}
for (const w of writers) w.kill();
server.close();
if (!failed) console.log("\n图片测试全部通过 ✅");
process.exit(failed ? 1 : 0);
