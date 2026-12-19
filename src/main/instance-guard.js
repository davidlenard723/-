// 防止“后台残留一个卡住的 AI 侧边栏，导致再怎么双击都打不开”。
//
// Electron 的单实例锁只能告诉我们“已经有一个在运行”，没法知道它是否还活着。所以：
// - 正在运行的实例每 5 秒写一次心跳文件（进程号 + 时间），并每秒检查有没有“显示窗口”的请求文件。
// - 新启动的程序拿不到锁时看心跳：
//   - 心跳新鲜：写一个“显示窗口”请求，交给正在运行的实例显示，然后自己退出。
//   - 心跳太旧或没有（卡住了，或者是没有心跳的旧版本）：尽量结束它，然后无论能否结束，都由自己接管启动，
//     保证用户双击后一定能看到窗口。
import { app } from "electron";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { log } from "./logger.js";

const HEARTBEAT_MS = 5000;
const STALE_MS = 20000;

const heartbeatFile = () => path.join(app.getPath("userData"), "instance.json");
const showRequestFile = () => path.join(app.getPath("userData"), "show-request");

function writeHeartbeat() {
  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(heartbeatFile(), JSON.stringify({ pid: process.pid, ts: Date.now(), version: app.getVersion() }));
  } catch (err) {
    log("[警告] 写心跳失败", err);
  }
}

/** 本实例开始“值班”：写心跳，并响应其他程序发来的显示请求。 */
export function startHeartbeat(onShowRequest) {
  writeHeartbeat();
  setInterval(writeHeartbeat, HEARTBEAT_MS);
  rmSync(showRequestFile(), { force: true });
  setInterval(() => {
    if (existsSync(showRequestFile())) {
      rmSync(showRequestFile(), { force: true });
      log("收到显示窗口的请求");
      onShowRequest();
    }
  }, 1000);
  app.on("will-quit", () => {
    try {
      const hb = JSON.parse(readFileSync(heartbeatFile(), "utf8"));
      if (hb.pid === process.pid) rmSync(heartbeatFile(), { force: true });
    } catch {
      /* 没有心跳文件 */
    }
  });
}

function readHeartbeat() {
  try {
    return JSON.parse(readFileSync(heartbeatFile(), "utf8"));
  } catch {
    return null;
  }
}

/** 尽量结束卡住的实例。结束不了（比如 Windows 提示拒绝访问）也没关系，后面照样接管。 */
function tryKillStale(hb) {
  try {
    if (process.platform === "win32") {
      const exeName = path.basename(process.execPath);
      execFile("taskkill", ["/F", "/T", "/FI", `PID ne ${process.pid}`, "/IM", exeName], { windowsHide: true }, (err) =>
        log(err ? `结束残留进程未完全成功（可忽略）：${err.message.split("\n")[0]}` : "已结束残留进程"),
      );
    } else if (hb?.pid && hb.pid !== process.pid) {
      process.kill(hb.pid, "SIGKILL");
      log(`已结束残留进程 ${hb.pid}`);
    }
  } catch (err) {
    log("结束残留进程失败（可忽略）", err.message);
  }
}

/**
 * 拿不到单实例锁时调用。
 * @returns {"quit" | "takeover"} quit：已有健康的实例，本程序退出；takeover：已有实例没响应，本程序接管启动。
 */
export function handleExistingInstance() {
  const hb = readHeartbeat();
  const age = hb ? Date.now() - hb.ts : Infinity;
  if (age < STALE_MS && hb.pid !== process.pid) {
    try {
      writeFileSync(showRequestFile(), String(Date.now()));
    } catch {
      /* 写不了请求文件也没关系，正在运行的实例还会收到 second-instance 事件 */
    }
    log("已有一个 AI 侧边栏在运行，请它显示窗口后退出");
    return "quit";
  }
  log(
    "[警告] 已有一个 AI 侧边栏占着位置但没有响应，由本次启动接管",
    hb ? `（它的心跳停在 ${Math.round(age / 1000)} 秒前，进程 ${hb.pid}）` : "（没有心跳，可能是旧版本留下的进程）",
  );
  tryKillStale(hb);
  return "takeover";
}
