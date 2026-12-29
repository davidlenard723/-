// Electron 主进程：创建停靠在屏幕右侧的侧边栏窗口、托盘图标、全局快捷键，
// 监听剪贴板，并在这里调用 Claude API（API key 不进入界面层）。
import { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, screen, nativeImage, shell, dialog, crashReporter, clipboard } from "electron";
import path from "node:path";
import { ClipboardWatcher } from "./clipboard-watcher.js";
import { getPublicSettings, getActiveProvider, saveSettings, saveModelList, getSavedKey, getAccount, setAccount, LANGUAGES, DEFAULT_SHORTCUTS, FONT_SIZE_MIN, FONT_SIZE_MAX } from "./settings-store.js";
import { startStream, testProvider, listModels, describeError, describeImageError } from "./llm.js";
import { googleConfig, signInWithGoogle, cancelSignIn } from "./google-auth.js";
import { log, logDir } from "./logger.js";
import { markStarting, startHeartbeat, handleExistingInstance } from "./instance-guard.js";
import { runAsLauncher, reportToLauncher, launchLevel, LEVELS } from "./supervisor.js";
import { translatePrompt, summarizePrompt, explainPrompt, quotePrompt, ocrContent, parseOcr, clip, MAX_INPUT_CHARS } from "./prompts.js";
import { THINKING_LABELS } from "../shared/thinking.js";
import { loadPages, savePage, deletePage, clearPages } from "./history-store.js";

const SIDEBAR_WIDTH = 420;

// 数据目录用纯英文名（默认会用中文的产品名）。Windows 上路径里有中文时，Electron/Chromium 的部分组件会在启动阶段崩溃。
// 测试时可以指定独立的数据目录。
app.setPath("userData", process.env.AI_SIDEBAR_USER_DATA || path.join(app.getPath("appData"), "ai-sidebar"));

// 任何未处理的错误都写进日志，并提示用户，避免“进程在后台、界面却打不开”
let errorShown = false;
function reportFatal(where, err) {
  log(`[错误] ${where}`, err);
  if (errorShown || !app.isReady()) return;
  errorShown = true;
  dialog.showErrorBox(
    "AI 侧边栏出错了",
    `${where}：${err?.message ?? err}\n\n日志文件夹：${logDir()}\n请把其中的 main.log 发给开发者。`,
  );
}
process.on("uncaughtException", (err) => reportFatal("未处理的异常", err));
process.on("unhandledRejection", (err) => reportFatal("未处理的异步错误", err));

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
let quitting = false;
let watcher = null;

const assetPath = (name) => path.join(__dirname, "assets", name);

// ---------- 窗口 ----------

function dockToRight(w) {
  if (!w || w.isDestroyed()) return;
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

  // 页面准备好就显示窗口。ready-to-show 在个别 Windows 电脑（显卡驱动问题等）上可能不触发，
  // 所以页面加载完成或 3 秒后也会显示，保证双击图标一定能看到窗口。
  const startHidden = process.argv.includes("--hidden");
  let shownOnce = false;
  const showFirst = (reason) => {
    if (shownOnce || startHidden || !win || win.isDestroyed()) return;
    shownOnce = true;
    log(`显示窗口（${reason}）`, win.getBounds());
    win.show();
    win.focus();
  };
  win.once("ready-to-show", () => showFirst("ready-to-show"));
  win.webContents.once("did-finish-load", () => {
    showFirst("did-finish-load");
    reportToLauncher("ready"); // 界面真的加载出来了，启动器可以放心退出
  });
  setTimeout(() => showFirst("超时兜底"), 3000);

  win.webContents.on("did-fail-load", (_e, code, desc, url) => log("[错误] 页面加载失败", { code, desc, url }));
  win.webContents.on("render-process-gone", (_e, details) => {
    log("[错误] 界面进程退出", details);
    if (details.reason !== "clean-exit") win.webContents.reload();
  });
  win.on("unresponsive", () => log("[警告] 窗口无响应"));

  win.loadFile(path.join(__dirname, "renderer", "index.html")).catch((err) => log("[错误] loadFile", err));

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

  // Ctrl + = / Ctrl + - / Ctrl + 0 调整字号（代替 Chromium 自带的页面缩放，并会记住设置）
  win.webContents.on("before-input-event", (e, input) => {
    if (input.type !== "keyDown" || !(input.control || input.meta) || input.alt) return;
    const step = { "=": 1, "+": 1, "-": -1, _: -1, 0: 0 }[input.key];
    if (step === undefined) return;
    e.preventDefault();
    win.webContents.send("ui:font-step", step);
  });
  // 防止页面被意外缩放（字号统一由设置控制）
  win.webContents.on("did-finish-load", () => win.webContents.setZoomFactor(1));
}

