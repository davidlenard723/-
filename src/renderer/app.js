// 侧边栏界面逻辑。和系统、Claude API 的交互都通过 preload 暴露的 window.sidebar 完成。
import { renderMarkdown } from "./markdown.js";

const api = window.sidebar;
const $ = (id) => document.getElementById(id);

const ACTION_LABEL = { translate: "翻译", summarize: "总结", explain: "解释", chat: "追问" };
const HISTORY_MAX = 20;

let settings = {};
let account = null;
let loginEnabled = false;
let watching = true;
let busy = false;
const clipHistory = []; // 最近复制的内容（只在内存里，关闭应用即清空）

// 每个请求 id 对应的结果卡片和已收到的文字
const replies = new Map(); // id -> { el, text, frame }
const earlyDeltas = new Map(); // 在拿到 id 之前就到达的文字（极少见，做个保险）

// ---------- 初始化 ----------

async function init() {
  const info = await api.getSettings();
  settings = info.settings;
  watching = info.watching;
  account = info.account;
  loginEnabled = info.loginEnabled;

  fillSelect($("set-provider"), settings.providers.map((p) => [p.id, p.name]));
  fillSelect($("set-lang"), info.languages.map((l) => [l, l]));
  fillSelect($("quick-lang"), info.languages.map((l) => [l, l]));
  $("shortcut").textContent = info.shortcut;
  $("version").textContent = info.version;
  $("btn-hide").title = `隐藏（${info.shortcut} 可随时呼出）`;

  renderState();
  bindEvents();
  showView(loginEnabled && !account ? "login" : "main");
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

function renderState() {
  $("banner-key").classList.toggle("hidden", settings.hasApiKey);
  $("quick-lang").value = settings.targetLang;
  $("btn-pin").classList.toggle("off", !settings.pinned);
  $("btn-pin").title = settings.pinned ? "已置顶（点击取消）" : "未置顶（点击置顶）";
  $("btn-watch").classList.toggle("off", !watching);
  $("btn-watch").title = watching ? "正在监听剪贴板（点击暂停）" : "已暂停监听剪贴板（点击恢复）";
  $("watch-state").textContent = watching ? "监听中" : "已暂停";
  $("watch-state").classList.toggle("off", !watching);
}

// ---------- 事件 ----------

function bindEvents() {
  document.querySelectorAll("[data-action]").forEach((btn) =>
    btn.addEventListener("click", () => runAction(btn.dataset.action)),
  );

  $("btn-send").addEventListener("click", sendFollowup);
  $("followup").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendFollowup();
    }
  });
  $("followup").addEventListener("input", autoGrow);
  $("btn-stop").addEventListener("click", () => api.stop());
  $("btn-new").addEventListener("click", clearOutput);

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

  $("btn-save").addEventListener("click", saveSettingsForm);
  $("btn-cancel").addEventListener("click", closeSettings);
  $("btn-test").addEventListener("click", async () => {
    $("test-result").textContent = "测试中…";
    const r = await api.testConnection(readProviderForm());
    $("test-result").textContent = (r.ok ? "✅ " : "❌ ") + r.message;
  });
  $("set-provider").addEventListener("change", (e) => fillProviderForm(e.target.value));
  $("btn-logs").addEventListener("click", () => api.openLogs());

  $("btn-login").addEventListener("click", login);
  $("btn-login-cancel").addEventListener("click", () => api.cancelLogin());
  $("btn-logout").addEventListener("click", async () => {
    await api.logout();
    account = null;
    clearOutput();
    showView("login");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("view-settings").classList.contains("hidden")) closeSettings();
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
    if (r) r.el.before(n);
    else $("output").appendChild(n);
  });
  api.onOpenSettings(() => {
    if (!(loginEnabled && !account)) openSettings();
  });
}

// ---------- 剪贴板 ----------

function onClipboard({ text, at }) {
  $("source").value = text;
  $("clip-label").textContent = `最新复制 · ${formatTime(at)} · ${text.length} 字`;
  flash($("source").closest(".clip-card"));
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
    const li = el("li", "", `${formatTime(h.at)}  ${h.text.replace(/\s+/g, " ").slice(0, 80)}`);
    li.title = h.text.slice(0, 500);
    li.addEventListener("click", () => {
      $("source").value = h.text;
      $("clip-label").textContent = `复制于 ${formatTime(h.at)} · ${h.text.length} 字`;
    });
    list.appendChild(li);
  }
  $("history-count").textContent = clipHistory.length;
}

