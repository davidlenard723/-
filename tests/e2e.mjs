// 端到端测试：启动真实的 Electron 应用，用本地假服务器模拟 Claude API（不花钱、不需要真 key）。
// 运行：npm test（Linux 无桌面环境时用 xvfb-run npm test）
import { _electron as electron } from "playwright";
import electronPath from "electron";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { countText } from "../src/renderer/count.js";
import { fitThinking, thinkingLevels, thinkingParams } from "../src/shared/thinking.js";

// 0. 字数统计：和 Word 的“字数”同一口径
for (const [text, words] of [
  ["", 0],
  [" \r\n\t\u3000", 0],
  ["Sensitivity analyses\r\nAssociations with prevalent CLMM", 6],
  ["(95% CI, 0.960–1.113, P = 0.379)", 6],
  ["either FPG or HDL-C (Tables S19–S20).", 6],
  ["don’t “quote” this", 3],
  ["你好，世界。", 6],
  ["使用 Word 软件。", 6],
  ["使用Word软件", 5],
  ["他说：“好”……", 8],
  ["共 240 个字", 4],
  ["𠮷野家", 3],
]) {
  assert.equal(countText(text).words, words, `字数统计：${JSON.stringify(text)}`);
}
assert.equal(countText("a b\n𠮷。").chars, 6);
console.log("✓ 字数统计：英文按单词、中文按字");

// 0b. 思考等级：每个模型可选的等级，以及换算出的请求参数
for (const [type, model, levels] of [
  ["anthropic", "claude-opus-5-5", "low medium high xhigh max"],
  ["anthropic", "anthropic/claude-opus-4.7", "low medium high xhigh max"],
  ["anthropic", "claude-sonnet-4-6", "low medium high max"],
  ["anthropic", "claude-sonnet-4-5-20250929", "low medium high"],
  ["anthropic", "claude-opus-4-20250514", "low medium high"],
  ["anthropic", "claude-3-7-sonnet-20250219", "low medium high"],
  ["anthropic", "claude-3-5-sonnet-20241022", ""],
  ["openai", "gpt-4o", ""],
  ["openai", "gpt-5", "low medium high"],
  ["openai", "gpt-5.4", "low medium high xhigh"],
  ["openai", "deepseek-reasoner", "low high max"],
  ["openai", "", ""],
]) {
  assert.equal(thinkingLevels(type, model).join(" "), levels, `思考等级：${model}`);
}
assert.equal(fitThinking("max", "anthropic", "claude-haiku-4-5"), "high", "不支持的等级应降到最接近的一档");
assert.equal(fitThinking("high", "openai", "gpt-4o"), "auto");
assert.equal(thinkingParams("auto", "anthropic", "claude-opus-5-5"), null);
for (const level of ["low", "medium", "high"]) {
  const p = thinkingParams(level, "anthropic", "claude-haiku-4-5-20251001");
  assert.equal(p.thinking.type, "enabled");
  assert.ok(p.thinking.budget_tokens >= 1024 && p.thinking.budget_tokens < p.max_tokens);
}
assert.deepEqual(thinkingParams("high", "openai", "gpt-5.4"), { reasoning_effort: "high" });
assert.equal(thinkingParams("low", "openai", "qwen-plus").enable_thinking, true);
console.log("✓ 思考等级：按模型列出可选等级并换算参数");

const requests = [];
let rejectThinking = false; // 模拟不认识思考参数的第三方中转
const tokenRequests = [];

function sse(res, events) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

function fakeReply(text, model) {
  const chunks = text.match(/.{1,6}/gsu) ?? [];
  return [
    {
      type: "message_start",
      message: {
        id: "msg_test", type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...chunks.map((c) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: c } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    if (req.method === "POST" && url.pathname === "/v1/messages") {
      const json = JSON.parse(body);
      requests.push({ headers: req.headers, body: json });
      if (rejectThinking && (json.thinking || json.output_config)) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Extra inputs are not permitted" } }));
      }
      const n = requests.length;
      const text = n === 1 ? "**你好，世界。**\n\n- 这是一个测试。" : "这是追问的回答。";
      return sse(res, fakeReply(text, json.model));
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      const ids = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "gpt-test-1"];
      res.writeHead(200, { "content-type": "application/json" });
      if (req.headers["anthropic-version"]) {
        const data = ids.map((id) => ({ type: "model", id, display_name: id, created_at: "2026-01-01T00:00:00Z" }));
        return res.end(JSON.stringify({ data, has_more: false, first_id: ids[0], last_id: ids.at(-1) }));
      }
      return res.end(JSON.stringify({ object: "list", data: ids.map((id) => ({ id, object: "model", created: 1, owned_by: "x" })) }));
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const json = JSON.parse(body);
      requests.push({ headers: req.headers, body: json, openai: true });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const piece of ["OpenAI ", "兼容接口的", "回答"]) {
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: json.model, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: json.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(body);
      tokenRequests.push(Object.fromEntries(form));
      const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const idToken = [enc({ alg: "RS256" }), enc({ iss: "https://accounts.google.com", aud: "test-client-id", sub: "123", email: "tester@gmail.com", name: "测试用户" }), "sig"].join(".");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id_token: idToken, access_token: "x", token_type: "Bearer" }));
    }
    if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: url.pathname.split("/").pop(), type: "model", display_name: "x", created_at: "2026-01-01T00:00:00Z" }));
    }
    res.writeHead(404).end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

