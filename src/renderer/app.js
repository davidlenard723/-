// 侧边栏界面逻辑。和系统、AI 接口的交互都通过 preload 暴露的 window.sidebar 完成。
import { countText } from "./count.js";
import { pastedImage, prepareImage } from "./image-input.js";
import { renderMarkdown } from "./markdown.js";
import { THINKING_LABELS, fitThinking, thinkingLevels } from "../shared/thinking.js";

const api = window.sidebar;
const $ = (id) => document.getElementById(id);

const ACTION_LABEL = { translate: "翻译", summarize: "总结", explain: "解释", chat: "提问" };
const CLIP_LABEL = "复制的文字会自动出现在这里，图片请按 Ctrl + V 粘贴";
const HISTORY_MAX = 20;
const COLLAPSE_CHARS = 280; // 用户消息超过这个长度时默认折叠

const SHORTCUT_LABELS = {
  toggle: "显示 / 隐藏侧边栏",
  quickAsk: "快速提问（打开并定位到输入框）",
  translate: "翻译剪贴板里的文字",
  summarize: "总结剪贴板里的文字",
  explain: "解释剪贴板里的文字",
};

// 常用字体：value 是保存到设置里的名字，stack 是实际使用的字体（找不到时依次往后退）
const FONT_PRESETS = [
  { value: "", label: "系统默认" },
  { value: "Microsoft YaHei", label: "微软雅黑", stack: '"Microsoft YaHei", "Microsoft YaHei UI", "PingFang SC", sans-serif' },
  { value: "DengXian", label: "等线", stack: '"DengXian", "PingFang SC", sans-serif' },
  { value: "SimHei", label: "黑体", stack: '"SimHei", "Heiti SC", "STHeiti", sans-serif' },
  { value: "SimSun", label: "宋体", stack: '"SimSun", "NSimSun", "Songti SC", "STSong", serif' },
  { value: "FangSong", label: "仿宋", stack: '"FangSong", "STFangsong", serif' },
  { value: "KaiTi", label: "楷体", stack: '"KaiTi", "Kaiti SC", "STKaiti", serif' },
  { value: "Source Han Sans SC", label: "思源黑体", stack: '"Source Han Sans SC", "Noto Sans CJK SC", "Noto Sans SC", sans-serif' },
  { value: "Source Han Serif SC", label: "思源宋体", stack: '"Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC", serif' },
  { value: "Segoe UI", label: "Segoe UI（英文）", stack: '"Segoe UI", "Microsoft YaHei", sans-serif' },
  { value: "Arial", label: "Arial（英文）", stack: 'Arial, "Microsoft YaHei", sans-serif' },
  { value: "Georgia", label: "Georgia（英文衬线）", stack: 'Georgia, "SimSun", serif' },
  { value: "Consolas", label: "Consolas（等宽）", stack: 'Consolas, "Cascadia Mono", ui-monospace, "Microsoft YaHei", monospace' },
];

let settings = {};
let fontSizeRange = [12, 24];
let installedFonts = null; // 本机已安装字体（第一次打开设置时读取）
let fontsFailed = false; // 读取失败时显示「重新读取」按钮
let fontDraft = { fontFamily: "", fontSize: 14 }; // 设置页里正在调整的字体
let account = null;
let loginEnabled = false;
let watching = true;
let busy = false;
let platform = "win32";
let defaultShortcuts = {};
let shortcutDraft = {}; // 设置页里正在编辑的快捷键
const clipHistory = []; // 最近复制的内容（只在内存里，关闭应用即清空）

// 历史页面：每次点「新对话」之前的整页内容算一个页面，保存在本机。
// page = { id, createdAt, updatedAt, items: [...] }，items 依次是：
//   { t: "user", tag, action, text, quote? } | { t: "ai", text, model, thinking, truncated, error } | { t: "divider" } | { t: "notice", text } | { t: "error", text }
let pages = [];
let page = null; // 当前页面；还没有任何消息时为 null
// 粘贴的图片：{ id, status: "reading" | "done" | "failed", blob, parts, toQuote, next }，没有图片时为 null。
// 识别出的文字放进复制内容框，之后和普通文字一样处理；next 是识别完成后要接着做的事。
let image = null;
let quote = ""; // 输入框上方正在引用的内容，随下一次提问一起发送

// 每个请求 id 对应的结果卡片和已收到的文字
const replies = new Map(); // id -> { el, text, frame, item, page }
const earlyDeltas = new Map(); // 在拿到 id 之前就到达的文字（极少见，做个保险）

// ---------- 初始化 ----------

async function init() {
  const info = await api.getSettings();
  settings = info.settings;
  watching = info.watching;
  account = info.account;
  loginEnabled = info.loginEnabled;
  platform = info.platform;
  defaultShortcuts = info.defaultShortcuts;
  if (info.fontSizeRange) fontSizeRange = info.fontSizeRange;
  applyAppearance(settings);

  fillSelect($("set-provider"), settings.providers.map((p) => [p.id, p.name]));
  fillSelect($("set-lang"), info.languages.map((l) => [l, l]));
  fillSelect($("quick-lang"), info.languages.map((l) => [l, l]));
  $("version").textContent = info.version;

  renderState();
  bindEvents();
  setupResizeGrips();
  showView(loginEnabled && !account ? "login" : "main");
  await loadPages();
}

function showView(name) {
  for (const v of ["login", "main", "settings"]) $(`view-${v}`).classList.toggle("hidden", v !== name);
  // 未登录时只保留标题栏上的隐藏按钮
  for (const id of ["btn-watch", "btn-pin", "btn-settings"]) $(id).classList.toggle("hidden", name === "login");
}

function fillSelect(select, options) {
  select.innerHTML = "";
  for (const [value, label] of options) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    select.appendChild(o);
  }
}

function currentProvider() {
  return settings.providers.find((p) => p.id === settings.provider) ?? settings.providers[0];
}

function renderState() {
  $("banner-key").classList.toggle("hidden", settings.hasApiKey);
  $("quick-lang").value = settings.targetLang;
  $("btn-pin").classList.toggle("off", !settings.pinned);
  $("btn-pin").title = settings.pinned ? "已置顶（点击取消）" : "未置顶（点击置顶）";
  $("btn-watch").classList.toggle("off", !watching);
  $("btn-watch").title = watching ? "正在监听剪贴板（点击暂停）" : "已暂停监听剪贴板（点击恢复）";
  $("watch-state").textContent = watching ? "监听中" : "已暂停";
  $("watch-state").classList.toggle("off", !watching);

  const sc = settings.shortcuts;
  $("btn-hide").title = sc.toggle ? `隐藏（${fmtAcc(sc.toggle)} 可随时呼出）` : "隐藏";
  renderPlaceholder();
  $("toolbar-hint").textContent = sc.quickAsk ? `${fmtAcc(sc.quickAsk)} 快速提问` : "";

  renderModelPicker();
  renderWelcomeShortcuts();
  fitBoxes();
}

