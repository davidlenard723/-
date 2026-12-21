// 侧边栏界面逻辑。和系统、AI 接口的交互都通过 preload 暴露的 window.sidebar 完成。
import { renderMarkdown } from "./markdown.js";

const api = window.sidebar;
const $ = (id) => document.getElementById(id);

const ACTION_LABEL = { translate: "翻译", summarize: "总结", explain: "解释", chat: "提问" };
const HISTORY_MAX = 20;
const COLLAPSE_CHARS = 280; // 用户消息超过这个长度时默认折叠

const SHORTCUT_LABELS = {
  toggle: "显示 / 隐藏侧边栏",
  quickAsk: "快速提问（打开并定位到输入框）",
  translate: "翻译剪贴板里的文字",
  summarize: "总结剪贴板里的文字",
  explain: "解释剪贴板里的文字",
};

let settings = {};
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
//   { t: "user", tag, action, text } | { t: "ai", text, model, truncated, error } | { t: "divider" } | { t: "notice", text } | { t: "error", text }
let pages = [];
let page = null; // 当前页面；还没有任何消息时为 null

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

  fillSelect($("set-provider"), settings.providers.map((p) => [p.id, p.name]));
  fillSelect($("set-lang"), info.languages.map((l) => [l, l]));
  fillSelect($("quick-lang"), info.languages.map((l) => [l, l]));
  $("version").textContent = info.version;

  renderState();
  bindEvents();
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
  const sendHint = settings.sendKey === "ctrlEnter" ? "Ctrl + Enter 发送" : "Enter 发送，Shift + Enter 换行";
  $("followup").placeholder = `输入问题…（${sendHint}）`;
  $("toolbar-hint").textContent = sc.quickAsk ? `${fmtAcc(sc.quickAsk)} 快速提问` : "";

  renderModelPicker();
  renderWelcomeShortcuts();
}

function renderModelPicker() {
  const p = currentProvider();
  const models = [...new Set([settings.model, ...p.models].filter(Boolean))];
  fillSelect($("model-picker"), models.map((m) => [m, m]));
  $("model-picker").value = settings.model;
  $("model-picker").title = `${p.name} · ${settings.model}（点击切换模型）`;
}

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
    btn.addEventListener("click", () => runAction(btn.dataset.action)),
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
  $("btn-clip-clear").addEventListener("click", () => {
    $("source").value = "";
    $("clip-label").textContent = "复制任意软件里的文字，会自动出现在这里";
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
  $("set-provider").addEventListener("change", (e) => fillProviderForm(e.target.value, true));
  $("btn-logs").addEventListener("click", () => api.openLogs());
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
  api.onShortcutAction(({ action, text }) => {
    if (loginEnabled && !account) return;
    showView("main");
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
  $("source").value = text;
  $("clip-label").textContent = `${prefix} · ${formatTime(at)} · ${text.length} 字`;
  flash($("clip-card"));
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

async function runAction(action) {
  // 优先处理复制的内容；没有的话处理输入框里的文字
  let text = $("source").value.trim();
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
  startDivider();
  addUserMessage(ACTION_LABEL[action], text);
  record({ t: "user", tag: ACTION_LABEL[action], action, text });
  await ask(action, text);
}

async function sendFollowup() {
  const text = $("followup").value.trim();
  if (!text) return;
  if (!settings.hasApiKey) {
    openSettings();
    return;
  }
  $("followup").value = "";
  autoGrow();
  addUserMessage(null, text);
  record({ t: "user", tag: null, action: "chat", text });
  await ask("chat", text);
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

// 回答下方的“复制”按钮和截断提示
function addReplyMeta(replyEl, text, truncated) {
  const meta = el("div", "meta");
  const copyBtn = el("button", "ghost");
  copyBtn.appendChild(icon("i-copy"));
  const copyText = el("span", "", "复制");
  copyBtn.appendChild(copyText);
  copyBtn.addEventListener("click", async () => {
    await api.copy(text);
    copyText.textContent = "已复制";
    setTimeout(() => (copyText.textContent = "复制"), 1200);
  });
  meta.appendChild(copyBtn);
  if (truncated) meta.appendChild(el("span", "", "回答太长被截断了，可以追问“继续”。"));
  replyEl.appendChild(meta);
}

async function ask(action, text) {
  $("empty-tip").classList.add("hidden");
  const replyEl = assistantEl(settings.model);
  replyEl.classList.add("streaming");
  replyEl.querySelector(".body").appendChild(el("span", "typing"));
  $("output").appendChild(replyEl);
  scrollToBottom(true);
  setBusy(true);
  const item = { t: "ai", text: "", model: settings.model };
  const itemPage = record(item, false); // 回答完成后再保存

  const id = await api.ask(action, text);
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

function onDone({ id, truncated, servedBy }) {
  const r = replies.get(id);
  if (!r) return;
  cancelAnimationFrame(r.frame);
  r.el.querySelector(".body").innerHTML = renderMarkdown(r.text);
  r.el.classList.remove("streaming");
  if (servedBy) r.el.querySelector(".badge.model").textContent = servedBy;
  addReplyMeta(r.el, r.text, truncated);

  Object.assign(r.item, { text: r.text, truncated: Boolean(truncated) }, servedBy ? { model: servedBy } : {});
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

function addUserMessage(tag, text) {
  $("empty-tip").classList.add("hidden");
  const m = el("div", "msg user");
  const bubble = el("div", "bubble");
  if (tag) bubble.appendChild(el("span", "tag", tag));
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
  clearView();
  for (const it of page.items) {
    if (it.t === "user") addUserMessage(it.tag, it.text);
    else if (it.t === "divider") $("output").appendChild(el("div", "divider", "新任务"));
    else if (it.t === "notice") $("output").appendChild(el("div", "msg notice", it.text));
    else if (it.t === "error") $("output").appendChild(el("div", "msg error", it.text));
    else if (it.t === "ai") {
      const replyEl = assistantEl(it.model ?? "");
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
    if (reply?.t === "ai" && reply.text && !reply.error) turns.push({ action: it.action, text: it.text, reply: reply.text });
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
  fillProviderForm(settings.provider, true);
  $("set-lang").value = settings.targetLang;
  $("set-auto").value = settings.autoAction;
  $("set-popup").checked = settings.popupOnCopy;
  $("set-login").checked = settings.openAtLogin;
  $("set-sendkey").value = settings.sendKey;
  shortcutDraft = { ...settings.shortcuts };
  renderShortcutList();
  $("save-result").textContent = "";
  showView("settings");
}

function closeSettings() {
  showView("main");
  renderState();
}

async function saveSettingsForm() {
  const before = { ...settings.shortcuts };
  settings = await api.saveSettings({
    ...readProviderForm(),
    targetLang: $("set-lang").value,
    autoAction: $("set-auto").value,
    popupOnCopy: $("set-popup").checked,
    openAtLogin: $("set-login").checked,
    sendKey: $("set-sendkey").value,
    shortcuts: shortcutDraft,
  });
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

function autoGrow() {
  const t = $("followup");
  t.style.height = "auto";
  t.style.height = Math.min(Math.max(t.scrollHeight, 44), 160) + "px";
}

init();
