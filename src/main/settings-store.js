// 设置保存在本机的 settings.json（位于系统的应用数据目录）。
// API key 会尽量用系统钥匙串加密保存（Electron safeStorage），不会上传到任何地方。
import { app, safeStorage } from "electron";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { PROVIDERS, getProvider } from "./providers.js";
import { THINKING_LEVELS } from "../shared/thinking.js";

export const LANGUAGES = [
  "简体中文",
  "繁體中文",
  "English",
  "日本語",
  "한국어",
  "Français",
  "Deutsch",
  "Español",
  "Русский",
];

// 全局快捷键（在任何软件里都能用）。空字符串表示不启用。格式见 Electron Accelerator。
export const DEFAULT_SHORTCUTS = {
  toggle: "CommandOrControl+Shift+Y", // 显示/隐藏侧边栏
  quickAsk: "Alt+Shift+Q", // 打开侧边栏并定位到输入框
  translate: "Alt+Shift+T", // 翻译剪贴板里的文字
  summarize: "Alt+Shift+S", // 总结剪贴板里的文字
  explain: "", // 解释剪贴板里的文字
};

export const DEFAULTS = {
  provider: "anthropic", // 当前使用的服务商 id，见 providers.js
  thinking: "auto", // 思考等级：auto | low | medium | high | xhigh | max，见 shared/thinking.js
  targetLang: "简体中文",
  autoAction: "none", // 复制后自动操作：none | translate | summarize | explain
  popupOnCopy: true, // 复制时如果侧边栏是隐藏的，自动弹出（不抢焦点）
  watchClipboard: true, // 是否监听剪贴板
  pinned: true, // 侧边栏置顶
  openAtLogin: false, // 开机自动启动
  sendKey: "enter", // 输入框发送方式：enter（Enter 发送，Shift+Enter 换行）| ctrlEnter（Ctrl+Enter 发送）
  shortcuts: DEFAULT_SHORTCUTS,
  fontFamily: "", // 界面字体；空字符串表示系统默认
  fontSize: 14, // 文字大小（px），整个界面按比例缩放
  sourceHeight: 0, // 复制内容框的高度（px），拖动后记住；0 表示默认高度
  followupHeight: 0, // 输入框的高度（px），拖动后记住；0 表示随内容自动调整
};

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 24;

/** 把字号限制在合理范围内，异常值回到默认。 */
export function clampFontSize(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return DEFAULTS.fontSize;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, n));
}

/** 文本框高度：0 表示默认；异常值也回到默认。实际显示时界面会再按窗口大小收缩。 */
function cleanBoxHeight(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 4000) : 0;
}

function filePath() {
  return path.join(app.getPath("userData"), "settings.json");
}

function readRaw() {
  try {
    return JSON.parse(readFileSync(filePath(), "utf8"));
  } catch {
    return {};
  }
}

function writeRaw(data) {
  mkdirSync(path.dirname(filePath()), { recursive: true });
  writeFileSync(filePath(), JSON.stringify(data, null, 2), "utf8");
}

function encrypt(text) {
  if (safeStorage.isEncryptionAvailable()) return { enc: safeStorage.encryptString(text).toString("base64") };
  return { plain: text }; // 少数 Linux 环境没有系统钥匙串，只能明文保存在本机
}

function decrypt(entry) {
  if (!entry) return "";
  if (entry.plain) return entry.plain;
  try {
    return safeStorage.decryptString(Buffer.from(entry.enc, "base64"));
  } catch {
    return "";
  }
}

/** 某个服务商的接口地址和模型（用户改过的优先，否则用预设）。 */
function providerConfig(raw, id) {
  const p = getProvider(id);
  const saved = raw.providers?.[id] ?? {};
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    official: p.official,
    baseURL: saved.baseURL ?? p.baseURL,
    model: saved.model || p.defaultModel,
    // 从接口获取到的模型列表优先，没有就用预设
    models: saved.models?.length ? saved.models : p.models,
    modelsFetched: Boolean(saved.models?.length),
    keyHint: p.keyHint,
    hasApiKey: Boolean(raw.apiKeys?.[id]) || (p.official && Boolean(process.env.ANTHROPIC_API_KEY)),
  };
}