function renderPlaceholder() {
  const sendHint = settings.sendKey === "ctrlEnter" ? "Ctrl + Enter 发送" : "Enter 发送，Shift + Enter 换行";
  $("followup").placeholder = `${quote ? "针对引用的内容提问…" : "输入问题…"}（${sendHint}）`;
}

function renderModelPicker() {
  const p = currentProvider();
  const models = [...new Set([settings.model, ...p.models].filter(Boolean))];
  fillSelect($("model-picker"), models.map((m) => [m, m]));
  $("model-picker").value = settings.model;
  $("model-picker").title = `${p.name} · ${settings.model}（点击切换模型）`;

  const has = fillThinking($("thinking-picker"), settings.thinking, p.type, settings.model);
  const box = $("thinking-picker").closest(".thinking-picker");
  box.classList.toggle("off", !has);
  box.title = has ? "思考等级：越高回答越仔细，但更慢、费用更高" : "这个模型没有思考等级可选";
}

/** 按模型支持的等级填充下拉框，返回这个模型是否有等级可选。 */
function fillThinking(select, level, type, model) {
  const levels = thinkingLevels(type, model);
  fillSelect(select, ["auto", ...levels].map((l) => [l, THINKING_LABELS[l]]));
  select.value = fitThinking(level, type, model);
  select.disabled = !levels.length;
  return levels.length > 0;
}

// 回答标题里的模型标签：实际用了某个思考等级时一并显示
const modelLabel = (model, thinking) => (thinking ? `${model} · 思考：${THINKING_LABELS[thinking] ?? thinking}` : model);

function renderWelcomeShortcuts() {
  const ul = $("welcome-shortcuts");
  ul.innerHTML = "";
  for (const [name, label] of Object.entries(SHORTCUT_LABELS)) {
    const acc = settings.shortcuts[name];
    if (!acc) continue;
    const li = el("li");
    li.appendChild(el("kbd", "", fmtAcc(acc)));
    li.appendChild(el("span", "", label));
    ul.appendChild(li);
  }
}

// ---------- 事件 ----------

function bindEvents() {
  document.querySelectorAll("[data-action]").forEach((btn) =>
    // 正在引用某条消息时，按钮处理的是引用的内容
    btn.addEventListener("click", () => {
      const { action } = btn.dataset;
      if (!quote && waitForImage(ACTION_LABEL[action], () => runAction(action, quote))) return;
      runAction(action, quote);
    }),
  );

  $("btn-send").addEventListener("click", sendFollowup);
  $("followup").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    const send = settings.sendKey === "ctrlEnter" ? e.ctrlKey || e.metaKey : !e.shiftKey;
    if (send) {
      e.preventDefault();
      sendFollowup();
    }
  });
  $("followup").addEventListener("input", autoGrow);
  $("btn-stop").addEventListener("click", () => api.stop());
  $("btn-new").addEventListener("click", clearOutput);
  $("btn-quote-clear").addEventListener("click", () => {
    setQuote("");
    $("followup").focus();
  });
  $("btn-clip-clear").addEventListener("click", () => {
    clearImage();
    $("source").value = "";
    $("clip-label").textContent = CLIP_LABEL;
  });
  $("btn-image-clear").addEventListener("click", clearImage);
  $("btn-image-retry").addEventListener("click", recognizeImage);
  // 在主界面的任何位置粘贴图片都可以；粘贴文字仍按原来的方式处理
  document.addEventListener("paste", (e) => {
    if ($("view-main").classList.contains("hidden")) return;
    const file = pastedImage(e.clipboardData);
    if (!file) return;
    e.preventDefault();
    // 在输入框里粘贴，说明想针对图片提问：识别出的文字同时作为引用
    addImage(file, { toQuote: document.activeElement === $("followup") });
  });
  api.onRecognizeDelta(({ id, text }) => {
    if (image?.id !== id || image.status !== "reading") return;
    const box = $("source");
    box.value += text;
    box.scrollTop = box.scrollHeight;
  });

  $("btn-history").addEventListener("click", (e) => {
    e.stopPropagation();
    const open = $("history").classList.toggle("hidden") === false;
    if (open) {
      switchTab("pages");
      renderPageList();
    }
  });
  document.querySelectorAll(".popover-tabs .tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));
  $("btn-pages-clear").addEventListener("click", async () => {
    if (!confirm("确定清空全部历史页面吗？清空后无法恢复。")) return;
    pages = await api.clearPages();
    if (page) clearOutput();
    renderPageList();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".history-wrap")) $("history").classList.add("hidden");
  });

  $("model-picker").addEventListener("change", async (e) => {
    settings = await api.saveSettings({ model: e.target.value });
    renderState();
  });
  $("thinking-picker").addEventListener("change", async (e) => {
    settings = await api.saveSettings({ thinking: e.target.value });
    renderState();
  });

  $("btn-watch").addEventListener("click", () => api.setWatching(!watching));
  $("btn-pin").addEventListener("click", async () => {
    settings = await api.saveSettings({ pinned: !settings.pinned });
    renderState();
  });
  $("btn-hide").addEventListener("click", () => api.hide());
  $("btn-settings").addEventListener("click", openSettings);
  $("btn-goto-settings").addEventListener("click", openSettings);
  $("quick-lang").addEventListener("change", async (e) => {
    settings = await api.saveSettings({ targetLang: e.target.value });
  });

  // 设置页
  $("btn-save").addEventListener("click", saveSettingsForm);
  $("btn-cancel").addEventListener("click", closeSettings);
  $("btn-test").addEventListener("click", async () => {
    $("test-result").textContent = "测试中…";
    const r = await api.testConnection(readProviderForm());
    $("test-result").textContent = (r.ok ? "✅ " : "❌ ") + r.message;
  });
  $("btn-models").addEventListener("click", fetchModels);
  $("model-search").addEventListener("input", () => renderModelList());
  $("set-model").addEventListener("input", () => renderModelList());
  $("set-thinking").addEventListener("change", (e) => (thinkingDraft = e.target.value));
  $("set-provider").addEventListener("change", (e) => fillProviderForm(e.target.value, true));
  $("btn-logs").addEventListener("click", () => api.openLogs());
  $("set-font").addEventListener("change", (e) => {
    fontDraft.fontFamily = e.target.value;
    renderFontForm();
  });
  $("set-fontsize").addEventListener("input", (e) => {
    fontDraft.fontSize = Number(e.target.value);
    renderFontForm();
  });
  $("btn-font-smaller").addEventListener("click", () => stepFontDraft(-1));
  $("btn-font-larger").addEventListener("click", () => stepFontDraft(1));
  $("btn-font-reload").addEventListener("click", () => loadInstalledFonts(true));
  $("btn-font-reset").addEventListener("click", () => {
    fontDraft = { fontFamily: "", fontSize: 14 };
    renderFontForm();
  });
  api.onFontStep(quickFontStep);
  // 正常情况下主进程会先拦截这几个组合键；这里兜底，保证页面收到时也能调整
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const step = { Equal: 1, NumpadAdd: 1, Minus: -1, NumpadSubtract: -1, Digit0: 0, Numpad0: 0 }[e.code];
    if (step === undefined || e.target.classList?.contains("shortcut-input")) return;
    e.preventDefault();
    quickFontStep(step);
  });
  // Ctrl + 滚轮调整字号
  window.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY) quickFontStep(e.deltaY < 0 ? 1 : -1);
    },
    { passive: false },
  );
  $("btn-shortcut-reset").addEventListener("click", () => {
    shortcutDraft = { ...defaultShortcuts };
    renderShortcutList();
  });

  // 登录
  $("btn-login").addEventListener("click", login);
  $("btn-login-cancel").addEventListener("click", () => api.cancelLogin());
  $("btn-logout").addEventListener("click", async () => {
    await api.logout();
    account = null;
    clearImage();
    clearOutput();
    pages = [];
    renderPageList();
    showView("login");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) {
      if (!$("history").classList.contains("hidden")) $("history").classList.add("hidden");
      else if (!$("view-settings").classList.contains("hidden")) closeSettings();
      else api.hide();
    }
  });

  api.onClipboard(onClipboard);
  api.onWatching((on) => {
    watching = on;
    renderState();
  });
  api.onDelta(({ id, text }) => appendDelta(id, text));
  api.onDone(onDone);
  api.onError(onError);
  api.onNotice(({ id, message }) => {
    const r = replies.get(id);
    const n = el("div", "msg notice", message);
    if (r) {
      r.el.before(n);
      const i = r.page.items.indexOf(r.item);
      r.page.items.splice(i >= 0 ? i : r.page.items.length, 0, { t: "notice", text: message });
    } else {
      $("output").appendChild(n);
      record({ t: "notice", text: message });
    }
  });
  api.onOpenSettings(() => {
    if (!(loginEnabled && !account)) openSettings();
  });
  api.onQuickAsk(() => {
    if (loginEnabled && !account) return;
    showView("main");
    $("followup").focus();
  });
  api.onShortcutAction(({ action, text, image: bytes }) => {
    if (loginEnabled && !account) return;
    showView("main");
    if (!text && bytes) {
      addImage(new Blob([bytes]), { next: { label: ACTION_LABEL[action], run: () => runAction(action) } });
      return;
    }
    if (!text) {
      flash($("clip-card"));
      $("clip-label").textContent = "剪贴板里没有文字，先复制一段再按快捷键";
      return;
    }
    setClip(text, Date.now(), "剪贴板");
    runAction(action);
  });
}

