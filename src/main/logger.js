// 简单的日志：写到 应用数据目录/logs/main.log，方便排查“打不开”等问题。
// Windows: %APPDATA%\ai-sidebar\logs\main.log    macOS: ~/Library/Application Support/ai-sidebar/logs/main.log
import { app } from "electron";
import { appendFileSync, mkdirSync, statSync, renameSync } from "node:fs";
import path from "node:path";

const MAX_BYTES = 1024 * 1024;

export function logDir() {
  return path.join(app.getPath("userData"), "logs");
}

export function logFile() {
  return path.join(logDir(), "main.log");
}

export function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts
    .map((p) => (p instanceof Error ? p.stack || p.message : typeof p === "string" ? p : JSON.stringify(p)))
    .join(" ")}\n`;
  try {
    mkdirSync(logDir(), { recursive: true });
    try {
      if (statSync(logFile()).size > MAX_BYTES) renameSync(logFile(), logFile() + ".old");
    } catch {
      /* 文件还不存在 */
    }
    appendFileSync(logFile(), line, "utf8");
  } catch {
    /* 写日志失败不能影响应用本身 */
  }
  if (!app.isPackaged) process.stdout.write(line);
}