/** 返回给界面的设置：不包含任何 API key 本身。 */
export function getPublicSettings() {
  const raw = readRaw();
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = raw[k] ?? DEFAULTS[k];
  out.shortcuts = { ...DEFAULT_SHORTCUTS, ...(raw.shortcuts ?? {}) };
  out.fontSize = clampFontSize(out.fontSize);
  out.fontFamily = typeof out.fontFamily === "string" ? out.fontFamily : "";
  for (const k of ["sourceHeight", "followupHeight"]) out[k] = cleanBoxHeight(out[k]);
  if (!THINKING_LEVELS.includes(out.thinking)) out.thinking = "auto";
  out.providers = PROVIDERS.map((p) => providerConfig(raw, p.id));
  const current = providerConfig(raw, out.provider);
  out.model = current.model;
  out.hasApiKey = current.hasApiKey;
  return out;
}

/** 某个服务商已保存的 API key（Claude 官方在开发/测试时也可以用环境变量提供） */
export function getSavedKey(id) {
  const raw = readRaw();
  const key = decrypt(raw.apiKeys?.[id]);
  if (!key && getProvider(id).official && process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  return key;
}

/** 主进程调用 API 时使用：当前服务商的完整配置（含 key）。 */
export function getActiveProvider() {
  const raw = readRaw();
  const id = raw.provider ?? DEFAULTS.provider;
  return { ...providerConfig(raw, id), apiKey: getSavedKey(id) };
}

/**
 * 保存设置。
 * partial 可以包含 DEFAULTS 里的字段，以及针对 partial.provider（或当前服务商）的 baseURL / model / apiKey。
 * apiKey 为空字符串或未提供时，保留原来的 key。
 */
export function saveSettings(partial) {
  const raw = readRaw();
  for (const k of Object.keys(DEFAULTS)) {
    if (k in partial) raw[k] = partial[k];
  }
  if ("fontSize" in partial) raw.fontSize = clampFontSize(partial.fontSize);
  if ("fontFamily" in partial) raw.fontFamily = String(partial.fontFamily ?? "").trim().slice(0, 120);
  for (const k of ["sourceHeight", "followupHeight"]) if (k in partial) raw[k] = cleanBoxHeight(partial[k]);
  if (partial.shortcuts) {
    raw.shortcuts = {};
    for (const k of Object.keys(DEFAULT_SHORTCUTS)) {
      raw.shortcuts[k] = typeof partial.shortcuts[k] === "string" ? partial.shortcuts[k].trim() : DEFAULT_SHORTCUTS[k];
    }
  }
  const id = partial.provider ?? raw.provider ?? DEFAULTS.provider;
  if ("baseURL" in partial || "model" in partial) {
    raw.providers ??= {};
    raw.providers[id] ??= {};
    if ("baseURL" in partial) raw.providers[id].baseURL = String(partial.baseURL).trim().replace(/\/+$/, "");
    if ("model" in partial) raw.providers[id].model = String(partial.model).trim();
  }
  if (typeof partial.apiKey === "string" && partial.apiKey.trim()) {
    raw.apiKeys ??= {};
    raw.apiKeys[id] = encrypt(partial.apiKey.trim());
  }
  if (partial.clearApiKey && raw.apiKeys) delete raw.apiKeys[id];
  writeRaw(raw);
  return getPublicSettings();
}

/** 保存从接口获取到的模型列表（不切换当前服务商）。 */
export function saveModelList(id, models) {
  const raw = readRaw();
  raw.providers ??= {};
  raw.providers[id] ??= {};
  raw.providers[id].models = models;
  writeRaw(raw);
}

/** 登录信息（Google 账号资料），也保存在本机。 */
export function getAccount() {
  return readRaw().account ?? null;
}

export function setAccount(account) {
  const raw = readRaw();
  if (account) raw.account = account;
  else delete raw.account;
  writeRaw(raw);
}