// ---------- 剪贴板 ----------

function setClip(text, at, prefix = "最新复制") {
  clearImage();
  fillSource(text, at, prefix);
}

function fillSource(text, at, prefix) {
  $("source").value = text;
  const { words, chars } = countText(text);
  $("clip-label").textContent = `${prefix} · ${formatTime(at)} · ${words} 字 · ${chars} 字符`;
  flash($("clip-card"));
}

// ---------- 图片 ----------

async function addImage(blob, { toQuote = false, next = null } = {}) {
  clearImage();
  const img = { id: crypto.randomUUID(), status: "reading", blob, parts: null, toQuote, next };
  image = img;
  $("source").value = "";
  $("clip-label").textContent = `图片 · ${formatTime(Date.now())}`;
  $("image-thumb").removeAttribute("src");
  flash($("clip-card"));
  renderImage();
  try {
    const { thumb, parts } = await prepareImage(blob);
    if (image !== img) return;
    img.parts = parts;
    $("image-thumb").src = thumb;
  } catch {
    if (image === img) failImage("这张图片打不开，可能是格式不支持。请截图后再粘贴。", false);
    return;
  }
  await recognizeImage();
}

async function recognizeImage() {
  const img = image;
  if (!img?.parts) return;
  img.id = crypto.randomUUID(); // 重试时换一个编号，避免混入上一次还没到的文字
  img.status = "reading";
  $("source").value = "";
  renderImage();
  const r = await api.recognize(img.id, img.parts);
  if (image !== img) return; // 识别期间换了图片或复制了新内容
  if (!r.ok) {
    failImage(r.message);
    return;
  }
  img.status = "done";
  fillSource(r.text, Date.now(), "图片文字");
  if (img.toQuote) setQuote(r.text);
  renderImage(r.truncated ? "文字太多，只识别出前面的部分" : "已识别出文字，可以先修改，再翻译或总结");
  const { next } = img;
  img.next = null;
  next?.run();
}

function failImage(message, canRetry = true) {
  image.status = "failed";
  image.next = null;
  $("source").value = "";
  renderImage(message, canRetry);
}

/** 图片还没识别好时，先记下要做的事，识别完成后自动继续。返回 true 表示需要等。 */
function waitForImage(label, run) {
  if (!image || image.status === "done") return false;
  if (image.status === "failed") {
    // 识别失败后用户自己输入了文字：直接处理输入的文字
    if ($("source").value.trim() || !image.parts) return false;
    image.next = { label, run };
    recognizeImage();
    return true;
  }
  image.next = { label, run };
  renderImage();
  return true;
}

function renderImage(message = "", canRetry = false) {
  const { status, next } = image ?? {};
  const stick = isNearBottom();
  const card = $("image-card");
  card.classList.toggle("hidden", !image);
  card.classList.toggle("reading", status === "reading");
  card.classList.toggle("failed", status === "failed");
  $("source").readOnly = status === "reading"; // 文字还在陆续写入，先不让改
  $("btn-image-retry").classList.toggle("hidden", !canRetry);
  $("image-status").textContent = message || (next ? `正在识别文字，完成后自动${next.label}…` : "正在识别图片里的文字…");
  fitBoxes();
  if (stick) scrollToBottom(true);
}

/** 移除图片；已经识别出的文字保留在框里。 */
function clearImage() {
  if (!image) return;
  if (image.status === "reading") {
    api.stopRecognize();
    $("source").value = "";
    $("clip-label").textContent = CLIP_LABEL;
  }
  image = null;
  renderImage();
}