async function waitForLog(userData, pattern, timeoutMs = 15000) {
  const file = path.join(userData, "logs", "main.log");
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      if (pattern.test(readFileSync(file, "utf8"))) return;
    } catch {
      /* 日志文件还没创建 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待日志 ${pattern} 超时`);
}

// 模拟“在另一个软件里复制”：启动一个独立的小程序把文字写进系统剪贴板
const writers = [];
async function copyFromOtherApp(text) {
  const w = spawn(electronPath, ["--no-sandbox", "tests/clip-writer", text], { stdio: ["ignore", "pipe", "ignore"] });
  writers.push(w);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("clip-writer 超时")), 10000);
    w.stdout.on("data", (d) => String(d).includes("copied") && (clearTimeout(t), resolve()));
  });
}
const base = `http://127.0.0.1:${server.address().port}`;

const mainEnv = {
  ...process.env,
  ANTHROPIC_BASE_URL: base,
  ANTHROPIC_API_KEY: "sk-ant-test",
  AI_SIDEBAR_USER_DATA: mkdtempSync(path.join(os.tmpdir(), "ai-sidebar-")),
};
const app = await electron.launch({ args: ["--no-sandbox", "."], env: mainEnv });

let failed = false;
try {
  const page = await app.firstWindow();
  await page.waitForSelector("#source");
  // 等剪贴板监听记录下初始内容后再复制，否则这次复制可能被当成“启动前就有的内容”
  await waitForLog(mainEnv.AI_SIDEBAR_USER_DATA, /剪贴板监听已就绪/);

  // 1. 在“别的软件”里复制 → 侧边栏自动显示
  const copied = "Hello, world. This is a test.";
  await copyFromOtherApp(copied);
  await page.waitForFunction((t) => document.querySelector("#source").value === t, copied, { timeout: 10000 });
  assert.equal(await page.locator("#history-list li").count(), 1);
  assert.match(await page.textContent("#clip-label"), /· 6 字 · 29 字符$/);
  console.log("✓ 复制的文字自动出现在侧边栏，并显示字数和字符数");

  // 2. 点“翻译” → 流式显示结果
  await page.click('[data-action="translate"]');
  await page.waitForSelector(".msg.assistant:not(.streaming) .meta", { timeout: 10000 });
  const answer = await page.textContent(".msg.assistant .body");
  assert.match(answer, /你好，世界。/);
  assert.equal(await page.locator(".msg.assistant .body strong").count(), 1, "Markdown 加粗应被渲染");
  const first = requests[0];
  assert.equal(first.body.model, "claude-opus-5-5");
  assert.equal(first.body.fallbacks, "default");
  assert.equal(first.body.output_config.effort, "low");
  assert.equal(first.body.stream, true);
  assert.match(first.headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
  assert.match(first.body.messages[0].content, /翻译成简体中文/);
  assert.match(first.body.messages[0].content, /Hello, world/);
  console.log("✓ 翻译请求参数正确，结果流式渲染");

  // 3. 追问：带上完整历史
  await page.fill("#followup", "再简短一点");
  await page.press("#followup", "Enter");
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 2, null, { timeout: 10000 });
  const second = requests[1];
  assert.equal(second.body.messages.length, 3);
  assert.equal(second.body.messages[1].role, "assistant");
  assert.equal(second.body.messages[2].content, "再简短一点");
  assert.equal(second.body.output_config.effort, "medium");
  console.log("✓ 追问带上了之前的对话");

  // 4. 点“复制结果”不应该被当成一次新的复制
  await page.locator(".msg.assistant .meta button").first().click();
  await page.waitForTimeout(1200);
  const clip = await app.evaluate(({ clipboard }) => clipboard.readText());
  assert.match(clip, /你好，世界/);
  assert.equal(await page.locator("#history-list li").count(), 1);
  console.log("✓ 复制结果到剪贴板，且不会重复显示");

  // 4b. 每条提问和回答下方都有「复制」「引用」；引用放到输入框上方，随下一次提问发送
  {
    const count = (sel) => page.locator(sel).count();
    assert.equal(await count(".msg.user .act-copy"), 2);
    assert.equal(await count(".msg.user .act-quote"), 2);
    assert.equal(await count(".msg.assistant .act-quote"), 2);
    await page.waitForTimeout(1300); // 等上一步的“已复制”提示消失
    const userCopy = page.locator(".msg.user .act-copy").first();
    await userCopy.click();
    await page.waitForFunction(() => document.querySelector(".msg.user .act-copy").dataset.tip === "已复制");
    assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), copied);
    await page.waitForFunction(() => document.querySelector(".msg.user .act-copy").dataset.tip === "复制");

    // 引用 → 取消
    await page.locator(".msg.user .act-quote").first().click();
    await page.waitForSelector("#quote-card:not(.hidden)");
    assert.equal(await page.textContent("#quote-text"), copied);
    assert.equal(await page.evaluate(() => document.activeElement.id), "followup", "引用后光标应在输入框里");
    await page.press("#followup", "Enter"); // 还没输入问题：不发送
    assert.equal(requests.length, 2);
    if (process.env.SCREENSHOT_QUOTE) {
      await page.locator(".msg.user .act-quote").first().hover();
      await page.screenshot({ path: process.env.SCREENSHOT_QUOTE });
    }
    await page.click("#btn-quote-clear");
    assert.ok(await page.locator("#quote-card").isHidden());

    // 引用回答并提问
    await page.locator(".msg.assistant .act-quote").first().click();
    await page.fill("#followup", "这句是什么语气");
    await page.press("#followup", "Enter");
    await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 3, null, { timeout: 10000 });
    const sent = requests.at(-1).body.messages.at(-1).content;
    assert.match(sent, /<material>\n\*\*你好，世界。\*\*[\s\S]*<\/material>\n\n这句是什么语气$/);
    assert.ok(await page.locator("#quote-card").isHidden(), "发送后引用应清空");
    assert.match(await page.locator(".msg.user .quoted").last().textContent(), /你好，世界/);

    // 正在引用时点「总结」：处理引用的内容，而不是复制框里的内容
    await page.locator(".msg.user .act-quote").last().click();
    await page.click('[data-action="summarize"]');
    await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 4, null, { timeout: 10000 });
    assert.match(requests.at(-1).body.messages[0].content, /总结[\s\S]*<material>\n这句是什么语气\n<\/material>/);
    assert.ok(await page.locator("#quote-card").isHidden());

    // 历史里恢复的页面：引用还在，按钮可用，接着追问时带上引用
    await page.locator(".msg.assistant .act-quote").first().click();
    await page.fill("#followup", "再引用一次");
    await page.press("#followup", "Enter");
    await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 5, null, { timeout: 10000 });
    await page.click("#btn-new");
    await page.click("#btn-history");
    await page.locator("#page-list li.page").first().click();
    await page.waitForSelector("#history.hidden", { state: "attached" });
    assert.equal(await count(".msg.user .quoted"), 2);
    assert.equal(await count(".act-quote"), 10);
    await page.fill("#followup", "继续");
    await page.press("#followup", "Enter");
    await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 6, null, { timeout: 10000 });
    const restored = requests.at(-1).body.messages;
    assert.equal(restored.length, 5);
    assert.match(restored[2].content, /<material>\n\*\*你好，世界。\*\*[\s\S]*再引用一次$/);

    // 后面的步骤按原来的页面数和消息数检查，这里清理掉本段产生的内容
    await page.evaluate(() => window.sidebar.clearPages());
    await page.reload();
    await page.waitForSelector("#view-main:not(.hidden)");
    await page.evaluate(() => window.sidebar.reset());
    requests.length = 0;
    await copyFromOtherApp(copied + " ");
    await page.waitForFunction((t) => document.querySelector("#source").value.trim() === t, copied, { timeout: 10000 });
    await page.click('[data-action="translate"]');
    await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 1, null, { timeout: 10000 });
    await page.fill("#followup", "再简短一点");
    await page.press("#followup", "Enter");
    await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 2, null, { timeout: 10000 });
  }
  console.log("✓ 提问和回答都能复制、引用，引用的内容会随提问发送");

  // 5. 暂停监听后复制不再显示
  await page.click("#btn-watch");
  await page.waitForFunction(() => document.querySelector("#watch-state").textContent === "已暂停");
  await copyFromOtherApp("secret password");
  await page.waitForTimeout(1200);
  assert.notEqual(await page.inputValue("#source"), "secret password");
  await page.click("#btn-watch");
  console.log("✓ 暂停监听有效");

  // 6. 设置页可以打开、保存；自动从接口获取全部模型；可以自定义快捷键
  await page.click("#btn-settings");
  await page.waitForFunction(() => document.querySelectorAll("#model-list li").length === 5, null, { timeout: 10000 });
  assert.equal(await page.textContent("#model-list li.selected"), "claude-opus-5-5");
  await page.click('#model-list li[data-model="claude-sonnet-5-5"]');
  assert.equal(await page.inputValue("#set-model"), "claude-sonnet-5-5");
  await page.click('#model-list li[data-model="claude-opus-5-5"]');
  console.log("✓ 设置页从接口获取并列出全部模型，可点击选择");
  await page.click('.shortcut-input[data-name="explain"]');
  await page.keyboard.press("Alt+Shift+E");
  assert.equal(await page.inputValue('.shortcut-input[data-name="explain"]'), "Alt + Shift + E");
  await page.selectOption("#set-auto", "translate");
  await page.click("#btn-test");
  await page.waitForFunction(() => document.querySelector("#test-result").textContent.includes("连接成功"));
  await page.click("#btn-save");
  await page.waitForSelector("#view-main:not(.hidden)");
  const savedSettings = JSON.parse(readFileSync(path.join(mainEnv.AI_SIDEBAR_USER_DATA, "settings.json"), "utf8"));
  assert.equal(savedSettings.shortcuts.explain, "Alt+Shift+E");
  assert.equal(savedSettings.shortcuts.toggle, "CommandOrControl+Shift+Y");
  assert.equal(await page.locator("#model-picker option").count(), 5, "输入框旁的模型切换应列出全部模型");
  console.log("✓ 设置页保存、测试连接、快捷键设置正常");

  // 6b. 输入框旁切换模型后，请求使用新模型；按快捷键处理剪贴板（直接模拟主进程发来的快捷键事件）
  await page.selectOption("#model-picker", "claude-sonnet-5-5");
  await page.waitForTimeout(200);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.send("ui:shortcut-action", { action: "summarize", text: "Shortcut summary text" }),
  );
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 3, null, { timeout: 10000 });
  const sc = requests.at(-1);
  assert.equal(sc.body.model, "claude-sonnet-5-5");
  assert.match(sc.body.messages[0].content, /Shortcut summary text/);
  assert.match(sc.body.messages[0].content, /总结/);
  await page.selectOption("#model-picker", "claude-opus-5-5");
  await page.waitForTimeout(200);
  console.log("✓ 输入框旁可切换模型；快捷键可直接总结剪贴板内容");

  // 7. 开启“自动翻译”后，复制即自动请求
  await copyFromOtherApp("Auto translate me");
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 4, null, { timeout: 10000 });
  assert.match(requests[3].body.messages[0].content, /Auto translate me/);
  assert.equal(requests[3].body.messages.length, 1, "新任务应开启新对话");
  console.log("✓ 复制后自动翻译");

  // 7b. 历史按页面保存：新对话开一页；历史里能看到两页，点开旧页面整页恢复，并能接着追问
  await page.click("#btn-new");
  await page.waitForSelector("#empty-tip:not(.hidden)");
  await page.fill("#followup", "Page two question");
  await page.press("#followup", "Enter");
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 1, null, { timeout: 10000 });
  assert.equal(requests.at(-1).body.messages.length, 1, "新对话不应带上上一页的内容");
  await page.click("#btn-history");
  await page.waitForSelector("#history:not(.hidden)");
  assert.equal(await page.locator("#page-list li.page").count(), 2);
  assert.match(await page.locator("#page-list li.page").first().textContent(), /Page two question/);
  assert.match(await page.locator("#page-list li.page").first().getAttribute("class"), /current/);
  const oldPage = page.locator("#page-list li.page").nth(1);
  assert.match(await oldPage.textContent(), /翻译.*Hello, world/);
  assert.match(await oldPage.textContent(), /4 条提问/);
  if (process.env.SCREENSHOT_HISTORY) await page.screenshot({ path: process.env.SCREENSHOT_HISTORY });
  await oldPage.click();
  await page.waitForSelector("#history.hidden", { state: "attached" });
  assert.equal(await page.locator(".msg.user").count(), 4, "整页的 4 次提问都应恢复");
  assert.equal(await page.locator(".msg.assistant .meta").count(), 4, "整页的 4 个回答都应恢复");
  assert.equal(await page.locator(".divider").count(), 2);
  assert.match(await page.locator(".msg.assistant .body").first().innerHTML(), /<strong>你好，世界。<\/strong>/);
  const before7b = requests.length;
  await page.fill("#followup", "继续这一页");
  await page.press("#followup", "Enter");
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 5, null, { timeout: 10000 });
  const cont = requests[before7b].body.messages;
  assert.equal(cont.length, 3, "追问应接着这一页最后一个任务");
  assert.match(cont[0].content, /Auto translate me/);
  assert.equal(cont[1].role, "assistant");
  assert.equal(cont[2].content, "继续这一页");
  const saved = JSON.parse(readFileSync(path.join(mainEnv.AI_SIDEBAR_USER_DATA, "history.json"), "utf8")).local;
  assert.equal(saved.length, 2, "两个页面都保存到本机");
  assert.equal(saved[0].items.filter((it) => it.t === "user").length, 5, "刚追问的页面排在最前，并保存了新的提问");
  await page.click("#btn-history");
  assert.match(await page.locator("#page-list li.page").first().getAttribute("class"), /current/);
  await page.keyboard.press("Escape");
  await page.click("#btn-new");
  console.log("✓ 历史按页面保存，点开旧页面整页恢复并能接着追问");

  // 8. 切换到 OpenAI 兼容的第三方服务
  await page.click("#btn-settings");
  await page.selectOption("#set-provider", "openai-compatible");
  await page.fill("#set-baseurl", `${base}/v1/`);
  await page.fill("#set-model", "test-model");
  await page.fill("#set-key", "sk-third-party");
  await page.click("#btn-save");
  await page.waitForSelector("#view-main:not(.hidden)");
  await copyFromOtherApp("Use the third party API");
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 1, null, { timeout: 10000 });
  const oa = requests.at(-1);
  assert.ok(oa.openai, "应调用 OpenAI 兼容接口");
  assert.equal(oa.headers.authorization, "Bearer sk-third-party");
  assert.equal(oa.body.model, "test-model");
  assert.equal(oa.body.messages[0].role, "system");
  assert.match(oa.body.messages[1].content, /Use the third party API/);
  assert.match(await page.locator(".msg.assistant .body").last().textContent(), /OpenAI 兼容接口的回答/);
  console.log("✓ OpenAI 兼容的第三方 API 可用");

  // 9. Anthropic 兼容的第三方中转：不发送官方专有参数
  await page.click("#btn-settings");
  await page.selectOption("#set-provider", "anthropic-compatible");
  await page.fill("#set-baseurl", base);
  await page.fill("#set-key", "sk-relay");
  await page.click("#btn-save");
  await page.waitForSelector("#view-main:not(.hidden)");
  await copyFromOtherApp("Use the relay");
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant .meta").length === 2, null, { timeout: 10000 });
  const relay = requests.at(-1);
  assert.equal(relay.headers["x-api-key"], "sk-relay");
  assert.equal(relay.body.fallbacks, undefined);
  assert.equal(relay.body.output_config, undefined);
  assert.equal(relay.headers["anthropic-beta"], undefined);
  assert.equal(relay.body.thinking, undefined);
  console.log("✓ Anthropic 兼容的第三方中转可用");

  // 9a. 思考等级：输入框旁和设置页都能选，随模型变化；中转不接受时自动去掉，仍能正常回答
  {
    const settingsFile = path.join(mainEnv.AI_SIDEBAR_USER_DATA, "settings.json");
    const options = (sel) => page.locator(`${sel} option`).allTextContents();
    const askAndWait = async (text) => {
      const n = await page.locator(".msg.assistant .meta").count();
      await page.fill("#followup", text);
      await page.press("#followup", "Enter");
      await page.waitForFunction((c) => document.querySelectorAll(".msg.assistant .meta").length === c, n + 1, { timeout: 10000 });
      return page.locator(".msg.assistant .badge.model").last().textContent();
    };
    assert.equal(await page.inputValue("#thinking-picker"), "auto");
    assert.deepEqual(await options("#thinking-picker"), ["自动", "低", "中", "高", "极高", "最高"]);
    await page.selectOption("#thinking-picker", "high");
    await page.waitForFunction(() => window.sidebar.getSettings().then((i) => i.settings.thinking === "high"));
    assert.equal(await askAndWait("思考一下"), "claude-opus-5-5 · 思考：高");
    let body = requests.at(-1).body;
    assert.deepEqual(body.thinking, { type: "adaptive" });
    assert.deepEqual(body.output_config, { effort: "high" });
    assert.equal(body.max_tokens, 64000);
    assert.equal(body.fallbacks, undefined, "仍然不发送其他官方专有参数");
    if (process.env.SCREENSHOT_THINKING) await page.screenshot({ path: process.env.SCREENSHOT_THINKING });

    // 中转不接受：去掉参数重试，提示一次，之后不再重复试错
    rejectThinking = true;
    await page.selectOption("#thinking-picker", "xhigh");
    await page.waitForFunction(() => window.sidebar.getSettings().then((i) => i.settings.thinking === "xhigh"));
    let before = requests.length;
    assert.equal(await askAndWait("再想想"), "claude-opus-5-5", "没有用上思考等级时不应显示等级");
    assert.equal(requests.length, before + 2);
    body = requests.at(-1).body;
    assert.equal(body.thinking, undefined);
    assert.equal(body.output_config, undefined);
    assert.equal(body.max_tokens, 16000);
    assert.match(await page.locator(".msg.notice").last().textContent(), /不支持思考等级「极高」/);
    const notices = await page.locator(".msg.notice").count();
    before = requests.length;
    await askAndWait("继续");
    assert.equal(requests.length, before + 1);
    assert.equal(await page.locator(".msg.notice").count(), notices);
    rejectThinking = false;

    // 设置页：可选等级跟着模型名变；没有思考等级的模型变灰；保存后两处一致
    await page.click("#btn-settings");
    assert.equal(await page.inputValue("#set-thinking"), "xhigh");
    await page.fill("#set-model", "claude-3-5-haiku-20241022");
    assert.ok(await page.locator("#set-thinking").isDisabled());
    await page.fill("#set-model", "claude-haiku-4-5");
    assert.deepEqual(await options("#set-thinking"), ["自动", "低", "中", "高"]);
    if (process.env.SCREENSHOT_THINKING_SETTINGS) {
      await page.locator("#set-thinking").scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.SCREENSHOT_THINKING_SETTINGS });
    }
    await page.selectOption("#set-thinking", "low");
    await page.click("#btn-save");
    await page.waitForSelector("#view-main:not(.hidden)");
    assert.equal(await page.inputValue("#thinking-picker"), "low");
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).thinking, "low");
    assert.equal(await askAndWait("较早的模型"), "claude-haiku-4-5 · 思考：低");
    body = requests.at(-1).body;
    assert.deepEqual(body.thinking, { type: "enabled", budget_tokens: 2048 });
    assert.equal(body.output_config, undefined);

    // 选回自动：不发送任何思考参数
    await page.selectOption("#thinking-picker", "auto");
    await page.waitForFunction(() => window.sidebar.getSettings().then((i) => i.settings.thinking === "auto"));
    assert.equal(await askAndWait("自动"), "claude-haiku-4-5");
    assert.equal(requests.at(-1).body.thinking, undefined);
  }
  console.log("✓ 可选择思考等级；接口不接受时自动改用默认方式回答");

  // 9b. 字体和字号：设置页实时预览，返回时还原，保存后生效；主界面可用 Ctrl + = / - / 0 快速调整
  {
    const rootStyle = () =>
      page.evaluate(() => ({
        size: getComputedStyle(document.documentElement).fontSize,
        font: getComputedStyle(document.documentElement).getPropertyValue("--font-ui"),
        body: getComputedStyle(document.querySelector(".msg.assistant .body")).fontSize,
      }));
    const settingsFile = path.join(mainEnv.AI_SIDEBAR_USER_DATA, "settings.json");
    const saved = () => JSON.parse(readFileSync(settingsFile, "utf8"));
    const waitSize = (px) =>
      page.waitForFunction((v) => getComputedStyle(document.documentElement).fontSize === v, px, { timeout: 3000 });
    assert.equal((await rootStyle()).size, "14px");
    assert.equal((await rootStyle()).body, "14.5px");

    await page.click("#btn-settings");
    await page.waitForFunction(() => !/正在读取/.test(document.querySelector("#font-hint").textContent), null, { timeout: 5000 });
    const fontCount = await page.locator("#set-font option").count();
    console.log(`  字体选项 ${fontCount} 个；${await page.locator("#font-hint").textContent()}`);
    await page.selectOption("#set-font", "KaiTi");
    await page.locator("#set-fontsize").fill("18");
    let st = await rootStyle();
    assert.equal(st.size, "18px");
    assert.match(st.font, /KaiTi/);
    assert.ok(Math.abs(parseFloat(st.body) - (14.5 * 18) / 14) < 0.05, "对话文字应按比例放大");
    await page.click("#btn-cancel");
    st = await rootStyle();
    assert.equal(st.size, "14px", "未保存就返回，应恢复原来的字号");
    assert.doesNotMatch(st.font, /KaiTi/);

    await page.click("#btn-settings");
    await page.selectOption("#set-font", "KaiTi");
    await page.click("#btn-font-larger");
    await page.click("#btn-font-larger");
    assert.match(await page.locator("#fontsize-value").textContent(), /^16/);
    await page.click("#btn-save");
    await page.waitForSelector("#view-main:not(.hidden)");
    st = await rootStyle();
    assert.equal(st.size, "16px");
    assert.match(st.font, /KaiTi/);
    assert.equal(saved().fontSize, 16);
    assert.equal(saved().fontFamily, "KaiTi");
    console.log("✓ 设置页可选字体、调字号，实时预览，保存后生效");

    await page.click("#followup");
    await page.keyboard.press("Control+Equal");
    await page.keyboard.press("Control+Equal");
    await waitSize("18px");
    await page.waitForFunction(() => !document.querySelector("#toast").classList.contains("hidden"));
    await page.keyboard.press("Control+Minus");
    await waitSize("17px");
    await page.waitForTimeout(700);
    assert.equal(saved().fontSize, 17);
    await page.mouse.move(150, 300);
    await page.mouse.wheel(0, 100); // 没按 Ctrl：正常滚动，不改字号
    assert.equal((await rootStyle()).size, "17px");
    // 真实按键会先经过主进程（before-input-event），用 sendInputEvent 模拟这条路径
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.sendInputEvent({ type: "keyDown", keyCode: "=", modifiers: ["control"] }),
    );
    await waitSize("18px");
    await page.keyboard.press("Control+Digit0");
    await waitSize("14px");
    const zoom = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor());
    assert.equal(zoom, 1, "页面本身不应被缩放");
    await page.waitForTimeout(700);
    assert.equal(saved().fontSize, 14);
    assert.equal(saved().fontFamily, "KaiTi", "快捷调整只改字号，不动字体");
    console.log("✓ Ctrl + = / - / 0 快速调整字号并记住");

    // 字号超出范围的异常值不会把界面弄坏
    const bad = await page.evaluate(() => window.sidebar.saveSettings({ fontSize: 999, fontFamily: "" }));
    assert.equal(bad.fontSize, 24);
    await page.evaluate(() => window.sidebar.saveSettings({ fontSize: 14 }));
  }

  // 9c. 复制内容框和输入框都能拖动上边缘调整高度：互不影响、有上下限、记住、双击恢复
  {
    const settingsFile = path.join(mainEnv.AI_SIDEBAR_USER_DATA, "settings.json");
    const saved = () => JSON.parse(readFileSync(settingsFile, "utf8"));
    const h = (sel) => page.evaluate((s) => document.querySelector(s).offsetHeight, sel);
    const drag = async (grip, dy) => {
      const b = await page.locator(grip).boundingBox();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + dy / 2, { steps: 4 });
      await page.mouse.move(x, y + dy, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(150);
    };
    const near = (a, b, msg) => assert.ok(Math.abs(a - b) <= 2, `${msg}：${a} ≠ ${b}`);
    // 上一步直接改了保存的字体，界面还显示着旧字体；先重新加载，让前后量到的默认高度用同一种字体
    await page.reload();
    await page.waitForSelector("#view-main:not(.hidden)");
    await page.waitForTimeout(300);
    await page.fill("#source", "很长的一段文字。".repeat(120));
    const src0 = await h("#source");
    const inp0 = await h("#followup");

    await drag("#grip-source", -100);
    near(await h("#source"), src0 + 100, "往上拖，复制内容框应变高");
    assert.equal(await h("#followup"), inp0, "输入框不受影响");
    await drag("#grip-followup", -80);
    near(await h("#followup"), inp0 + 80, "往上拖，输入框应变高");
    near(await h("#source"), src0 + 100, "复制内容框不受影响");
    await drag("#grip-source", 40);
    near(await h("#source"), src0 + 60, "往下拖，复制内容框应变矮");
    near(saved().sourceHeight, src0 + 60, "松手后保存");
    near(saved().followupHeight, inp0 + 80, "松手后保存");
    if (process.env.SCREENSHOT_RESIZE) await page.screenshot({ path: process.env.SCREENSHOT_RESIZE });

    // 输入文字、发送后保持拖好的高度
    await page.fill("#followup", "一行");
    near(await h("#followup"), inp0 + 80, "输入时保持拖好的高度");
    await page.fill("#followup", "");

    // 拖到头：对话区和底部按钮始终看得见
    await drag("#grip-source", -3000);
    assert.ok((await h("#output")) >= 119, "对话区应保留最小高度");
    const fits = () =>
      page.evaluate(() => document.querySelector(".composer").getBoundingClientRect().bottom <= window.innerHeight);
    assert.ok(await fits(), "输入框不应被挤出窗口");
    const tall = await h("#source");
    // 窗口变矮时自动收缩，变回来时恢复
    const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize());
    const setSize = (w, ht) =>
      app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setSize(s[0], s[1]), [w, ht]);
    await setSize(size[0], 560);
    await page.waitForFunction(() => window.innerHeight <= 560);
    await page.waitForTimeout(200);
    assert.ok(await fits(), "窗口变矮后输入框仍应完整显示");
    assert.ok((await h("#source")) < tall);
    await setSize(size[0], size[1]);
    await page.waitForFunction((v) => window.innerHeight >= v, size[1] - 5);
    await page.waitForTimeout(200);
    near(await h("#source"), tall, "窗口变回来后恢复高度");
    await drag("#grip-source", 3000);
    assert.equal(await h("#source"), 52, "不会小于最小高度");

    // 重新加载界面（相当于重开软件）后仍是上次的高度；双击恢复默认
    await page.reload();
    await page.waitForSelector("#view-main:not(.hidden)");
    await page.waitForTimeout(300);
    assert.equal(await h("#source"), 52);
    near(await h("#followup"), inp0 + 80, "重开后保持高度");
    await page.dblclick("#grip-source");
    await page.dblclick("#grip-followup");
    await page.waitForTimeout(200);
    assert.equal(await h("#source"), src0);
    assert.equal(await h("#followup"), inp0);
    assert.equal(saved().sourceHeight, 0);
    assert.equal(saved().followupHeight, 0);
    console.log("✓ 两个文本框可上下拖动调整高度，会记住，双击恢复默认");
  }

  // 10. 窗口被隐藏后，再次双击图标（启动第二个实例）应该把已有窗口显示出来
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  const secondInstance = spawn(electronPath, ["--no-sandbox", "."], { env: mainEnv, stdio: "ignore" });
  const code = await new Promise((r) => secondInstance.on("exit", r));
  assert.equal(code, 0, "第二个实例应该直接退出");
  await page.waitForTimeout(500);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), true);
  const logText = readFileSync(path.join(mainEnv.AI_SIDEBAR_USER_DATA, "logs", "main.log"), "utf8");
  assert.match(logText, /启动 v/);
  assert.match(logText, /再次启动：显示已有窗口/);
  console.log("✓ 再次打开应用会显示已有窗口，并写入日志");

  if (process.env.SCREENSHOT) {
    await page.screenshot({ path: process.env.SCREENSHOT });
    console.log("截图已保存：", process.env.SCREENSHOT);
  }

  // 11. 占着位置的实例没有响应（心跳过期，或是没有心跳的旧版本）时，再次打开应由新程序接管并显示窗口。
  // （Linux 上 Chromium 自己会处理卡死的锁持有者，所以这里用过期的心跳文件模拟 Windows 上的情况）
  const logPath = path.join(mainEnv.AI_SIDEBAR_USER_DATA, "logs", "main.log");
  const instFile = path.join(mainEnv.AI_SIDEBAR_USER_DATA, "instance.json");
  const shownBefore = readFileSync(logPath, "utf8").split("显示窗口（").length;
  writeFileSync(instFile, JSON.stringify({ pid: 999999, ts: Date.now() - 60000 }));
  const takeover = spawn(electronPath, ["--no-sandbox", "."], { env: mainEnv, stdio: "ignore" });
  await waitForLog(mainEnv.AI_SIDEBAR_USER_DATA, /由本次启动接管/);
  for (let i = 0; i < 100 && readFileSync(logPath, "utf8").split("显示窗口（").length === shownBefore; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(readFileSync(logPath, "utf8").split("显示窗口（").length > shownBefore, "接管的实例应该显示窗口");
  const hb = JSON.parse(readFileSync(instFile, "utf8"));
  assert.equal(hb.pid, takeover.pid, "接管的实例应该在写心跳");
  assert.equal(takeover.exitCode, null, "接管的实例应该保持运行");
  console.log("✓ 后台实例卡住时，再次打开会由新程序接管并显示窗口");

  // 12. 之后再双击：交给接管的实例显示窗口（不依赖卡住的那个）
  const before = readFileSync(logPath, "utf8").split("收到显示窗口的请求").length;
  const third = spawn(electronPath, ["--no-sandbox", "."], { env: mainEnv, stdio: "ignore" });
  assert.equal(await new Promise((r) => third.on("exit", r)), 0);
  for (let i = 0; i < 50 && readFileSync(logPath, "utf8").split("收到显示窗口的请求").length === before; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(readFileSync(logPath, "utf8").split("收到显示窗口的请求").length > before, "接管的实例应该收到显示请求");
  console.log("✓ 接管后再次打开，由接管的实例显示窗口");
  takeover.kill("SIGKILL");

  // 13/14. Windows 上实际遇到的情况：占着锁的进程还活着，但卡在启动半路，或者不回应显示请求。
  // 用一个活着的无关进程冒充它，并让新程序假装拿不到锁。
  for (const [name, hbFields, pattern] of [
    ["卡在启动半路", { ready: false, startedAt: Date.now() }, /启动后一直没有完成，由本次启动接管/],
    ["不回应显示请求", { ready: true }, /没有回应显示请求，由本次启动接管/],
  ]) {
    // 接管时会结束冒充的进程，所以每次换一个
    const zombie = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "aisb-guard-"));
    writeFileSync(path.join(dir, "instance.json"), JSON.stringify({ pid: zombie.pid, ts: Date.now(), ...hbFields }));
    const env = { ...mainEnv, AI_SIDEBAR_USER_DATA: dir, AI_SIDEBAR_TEST_NO_LOCK: "1", AI_SIDEBAR_START_TIMEOUT_MS: "1500" };
    const p = spawn(electronPath, ["--no-sandbox", "."], { env, stdio: "ignore" });
    await waitForLog(dir, pattern);
    await waitForLog(dir, /显示窗口（/);
    assert.equal(p.exitCode, null, "接管的实例应该保持运行");
    p.kill("SIGKILL");
    zombie.kill("SIGKILL");
    console.log(`✓ 已有实例${name}时，新启动会接管并显示窗口`);
  }

  // 15/16. 启动守护：正常模式在初始化前崩溃时，自动换安全模式打开；再次双击交给已打开的窗口
  {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aisb-launcher-"));
    const env = { ...mainEnv, AI_SIDEBAR_USER_DATA: dir, AI_SIDEBAR_SUPERVISOR: "1", AI_SIDEBAR_TEST_CRASH_BELOW_LEVEL: "1" };
    const launcher = spawn(electronPath, ["--no-sandbox", "."], { env, stdio: "ignore" });
    assert.equal(await new Promise((r) => launcher.on("exit", r)), 0, "启动器应该在侧边栏打开后退出");
    const text = readFileSync(path.join(dir, "logs", "main.log"), "utf8");
    assert.match(text, /模拟启动崩溃（第 0 档）/);
    assert.match(text, /「正常模式」没有成功（exited），换下一档再试/);
    assert.match(text, /已用「安全模式 1/);
    assert.equal(JSON.parse(readFileSync(path.join(dir, "safe-mode.json"), "utf8")).level, 1, "应该记住成功的那一档");
    const childPid = JSON.parse(readFileSync(path.join(dir, "instance.json"), "utf8")).pid;
    process.kill(childPid, 0); // 侧边栏进程还在运行
    console.log("✓ 正常模式启动崩溃时，自动换安全模式打开，并记住这一档");

    const again = spawn(electronPath, ["--no-sandbox", "."], { env, stdio: "ignore" });
    assert.equal(await new Promise((r) => again.on("exit", r)), 0);
    const text2 = readFileSync(path.join(dir, "logs", "main.log"), "utf8");
    assert.match(text2, /从「安全模式 1/);
    assert.match(text2, /已交给正在运行的侧边栏显示窗口/);
    process.kill(childPid, "SIGKILL");
    console.log("✓ 再次双击直接用记住的安全模式，并交给已打开的侧边栏");
  }
} catch (err) {
  failed = true;
  console.error("❌ 测试失败：", err);
  const page = app.windows()[0];
  if (page) console.error("界面内容：", await page.innerText("#output").catch(() => ""));
  console.error("收到的请求数：", requests.length);
} finally {
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
}
// ---------- Google 登录 ----------
if (!failed) {
  const loginEnv = {
      ...process.env,
      ANTHROPIC_BASE_URL: base,
      ANTHROPIC_API_KEY: "sk-ant-test",
      AI_SIDEBAR_USER_DATA: mkdtempSync(path.join(os.tmpdir(), "ai-sidebar-")),
      AI_SIDEBAR_GOOGLE_CLIENT_ID: "test-client-id",
      AI_SIDEBAR_GOOGLE_CLIENT_SECRET: "test-secret",
      AI_SIDEBAR_GOOGLE_AUTH_URL: `${base}/auth`,
      AI_SIDEBAR_GOOGLE_TOKEN_URL: `${base}/token`,
  };
  const app2 = await electron.launch({ args: ["--no-sandbox", "."], env: loginEnv });
  try {
    const page = await app2.firstWindow();
    await page.waitForSelector("#view-login:not(.hidden)");
    assert.ok(await page.locator("#view-main").isHidden());
    console.log("✓ 配置了 Google 登录时，启动先显示登录页");

    // 未登录时复制的内容不会显示
    await waitForLog(loginEnv.AI_SIDEBAR_USER_DATA, /剪贴板监听已就绪/);
    await copyFromOtherApp("before login");
    await page.waitForTimeout(1200);
    assert.equal(await page.locator("#history-list li").count(), 0);

    // 拦截“打开浏览器”，模拟用户在浏览器里登录完成后 Google 跳回本机
    await app2.evaluate(({ shell }) => {
      shell.openExternal = async (u) => {
        globalThis.__openedUrl = u;
      };
    });
    await page.click("#btn-login");
    let opened;
    for (let i = 0; i < 50 && !opened; i++) {
      opened = await app2.evaluate(() => globalThis.__openedUrl);
      if (!opened) await new Promise((r) => setTimeout(r, 100));
    }
    const auth = new URL(opened);
    assert.equal(auth.searchParams.get("client_id"), "test-client-id");
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.match(auth.searchParams.get("scope"), /email/);
    const redirect = new URL(auth.searchParams.get("redirect_uri"));
    redirect.searchParams.set("code", "auth-code");
    redirect.searchParams.set("state", auth.searchParams.get("state"));
    const cb = await fetch(redirect);
    assert.match(await cb.text(), /登录成功/);

    await page.waitForSelector("#view-main:not(.hidden)", { timeout: 5000 });
    assert.equal(tokenRequests[0].code, "auth-code");
    assert.equal(tokenRequests[0].client_secret, "test-secret");
    assert.ok(tokenRequests[0].code_verifier);
    await page.click("#btn-settings");
    assert.equal(await page.textContent("#account-email"), "tester@gmail.com");
    console.log("✓ Google 登录流程正常，设置页显示账号");

    await page.click("#btn-logout");
    await page.waitForSelector("#view-login:not(.hidden)");
    console.log("✓ 退出登录后回到登录页");
    if (process.env.SCREENSHOT_LOGIN) await page.screenshot({ path: process.env.SCREENSHOT_LOGIN });
  } catch (err) {
    failed = true;
    console.error("❌ 登录测试失败：", err);
  } finally {
    await app2.evaluate(({ app }) => app.exit(0)).catch(() => {});
  }
}
server.close();
for (const w of writers) w.kill();
if (!failed) console.log("\n全部测试通过 ✅");
process.exit(failed ? 1 : 0);
