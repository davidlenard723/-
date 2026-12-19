// Electron 主进程：创建停靠在屏幕右侧的侧边栏窗口、托盘图标、全局快捷键，
// 监听剪贴板，并在这里调用 Claude API（API key 不进入界面层）。
import { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, screen, nativeImage, shell } from "electron";
import path from "node:path";
import { ClipboardWatcher } from "./clipboard-watcher.js";
import { getPublicSettings, getActiveProvider, saveSettings, getAccount, setAccount, LANGUAGES } from "./settings-store.js";
import { startStream, testProvider, describeError } from "./llm.js";
import { googleConfig, signInWithGoogle, cancelSignIn } from "./google-auth.js";
import { translatePrompt, summarizePrompt, explainPrompt, clip, MAX_INPUT_CHARS } from "./prompts.js";

const SIDEBAR_WIDTH = 420;
const TOGGLE_SHORTCUT = "CommandOrControl+Shift+Y";

// 测试时可以指定独立的数据目录
if (process.env.AI_SIDEBAR_USER_DATA) app.setPath("userData", process.env.AI_SIDEBAR_USER_DATA);

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
let quitting = false;
let watcher = null;

const assetPath = (name) => path.join(__dirname, "assets", name);

// ---------- 窗口 ----------

function dockToRight(w) {
  const { workArea } = screen.getPrimaryDisplay();
  const width = Math.min(w.getBounds().width || SIDEBAR_WIDTH, workArea.width);
  w.setBounds({
    x: workArea.x + workArea.width - width,
    y: workArea.y,
    width,
    height: workArea.height,
  });
}