function onClipboard({ text, at }) {
  setClip(text, at);
  addHistory(text, at);
  if (settings.autoAction && settings.autoAction !== "none" && settings.hasApiKey) {
    runAction(settings.autoAction);
  }
}

function addHistory(text, at) {
  const i = clipHistory.findIndex((h) => h.text === text);
  if (i >= 0) clipHistory.splice(i, 1);
  clipHistory.unshift({ text, at });
  clipHistory.length = Math.min(clipHistory.length, HISTORY_MAX);

  const list = $("history-list");
  list.innerHTML = "";
  for (const h of clipHistory) {
    const li = el("li");
    li.appendChild(el("span", "time", formatTime(h.at)));
    li.appendChild(el("span", "text", h.text.replace(/\s+/g, " ").slice(0, 80)));
    li.title = h.text.slice(0, 500);
    li.addEventListener("click", () => {
      setClip(h.text, h.at, "复制于");
      $("history").classList.add("hidden");
    });
    list.appendChild(li);
  }
  $("clip-count").textContent = clipHistory.length ? `(${clipHistory.length})` : "";
  $("history-empty").classList.toggle("hidden", clipHistory.length > 0);
}

// ---------- 请求 AI ----------

async function runAction(action, quoted = "") {
  // 依次处理：引用的内容、复制的内容、输入框里的文字
  let text = quoted.trim() || $("source").value.trim();
  if (!text && $("followup").value.trim()) {
    text = $("followup").value.trim();
    $("followup").value = "";
    autoGrow();
  }
  if (!text) {
    $("source").focus();
    flash($("clip-card"));
    return;
  }
  if (!settings.hasApiKey) {
    openSettings();
    return;
  }
  if (quoted) setQuote("");
  startDivider();
  addUserMessage(ACTION_LABEL[action], text);
  record({ t: "user", tag: ACTION_LABEL[action], action, text });
  await ask(action, text);
}

async function sendFollowup() {
  const text = $("followup").value.trim();
  if (!text) {
    $("followup").focus();
    return;
  }
  // 在输入框里粘贴了图片还没识别完就发送：等识别好了，带着图片里的文字一起发
  if (!quote && image?.toQuote && image.status === "reading") {
    waitForImage("发送", sendFollowup);
    return;
  }
  if (!settings.hasApiKey) {
    openSettings();
    return;
  }
  const quoted = quote;
  $("followup").value = "";
  setQuote("");
  addUserMessage(null, text, quoted);
  record({ t: "user", tag: null, action: "chat", text, ...(quoted ? { quote: quoted } : {}) });
  await ask("chat", text, quoted);
}

function assistantEl(model) {
  const replyEl = el("div", "msg assistant");
  const head = el("div", "head");
  head.appendChild(el("span", "avatar", "AI"));
  head.appendChild(el("span", "name", "AI 侧边栏"));
  head.appendChild(el("span", "badge model", model));
  replyEl.appendChild(head);
  replyEl.appendChild(el("div", "body"));
  return replyEl;
}

// 只有图标的小按钮，鼠标移上去显示深色文字提示
function actionButton(name, iconId, label, onClick) {
  const btn = el("button", `ghost act act-${name}`);
  const setLabel = (text) => {
    btn.dataset.tip = text;
    btn.setAttribute("aria-label", text);
  };
  setLabel(label);
  btn.appendChild(icon(iconId));
  btn.addEventListener("click", () => onClick(btn, setLabel));
  return btn;
}

// 每条消息下方的「复制」「引用」按钮，提问和回答都有
function messageActions(text) {
  const box = el("div", "actions");
  let timer = 0;
  box.appendChild(
    actionButton("copy", "i-copy", "复制", async (btn, setLabel) => {
      await api.copy(text);
      const show = (iconId, label, done) => {
        btn.replaceChildren(icon(iconId));
        setLabel(label);
        btn.classList.toggle("done", done);
      };
      show("i-check", "已复制", true);
      clearTimeout(timer);
      timer = setTimeout(() => show("i-copy", "复制", false), 1200);
    }),
  );
  box.appendChild(
    actionButton("quote", "i-quote", "引用", () => {
      setQuote(text);
      $("followup").focus();
    }),
  );
  return box;
}