/** 显示侧边栏；窗口不存在（比如之前出错被关掉）就重新创建。 */
function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  // 如果窗口跑到了屏幕外（比如拔掉了外接显示器），拉回右侧
  const b = win.getBounds();
  const visibleSomewhere = screen.getAllDisplays().some(({ workArea: a }) =>
    b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y,
  );
  if (!visibleSomewhere) dockToRight(win);
  win.show();
  win.focus();
}

function toggleWindow() {
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) win.hide();
  else showWindow();
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------- 全局快捷键 ----------

const SHORTCUT_HANDLERS = {
  toggle: toggleWindow,
  quickAsk: () => {
    showWindow();
    send("ui:quick-ask");
  },
  translate: () => runOnClipboard("translate"),
  summarize: () => runOnClipboard("summarize"),
  explain: () => runOnClipboard("explain"),
};

async function runOnClipboard(action) {
  const text = (await clipboard.readText()).trim();
  const image = text ? null : await readClipboardImage();
  showWindow();
  send("ui:shortcut-action", { action, text, image });
}

/** 剪贴板里的图片（比如刚截的图），没有就返回 null */
async function readClipboardImage() {
  try {
    for (const item of await clipboard.read()) {
      const type = item.types.find((t) => IMAGE_TYPES.includes(t));
      if (type) return new Uint8Array(await (await item.getType(type)).arrayBuffer());
    }
  } catch (err) {
    log("[警告] 读取剪贴板图片失败", err);
  }
  return null;
}

/** 按设置重新注册所有全局快捷键，返回每个快捷键的状态：ok / off / conflict / invalid */
let shortcutStatus = {};
function applyShortcuts() {
  globalShortcut.unregisterAll();
  const { shortcuts } = getPublicSettings();
  shortcutStatus = {};
  for (const [name, handler] of Object.entries(SHORTCUT_HANDLERS)) {
    const acc = shortcuts[name];
    if (!acc) {
      shortcutStatus[name] = "off";
      continue;
    }
    try {
      shortcutStatus[name] = globalShortcut.register(acc, handler) ? "ok" : "conflict";
    } catch {
      shortcutStatus[name] = "invalid";
    }
    if (shortcutStatus[name] !== "ok") log(`[警告] 快捷键 ${acc}（${name}）${shortcutStatus[name] === "conflict" ? "被其他软件占用" : "格式不正确"}`);
  }
  refreshTray();
  return shortcutStatus;
}

/** 设置页表单（可能还没保存）对应的服务商配置 */
function formProvider(form) {
  const saved = getActiveProvider();
  const p = getPublicSettings().providers.find((x) => x.id === form.provider) ?? saved;
  const sameProvider = p.id === saved.id;
  return {
    ...p,
    baseURL: form.baseURL?.trim().replace(/\/+$/, "") ?? p.baseURL,
    model: form.model?.trim() || p.model,
    apiKey: form.apiKey?.trim() || (sameProvider ? saved.apiKey : getSavedKey(p.id)),
  };
}

// ---------- 托盘 ----------

