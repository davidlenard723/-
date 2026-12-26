// 历史页面：每个对话页面（从点「新对话」开始，到下一次点「新对话」为止）保存为一条记录，
// 存在本机的 history.json（应用数据目录），关闭应用后还在。不同 Google 账号的历史分开保存。
import { app } from "electron";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import path from "node:path";
import { log } from "./logger.js";

const MAX_PAGES = 100;
const MAX_ITEM_CHARS = 50_000; // 单条消息最多保存的字数，避免历史文件过大

function filePath() {
  return path.join(app.getPath("userData"), "history.json");
}

function readAll() {
  try {
    const data = JSON.parse(readFileSync(filePath(), "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeAll(data) {
  mkdirSync(path.dirname(filePath()), { recursive: true });
  // 先写临时文件再改名，写到一半断电也不会把整个历史弄坏
  const tmp = filePath() + ".tmp";
  writeFileSync(tmp, JSON.stringify(data), "utf8");
  renameSync(tmp, filePath());
}

function cleanItem(it) {
  const out = { ...it };
  for (const key of ["text", "quote"]) {
    if (typeof out[key] === "string" && out[key].length > MAX_ITEM_CHARS) out[key] = out[key].slice(0, MAX_ITEM_CHARS);
  }
  return out;
}

function cleanPage(p) {
  if (!p || typeof p.id !== "string" || !Array.isArray(p.items)) return null;
  return {
    id: p.id,
    createdAt: Number(p.createdAt) || Date.now(),
    updatedAt: Number(p.updatedAt) || Date.now(),
    items: p.items.map(cleanItem),
  };
}

/** @param {string} owner 账号（未登录时为 "local"） */
export function loadPages(owner) {
  const list = readAll()[owner];
  return Array.isArray(list) ? list : [];
}

/** 新增或更新一个页面，最近更新的排在最前面。 */
export function savePage(owner, page) {
  const p = cleanPage(page);
  if (!p) return loadPages(owner);
  try {
    const all = readAll();
    const list = (Array.isArray(all[owner]) ? all[owner] : []).filter((x) => x.id !== p.id);
    if (p.items.length) list.unshift(p);
    all[owner] = list.slice(0, MAX_PAGES);
    writeAll(all);
    return all[owner];
  } catch (err) {
    log("[错误] 保存历史页面失败", err);
    return loadPages(owner);
  }
}

export function deletePage(owner, id) {
  try {
    const all = readAll();
    all[owner] = (Array.isArray(all[owner]) ? all[owner] : []).filter((x) => x.id !== id);
    writeAll(all);
    return all[owner];
  } catch (err) {
    log("[错误] 删除历史页面失败", err);
    return loadPages(owner);
  }
}

export function clearPages(owner) {
  try {
    const all = readAll();
    delete all[owner];
    writeAll(all);
  } catch (err) {
    log("[错误] 清空历史页面失败", err);
  }
  return [];
}