function createWindow() {
  const settings = getPublicSettings();
  win = new BrowserWindow({
    width: SIDEBAR_WIDTH,
    minWidth: 320,
    height: 800,
    show: false,
    frame: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: settings.pinned,
    title: "AI 侧边栏",
    icon: assetPath("icon.png"),
    backgroundColor: "#f7f7fb",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (settings.pinned) win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  dockToRight(win);

  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden")) win.show();
  });

  // 点关闭只是隐藏到托盘，真正退出请用托盘菜单
  win.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });

  // 不允许界面打开新窗口或跳转；外部链接用系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible() && win.isFocused()) {
    win.hide();
  } else {
    win.show();
    win.focus();
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------- 托盘 ----------

function buildTrayMenu() {
  const watching = watcher?.running ?? false;
  return Menu.buildFromTemplate([
    { label: "显示 / 隐藏侧边栏", accelerator: TOGGLE_SHORTCUT, click: toggleWindow },
    {
      label: watching ? "暂停监听剪贴板" : "恢复监听剪贴板",
      click: () => setWatching(!watching),
    },
    {
      label: "设置",
      click: () => {
        win.show();
        send("ui:open-settings");
      },
    },
    { type: "separator" },
    {
      label: "退出",
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function createTray() {
  const image = nativeImage.createFromPath(assetPath("tray.png"));
  tray = new Tray(image);
  tray.setToolTip("AI 侧边栏");
  tray.setContextMenu(buildTrayMenu());
  tray.on("click", toggleWindow);
}

function refreshTray() {
  tray?.setContextMenu(buildTrayMenu());
}

// ---------- 剪贴板 ----------

function setWatching(on) {
  if (on) watcher.start();
  else watcher.stop();
  saveSettings({ watchClipboard: on });
  send("clipboard:watching", on);
  refreshTray();
}

/** 配置了 Google 登录但还没登录时，应用处于锁定状态 */
function needsLogin() {
  return googleConfig().enabled && !getAccount();
}

function onClipboardChange(text) {
  if (needsLogin()) return; // 未登录时不显示、不处理复制的内容
  send("clipboard:new", { text, at: Date.now() });
  const { popupOnCopy } = getPublicSettings();
  if (popupOnCopy && win && !win.isVisible()) win.showInactive(); // 弹出但不抢走当前软件的焦点
}

// ---------- Claude ----------

// 当前对话（API 是无状态的，每次请求都要带上完整历史）
let conversation = [];
/** @type {{ id: number, abort: () => void } | null} */
let active = null;
let seq = 0;
// 请求排队执行，保证同一时间只有一个请求在修改对话历史
let taskQueue = Promise.resolve();

const EFFORT = { translate: "low", summarize: "medium", explain: "medium", chat: "medium" };

function buildUserContent(action, text, targetLang) {
  if (action === "chat") return { content: text, clipped: false };
  const c = clip(text);
  const make = { translate: translatePrompt, summarize: summarizePrompt, explain: explainPrompt }[action];
  return { content: make(c.text, targetLang), clipped: c.clipped };
}

async function runTask(id, action, text) {
  // 排队期间又来了更新的请求，这个就不用再发了
  if (id !== seq) {
    send("ai:error", { id, message: "已被新的请求取代。", cancelled: true });
    return;
  }
  if (needsLogin()) {
    send("ai:error", { id, message: "请先登录。" });
    return;
  }
  const provider = getActiveProvider();
  if (!provider.apiKey) {
    send("ai:error", { id, message: `还没有填写「${provider.name}」的 API key，请先在设置里填写。`, needKey: true });
    return;
  }
  if (!provider.model || (!provider.official && !provider.baseURL)) {
    send("ai:error", { id, message: "接口地址或模型名称还没填写，请先在设置里补全。", needKey: true });
    return;
  }
  const settings = getPublicSettings();

  // 翻译/总结/解释都开启一段新对话；“追问”接着当前对话继续
  if (action !== "chat") conversation = [];
  const { content, clipped } = buildUserContent(action, text, settings.targetLang);
  if (clipped) {
    send("ai:notice", { id, message: `内容过长，只发送了前 ${MAX_INPUT_CHARS.toLocaleString()} 个字符。` });
  }
  conversation.push({ role: "user", content });

  const { abort, done } = startStream({
    provider,
    messages: conversation,
    effort: EFFORT[action] ?? "medium",
    onText: (delta) => send("ai:delta", { id, text: delta }),
  });

  active = { id, abort };

  try {
    const result = await done;
    // 回复内容放回历史，追问时一并发送（Claude 官方会保留思考块等完整内容）
    conversation.push({ role: "assistant", content: result.assistantContent });
    const fellBack = provider.official && result.servedBy && result.servedBy !== provider.model;
    send("ai:done", { id, truncated: result.truncated, servedBy: fellBack ? result.servedBy : null });
  } catch (err) {
    // 这次没有得到完整回复，把刚加入的提问撤回，保持对话历史有效
    conversation.pop();
    send("ai:error", { id, message: describeError(err) });
  } finally {
    if (active?.id === id) active = null;
  }
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle("settings:get", () => ({
    settings: getPublicSettings(),
    languages: LANGUAGES,
    account: getAccount(),
    loginEnabled: googleConfig().enabled,
    watching: watcher.running,
    shortcut: TOGGLE_SHORTCUT.replace("CommandOrControl", process.platform === "darwin" ? "Cmd" : "Ctrl"),
    version: app.getVersion(),
  }));

  ipcMain.handle("settings:save", (_e, partial) => {
    const saved = saveSettings(partial);
    if ("pinned" in partial && win) win.setAlwaysOnTop(Boolean(partial.pinned), "floating");
    if ("openAtLogin" in partial) {
      app.setLoginItemSettings({ openAtLogin: Boolean(partial.openAtLogin), args: ["--hidden"] });
    }
    if ("watchClipboard" in partial) setWatching(Boolean(partial.watchClipboard));
    return saved;
  });

  // 用设置页上还没保存的值测试连接：表单里的值优先，没填的用已保存的
  ipcMain.handle("settings:test", (_e, form) => {
    const saved = getActiveProvider();
    const p = getPublicSettings().providers.find((x) => x.id === form.provider) ?? saved;
    const sameProvider = p.id === saved.id;
    return testProvider({
      ...p,
      baseURL: form.baseURL?.trim().replace(/\/+$/, "") ?? p.baseURL,
      model: form.model?.trim() || p.model,
      apiKey: form.apiKey?.trim() || (sameProvider ? saved.apiKey : ""),
    });
  });

  ipcMain.handle("auth:login", async () => {
    try {
      const account = await signInWithGoogle();
      setAccount(account);
      win?.show();
      win?.focus();
      return { ok: true, account };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });
  ipcMain.handle("auth:cancel", () => cancelSignIn());
  ipcMain.handle("auth:logout", () => {
    setAccount(null);
    active?.abort();
    conversation = [];
    return { ok: true };
  });

  ipcMain.handle("ai:ask", (_e, { action, text }) => {
    const id = ++seq;
    // 新请求会先停掉正在进行的旧请求
    active?.abort();
    taskQueue = taskQueue.then(() => runTask(id, action, text)).catch(() => {});
    return id;
  });

  ipcMain.handle("ai:stop", () => {
    active?.abort();
  });

  ipcMain.handle("ai:reset", () => {
    active?.abort();
    taskQueue = taskQueue.then(() => {
      conversation = [];
    });
  });

  ipcMain.handle("clipboard:write", (_e, text) => watcher.writeText(text));
  ipcMain.handle("clipboard:set-watching", (_e, on) => setWatching(Boolean(on)));

  ipcMain.handle("window:hide", () => win?.hide());
  ipcMain.handle("window:dock", () => win && dockToRight(win));
}

// ---------- 启动 ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    win?.show();
    win?.focus();
  });

  app.whenReady().then(() => {
    watcher = new ClipboardWatcher(onClipboardChange);
    registerIpc();
    createWindow();
    createTray();

    if (getPublicSettings().watchClipboard) watcher.start();

    if (!globalShortcut.register(TOGGLE_SHORTCUT, toggleWindow)) {
      console.warn(`快捷键 ${TOGGLE_SHORTCUT} 被其他软件占用，可以用托盘图标打开侧边栏。`);
    }

    screen.on("display-metrics-changed", () => win && dockToRight(win));
  });

  app.on("before-quit", () => {
    quitting = true;
  });
  app.on("will-quit", () => globalShortcut.unregisterAll());
  // 侧边栏常驻托盘，关闭窗口不退出
  app.on("window-all-closed", (e) => e.preventDefault());
}