// ---------- 请求 Claude ----------

async function runAction(action) {
  const text = $("source").value.trim();
  if (!text) {
    $("source").focus();
    flash($("source").closest(".clip-card"));
    return;
  }
  if (!settings.hasApiKey) {
    openSettings();
    return;
  }
  startDivider();
  const preview = text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : "");
  addUserMessage(ACTION_LABEL[action], preview);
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
  addUserMessage("追问", text);
  await ask("chat", text);
}

async function ask(action, text) {
  $("empty-tip").classList.add("hidden");
  const replyEl = el("div", "msg assistant streaming");
  replyEl.appendChild(el("div", "body"));
  $("output").appendChild(replyEl);
  scrollToBottom(true);
  setBusy(true);

  const id = await api.ask(action, text);
  replies.set(id, { el: replyEl, text: "", frame: 0 });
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

  const meta = el("div", "meta");
  const copyBtn = el("button", "", "复制");
  copyBtn.addEventListener("click", async () => {
    await api.copy(r.text);
    copyBtn.textContent = "已复制";
    setTimeout(() => (copyBtn.textContent = "复制"), 1200);
  });
  meta.appendChild(copyBtn);
  if (truncated) meta.appendChild(el("span", "", "回答太长被截断了，可以追问“继续”。"));
  if (servedBy) meta.appendChild(el("span", "", `由 ${servedBy} 回答`));
  r.el.appendChild(meta);

  finishRequest(id);
}

function onError({ id, message, needKey, cancelled }) {
  const r = replies.get(id);
  if (r) {
    cancelAnimationFrame(r.frame);
    if (cancelled) {
      r.el.remove();
    } else {
      r.el.classList.remove("streaming");
      // 已经生成的部分保留，下面附上错误信息
      if (!r.text) r.el.className = "msg error";
      r.el.appendChild(el("div", r.text ? "meta" : "", message));
    }
  } else if (!cancelled) {
    $("output").appendChild(el("div", "msg error", message));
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

// ---------- 结果区 ----------

function addUserMessage(tag, text) {
  const m = el("div", "msg user");
  m.appendChild(el("span", "tag", tag));
  m.appendChild(el("span", tag === "追问" ? "" : "preview", text));
  $("output").appendChild(m);
}

function startDivider() {
  const hasMessages = $("output").querySelector(".msg");
  if (hasMessages) $("output").appendChild(el("div", "divider", "—— 新任务 ——"));
}

function clearOutput() {
  if (busy) api.stop();
  api.reset();
  $("output").querySelectorAll(".msg, .divider").forEach((n) => n.remove());
  $("empty-tip").classList.remove("hidden");
}

function isNearBottom() {
  const o = $("output");
  return o.scrollHeight - o.scrollTop - o.clientHeight < 80;
}

function scrollToBottom(force = false) {
  const o = $("output");
  if (force || isNearBottom()) o.scrollTop = o.scrollHeight;
}

// ---------- 设置 ----------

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

function fillProviderForm(providerId) {
  const p = settings.providers.find((x) => x.id === providerId);
  $("set-provider").value = p.id;
  $("field-baseurl").classList.toggle("hidden", p.official);
  $("set-baseurl").value = p.baseURL;
  $("set-model").value = p.model;
  const list = $("model-options");
  list.innerHTML = "";
  for (const m of p.models) {
    const o = document.createElement("option");
    o.value = m;
    list.appendChild(o);
  }
  $("set-key").value = "";
  $("key-hint").textContent = (p.hasApiKey ? "已保存（出于安全不显示），留空表示不修改。" : "") + p.keyHint;
  $("test-result").textContent = "";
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

function openSettings() {
  renderAccount();
  fillProviderForm(settings.provider);
  $("set-lang").value = settings.targetLang;
  $("set-auto").value = settings.autoAction;
  $("set-popup").checked = settings.popupOnCopy;
  $("set-login").checked = settings.openAtLogin;
  $("save-result").textContent = "";
  showView("settings");
}

function closeSettings() {
  showView("main");
  renderState();
}

async function saveSettingsForm() {
  settings = await api.saveSettings({
    ...readProviderForm(),
    targetLang: $("set-lang").value,
    autoAction: $("set-auto").value,
    popupOnCopy: $("set-popup").checked,
    openAtLogin: $("set-login").checked,
  });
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
  t.style.height = Math.min(t.scrollHeight, 120) + "px";
}

init();
