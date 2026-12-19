// 设置保存在本机的 settings.json（位于系统的应用数据目录）。
// API key 会尽量用系统钥匙串加密保存（Electron safeStorage），不会上传到任何地方。
import { app, safeStorage } from "electron";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { PROVIDERS, getProvider } from "./providers.js";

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

export const DEFAULTS = {
  provider: "anthropic", // 当前使用的服务商 id，见 providers.js
  targetLang: "简体中文",
  autoAction: "none", // 复制后自动操作：none | translate | summarize | explain
  popupOnCopy: true, // 复制时如果侧边栏是隐藏的，自动弹出（不抢焦点）
  watchClipboard: true, // 是否监听剪贴板
  pinned: true, // 侧边栏置顶
  openAtLogin: false, // 开机自动启动
};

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
    models: p.models,
    keyHint: p.keyHint,
    hasApiKey: Boolean(raw.apiKeys?.[id]) || (p.official && Boolean(process.env.ANTHROPIC_API_KEY)),
  };
}

/** 返回给界面的设置：不包含任何 API key 本身。 */
export function getPublicSettings() {
  const raw = readRaw();
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = raw[k] ?? DEFAULTS[k];
  out.providers = PROVIDERS.map((p) => providerConfig(raw, p.id));
  const current = providerConfig(raw, out.provider);
  out.model = current.model;
  out.hasApiKey = current.hasApiKey;
  return out;
}

/** 主进程调用 API 时使用：当前服务商的完整配置（含 key）。 */
export function getActiveProvider() {
  const raw = readRaw();
  const id = raw.provider ?? DEFAULTS.provider;
  const cfg = providerConfig(raw, id);
  let apiKey = decrypt(raw.apiKeys?.[id]);
  // 开发/测试时可用环境变量提供 Claude 官方的 key
  if (!apiKey && cfg.official && process.env.ANTHROPIC_API_KEY) apiKey = process.env.ANTHROPIC_API_KEY;
  return { ...cfg, apiKey };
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