// 引用的预览：去掉加粗、标题、列表等 Markdown 符号，压成一段（发送时仍用原文）
function quotePreview(text) {
  return text
    .replace(/\*\*/g, "")
    .replace(/^\s*(?:#{1,6}|[-*])\s+/gm, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** 设置（或用空字符串取消）输入框上方的引用。 */
function setQuote(text) {
  quote = text.trim();
  const stick = isNearBottom();
  $("quote-text").textContent = quotePreview(quote);
  $("quote-text").title = quote.slice(0, 500);
  $("quote-card").classList.toggle("hidden", !quote);
  renderPlaceholder();
  autoGrow(); // 引用占了高度，重新分配两个文本框和对话区的空间
  if (stick) scrollToBottom(true);
}

// 回答下方的操作按钮和截断提示
function addReplyMeta(replyEl, text, truncated) {
  const meta = el("div", "meta");
  meta.appendChild(messageActions(text));
  if (truncated) meta.appendChild(el("span", "", "回答太长被截断了，可以追问“继续”。"));
  replyEl.appendChild(meta);
}

async function ask(action, text, quoted = "") {
  $("empty-tip").classList.add("hidden");
  const replyEl = assistantEl(settings.model);
  replyEl.classList.add("streaming");
  replyEl.querySelector(".body").appendChild(el("span", "typing"));
  $("output").appendChild(replyEl);
  scrollToBottom(true);
  setBusy(true);
  const item = { t: "ai", text: "", model: settings.model };
  const itemPage = record(item, false); // 回答完成后再保存

  const id = await api.ask(action, text, quoted);
  replies.set(id, { el: replyEl, text: "", frame: 0, item, page: itemPage });
  if (earlyDeltas.has(id)) {
    appendDelta(id, earlyDeltas.get(id));
    earlyDeltas.delete(id);
  }
}

function appendDelta(id, delta) {
  const r = replies.get(id);
  if (!r) {
    earlyDeltas.set(id, (earlyDeltas.get(id) ?? "") + delta);
    return;
  }
  r.text += delta;
  // 每帧最多渲染一次，避免长文本时卡顿
  if (!r.frame) {
    r.frame = requestAnimationFrame(() => {
      r.frame = 0;
      const stick = isNearBottom();
      r.el.querySelector(".body").innerHTML = renderMarkdown(r.text);
      if (stick) scrollToBottom();
    });
  }
}

function onDone({ id, truncated, servedBy, thinking }) {
  const r = replies.get(id);
  if (!r) return;
  cancelAnimationFrame(r.frame);
  r.el.querySelector(".body").innerHTML = renderMarkdown(r.text);
  r.el.classList.remove("streaming");
  r.el.querySelector(".badge.model").textContent = modelLabel(servedBy || r.item.model, thinking);
  addReplyMeta(r.el, r.text, truncated);

  Object.assign(r.item, { text: r.text, truncated: Boolean(truncated) }, servedBy ? { model: servedBy } : {}, thinking ? { thinking } : {});
  persist(r.page);
  finishRequest(id);
}

function onError({ id, message, needKey, cancelled }) {
  const r = replies.get(id);
  if (r) {
    cancelAnimationFrame(r.frame);
    if (cancelled) {
      const i = r.page.items.indexOf(r.item);
      if (i >= 0) r.page.items.splice(i, 1);
    }
    else Object.assign(r.item, { text: r.text, error: message });
    persist(r.page);
    if (cancelled) {
      r.el.remove();
    } else {
      r.el.classList.remove("streaming");
      // 已经生成的部分保留，下面附上错误信息
      if (!r.text) {
        r.el.classList.add("error");
        r.el.querySelector(".body").textContent = message;
      } else {
        r.el.appendChild(el("div", "meta", message));
      }
    }
  } else if (!cancelled) {
    $("output").appendChild(el("div", "msg error", message));
    record({ t: "error", text: message });
  }
  if (needKey) {
    settings.hasApiKey = false;
    renderState();
  }
  finishRequest(id);
}

function finishRequest(id) {
  replies.delete(id);
  setBusy(replies.size > 0);
  scrollToBottom();
}

function setBusy(b) {
  busy = b;
  $("btn-send").classList.toggle("hidden", b);
  $("btn-stop").classList.toggle("hidden", !b);
}

// ---------- 对话区 ----------

function addUserMessage(tag, text, quoted = "") {
  $("empty-tip").classList.add("hidden");
  const m = el("div", "msg user");
  const bubble = el("div", "bubble");
  if (tag) bubble.appendChild(el("span", "tag", tag));
  if (quoted) {
    const q = el("div", "quoted", quotePreview(quoted));
    q.title = quoted.slice(0, 500);
    bubble.appendChild(q);
  }
  const body = el("div", "text", text);
  bubble.appendChild(body);
  if (text.length > COLLAPSE_CHARS) {
    body.classList.add("collapsed");
    const more = el("button", "link more", "展开全文");
    more.addEventListener("click", () => {
      const collapsed = body.classList.toggle("collapsed");
      more.textContent = collapsed ? "展开全文" : "收起";
    });
    bubble.appendChild(more);
  }
  m.appendChild(bubble);
  m.appendChild(messageActions(text));
  $("output").appendChild(m);
}

function startDivider() {
  const hasMessages = $("output").querySelector(".msg");
  if (hasMessages) {
    $("output").appendChild(el("div", "divider", "新任务"));
    record({ t: "divider" }, false);
  }
}

function clearView() {
  $("output").querySelectorAll(".msg, .divider").forEach((n) => n.remove());
  $("empty-tip").classList.remove("hidden");
}

// 新对话：当前页面已经保存在历史里，界面换成一张空白页
function clearOutput() {
  if (busy) api.stop();
  api.reset();
  page = null;
  setQuote("");
  clearView();
}

// ---------- 历史页面 ----------

async function loadPages() {
  try {
    pages = await api.listPages();
  } catch {
    pages = [];
  }
  renderPageList();
}

/** 把一条消息记到当前页面（没有页面就新建一页）。返回所在页面。 */
function record(item, save = true) {
  if (!page) {
    const now = Date.now();
    page = { id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`, createdAt: now, updatedAt: now, items: [] };
  }
  page.items.push(item);
  if (save) persist(page);
  return page;
}

function persist(p) {
  p.updatedAt = Date.now();
  // 还在生成中的回答先不存（完成或出错时会再保存一次）
  const items = p.items.filter((it) => !(it.t === "ai" && !it.text && !it.error));
  if (!items.some((it) => it.t === "user")) return;
  const snapshot = { ...p, items };
  pages = [snapshot, ...pages.filter((x) => x.id !== p.id)];
  api.savePage(snapshot).catch(() => {});
  if (!$("history").classList.contains("hidden")) renderPageList();
}

function switchTab(name) {
  document.querySelectorAll(".popover-tabs .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  $("tab-pages").classList.toggle("hidden", name !== "pages");
  $("tab-clips").classList.toggle("hidden", name !== "clips");
}

function pageTitle(p) {
  const first = p.items.find((it) => it.t === "user");
  return { tag: first?.tag ?? "", text: (first?.text ?? "").replace(/\s+/g, " ").slice(0, 80) };
}

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86400000);
  if (diff === 0) return "今天";
  if (diff === 1) return "昨天";
  if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function renderPageList() {
  const list = $("page-list");
  list.innerHTML = "";
  let lastDay = "";
  for (const p of pages) {
    const day = dayLabel(p.updatedAt);
    if (day !== lastDay) {
      list.appendChild(el("li", "page-group", day));
      lastDay = day;
    }
    const { tag, text } = pageTitle(p);
    const tasks = p.items.filter((it) => it.t === "user").length;
    const li = el("li", "page" + (page && p.id === page.id ? " current" : ""));
    li.dataset.id = p.id;
    const title = el("div", "title");
    if (tag) title.appendChild(el("span", "tag", tag));
    title.appendChild(document.createTextNode(text || "（空白）"));
    li.appendChild(title);
    const sub = `${formatTime(p.updatedAt)} · ${tasks} 条提问` + (page && p.id === page.id ? " · 当前页面" : "");
    li.appendChild(el("div", "sub", sub));
    li.title = text;
    const del = el("button", "icon-btn small del");
    del.title = "删除这个页面";
    del.appendChild(icon("i-trash"));
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      pages = await api.deletePage(p.id);
      if (page && page.id === p.id) clearOutput();
      renderPageList();
    });
    li.appendChild(del);
    li.addEventListener("click", () => openPage(p.id));
    list.appendChild(li);
  }
  $("pages-empty").classList.toggle("hidden", pages.length > 0);
  $("btn-pages-clear").classList.toggle("hidden", pages.length === 0);
}

/** 打开一个历史页面：整页内容原样显示，可以接着追问。 */
function openPage(id) {
  $("history").classList.add("hidden");
  if (page && page.id === id) return;
  const p = pages.find((x) => x.id === id);
  if (!p) return;
  if (busy) api.stop();
  // 页面对象复制一份，之后在这一页上的新消息会更新同一条历史
  page = { ...p, items: p.items.map((it) => ({ ...it })) };
  setQuote("");
  clearView();
  for (const it of page.items) {
    if (it.t === "user") addUserMessage(it.tag, it.text, it.quote);
    else if (it.t === "divider") $("output").appendChild(el("div", "divider", "新任务"));
    else if (it.t === "notice") $("output").appendChild(el("div", "msg notice", it.text));
    else if (it.t === "error") $("output").appendChild(el("div", "msg error", it.text));
    else if (it.t === "ai") {
      const replyEl = assistantEl(modelLabel(it.model ?? "", it.thinking));
      const body = replyEl.querySelector(".body");
      if (it.text) {
        body.innerHTML = renderMarkdown(it.text);
        if (it.error) replyEl.appendChild(el("div", "meta", it.error));
        else addReplyMeta(replyEl, it.text, it.truncated);
      } else {
        replyEl.classList.add("error");
        body.textContent = it.error ?? "";
      }
      $("output").appendChild(replyEl);
    }
  }
  $("empty-tip").classList.toggle("hidden", page.items.length > 0);
  $("output").scrollTop = $("output").scrollHeight;

  // 追问接着这一页最后一个任务继续：把最后一个翻译/总结/解释任务开始之后的问答交给主进程
  const turns = [];
  for (let i = 0; i < page.items.length; i++) {
    const it = page.items[i];
    if (it.t !== "user") continue;
    if (it.action !== "chat") turns.length = 0;
    const reply = page.items.slice(i + 1).find((x) => x.t === "ai" || x.t === "user");
    if (reply?.t === "ai" && reply.text && !reply.error) turns.push({ action: it.action, text: it.text, quote: it.quote, reply: reply.text });
  }
  api.restore(turns);
}

function isNearBottom() {
  const o = $("output");
  return o.scrollHeight - o.scrollTop - o.clientHeight < 80;
}

function scrollToBottom(force = false) {
  const o = $("output");
  if (force || isNearBottom()) o.scrollTop = o.scrollHeight;
}

// ---------- 登录 ----------

async function login() {
  $("btn-login").disabled = true;
  $("btn-login-cancel").classList.remove("hidden");
  $("login-status").textContent = "已在浏览器中打开 Google 登录页，请在浏览器里完成登录…";
  const r = await api.login();
  $("btn-login").disabled = false;
  $("btn-login-cancel").classList.add("hidden");
  if (r.ok) {
    account = r.account;
    $("login-status").textContent = "";
    showView("main");
    await loadPages(); // 每个账号有自己的历史页面
  } else {
    $("login-status").textContent = r.message;
  }
}

function renderAccount() {
  $("account-row").classList.toggle("hidden", !(loginEnabled && account));
  if (!account) return;
  $("account-name").textContent = account.name;
  $("account-email").textContent = account.email;
  if (account.picture) $("account-avatar").src = account.picture;
}

// ---------- 设置 ----------

let modelOptions = []; // 设置页模型列表
let thinkingDraft = "auto"; // 设置页里正在选择的思考等级

function fillProviderForm(providerId, autoFetch = false) {
  const p = settings.providers.find((x) => x.id === providerId);
  $("set-provider").value = p.id;
  $("field-baseurl").classList.toggle("hidden", p.official);
  $("set-baseurl").value = p.baseURL;
  $("set-model").value = p.model;
  $("set-key").value = "";
  $("key-hint").textContent = (p.hasApiKey ? "已保存（出于安全不显示），留空表示不修改。" : "") + p.keyHint;
  $("test-result").textContent = "";
  $("model-search").value = "";
  modelOptions = p.models;
  $("models-result").textContent = p.modelsFetched ? `已从接口获取 ${p.models.length} 个模型` : p.models.length ? "下面是常用模型，点上方按钮获取全部" : "";
  renderModelList();
  // 已经有 key 但还没获取过列表：自动获取一次
  if (autoFetch && p.hasApiKey && !p.modelsFetched && (p.official || p.baseURL)) fetchModels();
}

async function fetchModels() {
  $("models-result").textContent = "正在获取…";
  $("btn-models").disabled = true;
  const form = readProviderForm();
  const r = await api.listModels(form);
  $("btn-models").disabled = false;
  $("models-result").textContent = (r.ok ? "✅ " : "❌ ") + r.message;
  if (r.ok && $("set-provider").value === form.provider) {
    modelOptions = r.models;
    const p = settings.providers.find((x) => x.id === form.provider);
    p.models = r.models;
    p.modelsFetched = true;
    renderModelList();
  }
}

function renderModelList() {
  const list = $("model-list");
  const current = $("set-model").value.trim();
  const q = $("model-search").value.trim().toLowerCase();
  $("model-search").classList.toggle("hidden", modelOptions.length <= 10);
  list.innerHTML = "";
  const shown = modelOptions.filter((m) => !q || m.toLowerCase().includes(q));
  for (const m of shown) {
    const li = el("li", m === current ? "selected" : "", m);
    li.dataset.model = m;
    li.addEventListener("click", () => {
      $("set-model").value = m;
      renderModelList();
    });
    list.appendChild(li);
  }
  list.classList.toggle("hidden", shown.length === 0);

  // 可选的思考等级跟着模型变
  const { type } = settings.providers.find((x) => x.id === $("set-provider").value);
  $("thinking-hint").textContent = fillThinking($("set-thinking"), thinkingDraft, type, current)
    ? "等级越高回答越仔细，但更慢、费用更高。选「自动」时按软件或模型的默认方式处理。输入框旁也能随时切换。"
    : "这个模型没有思考等级可选。";
}

function readProviderForm() {
  const p = settings.providers.find((x) => x.id === $("set-provider").value);
  return {
    provider: p.id,
    ...(p.official ? {} : { baseURL: $("set-baseurl").value }),
    model: $("set-model").value,
    apiKey: $("set-key").value,
  };
}

// 快捷键录制
function renderShortcutList(status = settings.shortcutStatus ?? {}) {
  const box = $("shortcut-list");
  box.innerHTML = "";
  for (const [name, label] of Object.entries(SHORTCUT_LABELS)) {
    const row = el("div", "shortcut-row");
    row.appendChild(el("span", "label", label));
    const input = el("input", "shortcut-input");
    input.type = "text";
    input.readOnly = true;
    input.dataset.name = name;
    input.value = shortcutDraft[name] ? fmtAcc(shortcutDraft[name]) : "";
    input.placeholder = "未启用";
    input.addEventListener("focus", () => (input.placeholder = "请按下组合键…"));
    input.addEventListener("blur", () => (input.placeholder = "未启用"));
    input.addEventListener("keydown", (e) => recordShortcut(e, name));
    row.appendChild(input);
    const state = el("span", "state");
    const dup = shortcutDraft[name] && Object.entries(shortcutDraft).some(([k, v]) => k !== name && v === shortcutDraft[name]);
    if (dup) state.textContent = "重复";
    else if (status[name] === "conflict" && shortcutDraft[name] === settings.shortcuts[name]) state.textContent = "被占用";
    else if (status[name] === "invalid" && shortcutDraft[name] === settings.shortcuts[name]) state.textContent = "无效";
    state.classList.toggle("bad", Boolean(state.textContent));
    row.appendChild(state);
    box.appendChild(row);
  }
}

const KEY_NAMES = {
  Space: "Space", Enter: "Enter", Tab: "Tab", Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]",
  Backslash: "\\", Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", ArrowUp: "Up", ArrowDown: "Down",
  ArrowLeft: "Left", ArrowRight: "Right", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", Insert: "Insert",
};

function recordShortcut(e, name) {
  e.preventDefault();
  e.stopPropagation();
  if (e.key === "Escape") {
    e.target.blur();
    return;
  }
  const mods = [];
  if (platform === "darwin") {
    if (e.metaKey) mods.push("CommandOrControl");
    if (e.ctrlKey) mods.push("Control");
  } else if (e.ctrlKey) mods.push("CommandOrControl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (!mods.length && (e.key === "Backspace" || e.key === "Delete")) {
    shortcutDraft[name] = "";
    renderShortcutList();
    return;
  }
  let key = null;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (/^F\d{1,2}$/.test(e.code)) key = e.code;
  else if (/^Numpad\d$/.test(e.code)) key = "num" + e.code.slice(6);
  else if (KEY_NAMES[e.code]) key = KEY_NAMES[e.code];
  if (!key) return; // 只按了修饰键，继续等
  if (!mods.length && !/^F\d/.test(key)) return; // 普通按键必须配合 Ctrl/Alt/Shift，避免影响正常打字
  shortcutDraft[name] = [...mods, key].join("+");
  renderShortcutList();
  document.querySelector(`.shortcut-input[data-name="${name}"]`)?.focus();
}

function fmtAcc(acc) {
  if (!acc) return "";
  const mac = platform === "darwin";
  return acc
    .replace("CommandOrControl", mac ? "⌘" : "Ctrl")
    .replace("Control", mac ? "⌃" : "Ctrl")
    .replace("Alt", mac ? "⌥" : "Alt")
    .split("+")
    .join(" + ");
}

function openSettings() {
  renderAccount();
  thinkingDraft = settings.thinking;
  fillProviderForm(settings.provider, true);
  $("set-lang").value = settings.targetLang;
  $("set-auto").value = settings.autoAction;
  $("set-popup").checked = settings.popupOnCopy;
  $("set-login").checked = settings.openAtLogin;
  $("set-sendkey").value = settings.sendKey;
  shortcutDraft = { ...settings.shortcuts };
  renderShortcutList();
  fontDraft = { fontFamily: settings.fontFamily, fontSize: settings.fontSize };
  renderFontForm();
  loadInstalledFonts();
  $("save-result").textContent = "";
  showView("settings");
}

function closeSettings() {
  applyAppearance(settings); // 没保存的字体预览恢复原样
  showView("main");
  renderState();
}

async function saveSettingsForm() {
  const before = { ...settings.shortcuts };
  settings = await api.saveSettings({
    ...readProviderForm(),
    thinking: thinkingDraft,
    targetLang: $("set-lang").value,
    autoAction: $("set-auto").value,
    popupOnCopy: $("set-popup").checked,
    openAtLogin: $("set-login").checked,
    sendKey: $("set-sendkey").value,
    shortcuts: shortcutDraft,
    fontFamily: fontDraft.fontFamily,
    fontSize: fontDraft.fontSize,
  });
  applyAppearance(settings);
  // 这次改过、但注册不上的快捷键（没改动的不拦着保存）
  const bad = Object.entries(settings.shortcutStatus ?? {}).filter(
    ([name, s]) => (s === "conflict" || s === "invalid") && settings.shortcuts[name] !== before[name],
  );
  if (bad.length) {
    // 有快捷键注册不上：留在设置页，标出来
    renderShortcutList();
    $("save-result").textContent = `已保存，但有 ${bad.length} 个快捷键被其他软件占用或无效，请换一个组合`;
    return;
  }
  $("save-result").textContent = "已保存 ✅";
  setTimeout(closeSettings, 500);
}

// ---------- 字体与字号 ----------

function clampFontSize(n) {
  const [min, max] = fontSizeRange;
  return Math.min(max, Math.max(min, Math.round(Number(n) || 14)));
}

/** 字体名 → CSS font-family。常用字体带上备选；其他字体后面接上系统默认字体，缺字时不会变成方块。 */
function fontStack(name) {
  if (!name) return "var(--font-default)";
  const preset = FONT_PRESETS.find((f) => f.value === name);
  if (preset) return `${preset.stack}`;
  return `"${name.replace(/["\\]/g, "")}", var(--font-default)`;
}

/** 把字体和字号应用到整个界面。 */
function applyAppearance({ fontFamily, fontSize }) {
  const root = document.documentElement;
  root.style.setProperty("--font-ui", fontStack(fontFamily));
  root.style.fontSize = `${clampFontSize(fontSize)}px`;
  fitBoxes();
}

function renderFontForm() {
  const select = $("set-font");
  select.innerHTML = "";
  const common = document.createElement("optgroup");
  common.label = "常用字体";
  for (const f of FONT_PRESETS) {
    const o = el("option", "", f.label);
    o.value = f.value;
    if (f.stack) o.style.fontFamily = f.stack;
    common.appendChild(o);
  }
  select.appendChild(common);
  const presetNames = new Set(FONT_PRESETS.map((f) => f.value));
  const others = (installedFonts ?? []).filter((n) => !presetNames.has(n));
  // 保存过的字体如果不在列表里（比如还没读到本机字体），也要能显示出来
  if (fontDraft.fontFamily && !presetNames.has(fontDraft.fontFamily) && !others.includes(fontDraft.fontFamily)) {
    others.unshift(fontDraft.fontFamily);
  }
  if (others.length) {
    const group = document.createElement("optgroup");
    group.label = "本机已安装的字体";
    for (const name of others) {
      const o = el("option", "", name);
      o.value = name;
      group.appendChild(o);
    }
    select.appendChild(group);
  }
  select.value = fontDraft.fontFamily;
  $("font-hint").textContent =
    installedFonts === null ? "正在读取本机字体…" : installedFonts.length ? `本机共有 ${installedFonts.length} 种字体可选` : "";
  $("btn-font-reload").classList.toggle("hidden", !fontsFailed);

  const [min, max] = fontSizeRange;
  const slider = $("set-fontsize");
  slider.min = min;
  slider.max = max;
  slider.value = fontDraft.fontSize;
  $("fontsize-value").textContent = `${fontDraft.fontSize}${fontDraft.fontSize === 14 ? "（默认）" : ""}`;
  $("btn-font-smaller").disabled = fontDraft.fontSize <= min;
  $("btn-font-larger").disabled = fontDraft.fontSize >= max;
  applyAppearance(fontDraft); // 立即预览
}

function stepFontDraft(step) {
  fontDraft.fontSize = step === 0 ? 14 : clampFontSize(fontDraft.fontSize + step);
  renderFontForm();
}

/** 读取本机已安装的字体（Chromium 的 Local Font Access）。读不到就只显示常用字体。 */
async function loadInstalledFonts(retry = false) {
  if (installedFonts !== null && !retry) return;
  fontsFailed = false;
  try {
    if (typeof window.queryLocalFonts !== "function") throw new Error("不支持");
    const fonts = await window.queryLocalFonts();
    installedFonts = [...new Set(fonts.map((f) => f.family).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
    fontsFailed = installedFonts.length === 0;
  } catch (err) {
    console.warn("读取本机字体失败", err);
    installedFonts = [];
    fontsFailed = true;
  }
  if (!$("view-settings").classList.contains("hidden")) renderFontForm();
}

let fontSaveTimer = 0;
/** 快速调整字号（Ctrl + 滚轮 / Ctrl + = - 0）。在设置页里只改预览，在主界面直接保存。 */
function quickFontStep(step) {
  if (!$("view-settings").classList.contains("hidden")) {
    stepFontDraft(step);
    showToast(`字号 ${fontDraft.fontSize}`);
    return;
  }
  const size = step === 0 ? 14 : clampFontSize(settings.fontSize + step);
  showToast(`字号 ${size}${size === 14 ? "（默认）" : ""}`);
  if (size === settings.fontSize) return;
  settings.fontSize = size;
  applyAppearance(settings);
  clearTimeout(fontSaveTimer);
  fontSaveTimer = setTimeout(async () => {
    const saved = await api.saveSettings({ fontSize: settings.fontSize });
    settings = { ...settings, fontSize: saved.fontSize };
  }, 400);
}

let toastTimer = 0;
function showToast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 1200);
}

// ---------- 小工具 ----------

function el(tag, className = "", text = "") {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

function icon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.appendChild(use);
  return svg;
}

function formatTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function flash(node) {
  node.classList.remove("flash");
  void node.offsetWidth; // 重新触发动画
  node.classList.add("flash");
}

// ---------- 文本框高度 ----------
// 复制内容框和输入框都可以拖动上边缘调整高度，松手后记住。
// settings.sourceHeight / followupHeight 为 0 时用默认高度（输入框随内容自动增高）。

const CHAT_MIN_HEIGHT = 120; // 对话区至少保留的高度，避免被两个框挤没
const BOXES = { source: "sourceHeight", followup: "followupHeight" };

function autoGrow() {
  if (!settings.followupHeight) {
    const t = $("followup");
    t.style.height = "auto";
    t.style.height = Math.min(Math.max(t.scrollHeight, 44), 160) + "px";
  }
  fitBoxes();
}

const boxMinHeight = (box) => parseFloat(getComputedStyle(box).minHeight) || 0;

/** 按保存的高度显示两个框；窗口放不下时按比例收缩（不改动保存的值）。 */
function fitBoxes() {
  if (!$("view-main").clientHeight) return; // 主界面没显示时量不到尺寸
  const boxes = Object.entries(BOXES)
    .filter(([, key]) => settings[key])
    .map(([id, key]) => ({ box: $(id), min: boxMinHeight($(id)), want: settings[key] }));
  if (!boxes.length) return;

  const chat = $("output");
  const stick = isNearBottom();
  const top = chat.scrollTop;
  // 先都缩到最小，看对话区能让出多少空间，再分给两个框
  for (const b of boxes) b.box.style.height = `${b.min}px`;
  const room = Math.max(0, chat.offsetHeight - CHAT_MIN_HEIGHT);
  const extra = boxes.reduce((sum, b) => sum + Math.max(0, b.want - b.min), 0);
  const scale = extra > room ? room / extra : 1;
  for (const b of boxes) b.box.style.height = `${Math.floor(b.min + Math.max(0, b.want - b.min) * scale)}px`;
  chat.scrollTop = stick ? chat.scrollHeight : top;
}

function saveBoxHeights() {
  const { sourceHeight, followupHeight } = settings;
  api.saveSettings({ sourceHeight, followupHeight }).catch(() => {});
}

function resetBox(id) {
  settings[BOXES[id]] = 0;
  $(id).style.height = "";
  autoGrow();
  saveBoxHeights();
}

/** 把一个框调到指定高度，范围是它的最小高度到对话区只剩 CHAT_MIN_HEIGHT 为止。 */
function resizeBox(id, height) {
  const box = $(id);
  const max = box.offsetHeight + Math.max(0, $("output").offsetHeight - CHAT_MIN_HEIGHT);
  // 之前因窗口太小被收缩过的框，以现在看到的高度为准，否则拖动时会一起跳动
  for (const [other, key] of Object.entries(BOXES)) if (settings[key]) settings[key] = $(other).offsetHeight;
  settings[BOXES[id]] = Math.round(Math.max(boxMinHeight(box), Math.min(height, max)));
  fitBoxes();
}

function setupResizeGrips() {
  document.querySelectorAll(".resize-grip").forEach((grip) => {
    const id = grip.dataset.target;
    let drag = null; // { y, height, moved }

    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); // 不选中文字，也不抢走输入框的焦点
      grip.setPointerCapture(e.pointerId);
      drag = { y: e.clientY, height: $(id).offsetHeight, moved: false };
    });
    grip.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dy = drag.y - e.clientY; // 往上拖变高
      if (!drag.moved && Math.abs(dy) < 3) return; // 单击、双击时的轻微抖动不算拖动
      drag.moved = true;
      grip.classList.add("dragging");
      document.body.classList.add("resizing");
      resizeBox(id, drag.height + dy);
    });
    const end = () => {
      if (!drag) return;
      if (drag.moved) saveBoxHeights();
      drag = null;
      grip.classList.remove("dragging");
      document.body.classList.remove("resizing");
    };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("lostpointercapture", end);
    grip.addEventListener("dblclick", () => resetBox(id));
    grip.addEventListener("keydown", (e) => {
      const step = { ArrowUp: 20, ArrowDown: -20 }[e.key];
      if (!step) return;
      e.preventDefault();
      resizeBox(id, $(id).offsetHeight + step);
      saveBoxHeights();
    });
  });
  // 窗口大小变化、从设置页返回主界面时重新适配
  new ResizeObserver(fitBoxes).observe($("view-main"));
}

init();