function buildTrayMenu() {
  const watching = watcher?.running ?? false;
  return Menu.buildFromTemplate([
    { label: "显示 / 隐藏侧边栏", accelerator: getPublicSettings().shortcuts.toggle || undefined, click: toggleWindow },
    {
      label: watching ? "暂停监听剪贴板" : "恢复监听剪贴板",
      click: () => setWatching(!watching),
    },
    {
      label: "设置",
      click: () => {
        showWindow();
        send("ui:open-settings");
      },
    },
    { label: "打开日志文件夹", click: () => shell.openPath(logDir()) },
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
  if (popupOnCopy && win && !win.isDestroyed() && !win.isVisible()) win.showInactive(); // 弹出但不抢走当前软件的焦点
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

function buildUserContent(action, text, targetLang, quote) {
  if (action === "chat") {
    if (!quote) return { content: text, clipped: false };
    const q = clip(quote);
    return { content: quotePrompt(text, q.text), clipped: q.clipped };
  }
  const c = clip(text);
  const make = { translate: translatePrompt, summarize: summarizePrompt, explain: explainPrompt }[action];
  return { content: make(c.text, targetLang), clipped: c.clipped };
}

/** 服务商还没配置好时返回提示，配置好了返回空字符串 */
function providerProblem(provider) {
  if (!provider.apiKey) return `还没有填写「${provider.name}」的 API key，请先在设置里填写。`;
  if (!provider.model || (!provider.official && !provider.baseURL)) return "接口地址或模型名称还没填写，请先在设置里补全。";
  return "";
}

// ---------- 识别图片文字 ----------

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** 正在进行的识别；和对话互不影响，不进入对话历史 */
let ocrActive = null;

async function recognize(id, parts) {
  ocrActive?.abort();
  ocrActive = null;
  if (needsLogin()) return { ok: false, message: "请先登录。" };
  const valid = Array.isArray(parts) && parts.length && parts.every((p) => IMAGE_TYPES.includes(p?.mediaType) && typeof p.data === "string");
  if (!valid) return { ok: false, message: "这张图片无法识别。" };
  const provider = getActiveProvider();
  const problem = providerProblem(provider);
  if (problem) return { ok: false, message: problem };

  const task = startStream({
    provider,
    messages: [{ role: "user", content: ocrContent(parts) }],
    effort: "low",
    onText: (text) => send("ocr:delta", { id, text }),
  });
  ocrActive = task;
  try {
    const result = await task.done;
    const { text, problem: empty } = parseOcr(result.text);
    return empty ? { ok: false, message: empty } : { ok: true, text, truncated: result.truncated };
  } catch (err) {
    return { ok: false, message: describeImageError(err) };
  } finally {
    if (ocrActive === task) ocrActive = null;
  }
}

async function runTask(id, action, text, quote) {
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
  const problem = providerProblem(provider);
  if (problem) {
    send("ai:error", { id, message: problem, needKey: true });
    return;
  }
  const settings = getPublicSettings();

  // 翻译/总结/解释都开启一段新对话；“追问”接着当前对话继续
  if (action !== "chat") conversation = [];
  const { content, clipped } = buildUserContent(action, text, settings.targetLang, quote);
  if (clipped) {
    send("ai:notice", { id, message: `内容过长，只发送了前 ${MAX_INPUT_CHARS.toLocaleString()} 个字符。` });
  }
  conversation.push({ role: "user", content });

  const { abort, done } = startStream({
    provider,
    messages: conversation,
    effort: EFFORT[action] ?? "medium",
    thinking: settings.thinking,
    onText: (delta) => send("ai:delta", { id, text: delta }),
  });

  active = { id, abort };

  try {
    const result = await done;
    // 回复内容放回历史，追问时一并发送（Claude 官方会保留思考块等完整内容）
    conversation.push({ role: "assistant", content: result.assistantContent });
    const fellBack = provider.official && result.servedBy && result.servedBy !== provider.model;
    if (result.thinkingRejected) {
      log(`[警告] 接口不接受思考等级 ${result.thinkingRejected}`, { provider: provider.id, model: provider.model });
      send("ai:notice", {
        id,
        message: `当前接口或模型不支持思考等级「${THINKING_LABELS[result.thinkingRejected]}」，已改用模型默认的方式回答。`,
      });
    }
    send("ai:done", { id, truncated: result.truncated, servedBy: fellBack ? result.servedBy : null, thinking: result.thinking });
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
    settings: { ...getPublicSettings(), shortcutStatus },
    languages: LANGUAGES,
    account: getAccount(),
    loginEnabled: googleConfig().enabled,
    watching: watcher.running,
    platform: process.platform,
    defaultShortcuts: DEFAULT_SHORTCUTS,
    fontSizeRange: [FONT_SIZE_MIN, FONT_SIZE_MAX],
    version: app.getVersion(),
  }));

  ipcMain.handle("settings:save", (_e, partial) => {
    const saved = saveSettings(partial);
    if ("pinned" in partial && win) win.setAlwaysOnTop(Boolean(partial.pinned), "floating");
    if ("openAtLogin" in partial) {
      app.setLoginItemSettings({ openAtLogin: Boolean(partial.openAtLogin), args: ["--hidden"] });
    }
    if ("watchClipboard" in partial) setWatching(Boolean(partial.watchClipboard));
    if ("shortcuts" in partial) applyShortcuts();
    return { ...saved, shortcutStatus };
  });

  // 获取模型列表：表单里的值优先，没填的用已保存的；成功后缓存下来，输入框旁的模型切换也能用
  ipcMain.handle("models:list", async (_e, form) => {
    const r = await listModels(formProvider(form));
    if (r.ok) saveModelList(form.provider, r.models);
    return r;
  });

  // 用设置页上还没保存的值测试连接：表单里的值优先，没填的用已保存的
  ipcMain.handle("settings:test", (_e, form) => testProvider(formProvider(form)));

  ipcMain.handle("auth:login", async () => {
    try {
      const account = await signInWithGoogle();
      setAccount(account);
      showWindow();
      return { ok: true, account };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });
  ipcMain.handle("auth:cancel", () => cancelSignIn());
  ipcMain.handle("auth:logout", () => {
    setAccount(null);
    active?.abort();
    ocrActive?.abort();
    conversation = [];
    return { ok: true };
  });

  ipcMain.handle("ai:ask", (_e, { action, text, quote }) => {
    const id = ++seq;
    // 新请求会先停掉正在进行的旧请求
    active?.abort();
    taskQueue = taskQueue.then(() => runTask(id, action, text, quote)).catch(() => {});
    return id;
  });

  ipcMain.handle("ai:stop", () => {
    active?.abort();
  });

  ipcMain.handle("ocr:start", (_e, { id, parts }) => recognize(id, parts));
  ipcMain.handle("ocr:stop", () => ocrActive?.abort());

  // 打开历史页面后接着追问：用页面里最后一个任务的问答重建对话上下文（只有文字，不含思考块）
  ipcMain.handle("ai:restore", (_e, turns) => {
    active?.abort();
    const lang = getPublicSettings().targetLang;
    const restored = [];
    for (const t of Array.isArray(turns) ? turns : []) {
      if (typeof t?.text !== "string" || typeof t?.reply !== "string" || !t.reply) continue;
      const action = ["translate", "summarize", "explain"].includes(t.action) ? t.action : "chat";
      restored.push({ role: "user", content: buildUserContent(action, t.text, lang, typeof t.quote === "string" ? t.quote : "").content });
      restored.push({ role: "assistant", content: t.reply });
    }
    taskQueue = taskQueue.then(() => {
      conversation = restored;
    });
  });

  // 历史页面（按账号分开保存）
  const historyOwner = () => getAccount()?.email || "local";
  ipcMain.handle("history:list", () => loadPages(historyOwner()));
  ipcMain.handle("history:save", (_e, page) => {
    savePage(historyOwner(), page);
  });
  ipcMain.handle("history:delete", (_e, id) => deletePage(historyOwner(), id));
  ipcMain.handle("history:clear", () => clearPages(historyOwner()));

  ipcMain.handle("ai:reset", () => {
    active?.abort();
    taskQueue = taskQueue.then(() => {
      conversation = [];
    });
  });

  ipcMain.handle("clipboard:write", (_e, text) => watcher.writeText(text));
  ipcMain.handle("clipboard:set-watching", (_e, on) => setWatching(Boolean(on)));

  ipcMain.handle("window:hide", () => win?.hide());
  ipcMain.handle("window:dock", () => dockToRight(win));
  ipcMain.handle("app:open-logs", () => shell.openPath(logDir()));
}

// ---------- 启动 ----------

// 打包后的程序双击时先作为“启动器”运行：把真正的侧边栏作为子进程启动，
// 子进程在初始化完成前崩溃或卡住时，自动换更保守的启动参数重试（见 supervisor.js）。
if (runAsLauncher()) {
  app.exit(0);
} else {
  boot();
}

function boot() {
  // 测试用：模拟“在某些电脑上 Electron 初始化前崩溃”
  const crashBelow = Number(process.env.AI_SIDEBAR_TEST_CRASH_BELOW_LEVEL || 0);
  if (crashBelow && launchLevel() < crashBelow) {
    log(`测试：模拟启动崩溃（第 ${launchLevel()} 档）`);
    process.crash();
  }

  // 侧边栏只有文字界面，用不上显卡加速。在 Windows 上关掉它，避开部分显卡驱动/系统版本导致的启动卡死。
  if (process.platform === "win32" && !process.env.AI_SIDEBAR_KEEP_GPU) app.disableHardwareAcceleration();

  // 崩溃时只在本机保存记录（不上传），方便排查。安全模式下不启动，少一个可能出问题的进程。
  if (launchLevel() === 0) {
    try {
      crashReporter.start({ uploadToServer: false });
    } catch {
      /* 不影响启动 */
    }
  }

  // 只运行一个实例。拿不到锁时：已有实例健康就交给它显示窗口；没响应就由本次启动接管（见 instance-guard.js）
  const gotLock = process.env.AI_SIDEBAR_TEST_NO_LOCK ? false : app.requestSingleInstanceLock();
  log(`进程开始 v${app.getVersion()}`, {
    pid: process.pid,
    gotLock,
    mode: LEVELS[launchLevel()]?.name,
    os: `${process.platform} ${process.getSystemVersion?.() ?? ""}`,
    electron: process.versions.electron,
    exe: process.execPath,
  });
  if (gotLock || handleExistingInstance() === "takeover") {
    startApp();
  } else {
    reportToLauncher("handed-off");
    app.exit(0);
  }
}

function startApp() {
  markStarting();
  // 如果迟迟没有完成启动，在日志里留下记录
  setTimeout(() => {
    if (!app.isReady()) log("[错误] 启动 15 秒后仍未就绪（Electron 没有完成初始化）");
    else if (!win) log("[错误] 启动 15 秒后仍没有窗口");
  }, 15000);

  // 再次双击图标时，已经在运行的那个实例负责把窗口显示出来
  app.on("second-instance", () => {
    log("再次启动：显示已有窗口");
    if (app.isReady()) showWindow();
  });

  app.whenReady().then(() => {
    log(`启动 v${app.getVersion()}`, {
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      packaged: app.isPackaged,
      gpu: app.isHardwareAccelerationEnabled(),
      crashDumps: app.getPath("crashDumps"),
    });
    // 每一步单独保护：托盘、快捷键这类“锦上添花”的功能失败了，也不能影响窗口显示
    const step = (name, fn) => {
      try {
        fn();
      } catch (err) {
        log(`[错误] ${name}`, err);
      }
    };
    watcher = new ClipboardWatcher(onClipboardChange, 500, () => log("剪贴板监听已就绪"));
    registerIpc();
    try {
      createWindow();
    } catch (err) {
      log("[错误] 创建窗口失败", err);
      reportToLauncher("failed");
      dialog.showErrorBox("AI 侧边栏无法启动", `创建窗口失败：${err.message}\n\n日志文件夹：${logDir()}`);
      quitting = true;
      app.quit();
      return;
    }
    // 窗口建好后才开始响应其他程序的“显示窗口”请求，这样卡在半路的实例不会被当成健康的
    step("开始值班", () => startHeartbeat(() => showWindow()));
    step("创建托盘图标", createTray);
    step("开始监听剪贴板", () => getPublicSettings().watchClipboard && watcher.start());
    step("注册快捷键", applyShortcuts);
    step("监听显示器变化", () => screen.on("display-metrics-changed", () => dockToRight(win)));
  });

  app.on("child-process-gone", (_e, details) => log("[警告] 子进程退出", details));

  app.on("before-quit", () => {
    quitting = true;
  });
  app.on("will-quit", () => globalShortcut.unregisterAll());
  // 侧边栏常驻托盘，关闭窗口不退出
  app.on("window-all-closed", (e) => e.preventDefault());
}
