// 预加载脚本：只把界面需要的少数几个功能暴露给页面，页面本身拿不到 Node.js 和 API key。
const { contextBridge, ipcRenderer } = require("electron");

function on(channel, cb) {
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("sidebar", {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (partial) => ipcRenderer.invoke("settings:save", partial),
  testConnection: (form) => ipcRenderer.invoke("settings:test", form),
  listModels: (form) => ipcRenderer.invoke("models:list", form),

  login: () => ipcRenderer.invoke("auth:login"),
  cancelLogin: () => ipcRenderer.invoke("auth:cancel"),
  logout: () => ipcRenderer.invoke("auth:logout"),

  ask: (action, text, quote) => ipcRenderer.invoke("ai:ask", { action, text, quote }),
  stop: () => ipcRenderer.invoke("ai:stop"),
  reset: () => ipcRenderer.invoke("ai:reset"),
  restore: (turns) => ipcRenderer.invoke("ai:restore", turns),

  // 识别图片里的文字。parts 是整理好的图片（长截图会分成几段）
  recognize: (id, parts) => ipcRenderer.invoke("ocr:start", { id, parts }),
  stopRecognize: () => ipcRenderer.invoke("ocr:stop"),
  onRecognizeDelta: (cb) => on("ocr:delta", cb),

  listPages: () => ipcRenderer.invoke("history:list"),
  savePage: (page) => ipcRenderer.invoke("history:save", page),
  deletePage: (id) => ipcRenderer.invoke("history:delete", id),
  clearPages: () => ipcRenderer.invoke("history:clear"),

  copy: (text) => ipcRenderer.invoke("clipboard:write", text),
  setWatching: (on) => ipcRenderer.invoke("clipboard:set-watching", on),

  hide: () => ipcRenderer.invoke("window:hide"),
  dock: () => ipcRenderer.invoke("window:dock"),
  openLogs: () => ipcRenderer.invoke("app:open-logs"),

  onClipboard: (cb) => on("clipboard:new", cb),
  onWatching: (cb) => on("clipboard:watching", cb),
  onDelta: (cb) => on("ai:delta", cb),
  onDone: (cb) => on("ai:done", cb),
  onError: (cb) => on("ai:error", cb),
  onNotice: (cb) => on("ai:notice", cb),
  onOpenSettings: (cb) => on("ui:open-settings", cb),
  onQuickAsk: (cb) => on("ui:quick-ask", cb),
  onShortcutAction: (cb) => on("ui:shortcut-action", cb),
  onFontStep: (cb) => on("ui:font-step", cb),
});
