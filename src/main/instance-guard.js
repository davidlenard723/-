// 防止“后台残留一个卡住的 AI 侧边栏，导致再怎么双击都打不开”。
//
// Electron 的单实例锁只能告诉我们“已经有一个在运行”，没法知道它是否还活着、是否真的启动好了。所以：
// - 拿到锁的程序一开始就写一次心跳文件（ready: false，表示“正在启动”）。
// - 启动完成（窗口建好）后才开始每 5 秒写 ready: true 的心跳，并每 0.5 秒检查有没有“显示窗口”的请求文件，
//   处理后把请求文件删掉，算作“回执”。
// - 新启动的程序拿不到锁时看心跳：
//   - 对方已启动好：写一个“显示窗口”请求，等对方删掉（回执）后自己退出；等不到回执就说明对方卡住了，由自己接管。
//   - 对方还在启动：等它一会儿；超过时间还没启动好，就由自己接管。
//   - 没有心跳、心跳太旧或进程已不存在：直接接管。
//   接管时尽量结束卡住的进程；结束不了（Windows 上可能“拒绝访问”）也照样启动，保证用户双击后一定能看到窗口。
import { app } from "electron";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { log } from "./logger.js";

const HEARTBEAT_MS = 5000;
const STALE_MS = 20000;
const ACK_TIMEOUT_MS = 3000;
// 正常启动只要一两秒；测试里可以调短
const START_TIMEOUT_MS = Number(process.env.AI_SIDEBAR_START_TIMEOUT_MS) || 15000;

const heartbeatFile = () => path.join(app.getPath("userData"), "instance.json");
const showRequestFile = () => path.join(app.getPath("userData"), "show-request");

function writeHeartbeat(ready) {
  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(
      heartbeatFile(),
      JSON.stringify({ pid: process.pid, ts: Date.now(), ready, startedAt: startedAt ?? Date.now(), version: app.getVersion() }),
    );
  } catch (err) {
    log("[警告] 写心跳失败", err);
  }
}

let startedAt = null;

/** 拿到锁（或决定接管）后立刻调用：告诉之后启动的程序“我正在启动”。 */
export function markStarting() {
  startedAt = Date.now();
  writeHeartbeat(false);
}

/** 启动完成后调用：开始“值班”，写心跳并响应其他程序发来的显示请求。 */
export function startHeartbeat(onShowRequest) {
  writeHeartbeat(true);
  setInterval(() => writeHeartbeat(true), HEARTBEAT_MS);
  rmSync(showRequestFile(), { force: true });
  setInterval(() => {
    if (existsSync(showRequestFile())) {
      rmSync(showRequestFile(), { force: true });
      log("收到显示窗口的请求");
      onShowRequest();
    }
  }, 500);
  app.on("will-quit", () => {
    const hb = readHeartbeat();
    if (hb?.pid === process.pid) rmSync(heartbeatFile(), { force: true });
  });
}

function readHeartbeat() {
  try {
    return JSON.parse(readFileSync(heartbeatFile(), "utf8"));
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // 进程存在，只是没有权限
  }
}

// 启动阶段事件循环可能还没转起来，所以用同步的方式等待
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 尽量结束卡住的实例。结束不了（比如 Windows 提示拒绝访问）也没关系，后面照样接管。 */
function tryKillStale(hb) {
  try {
    if (!isAlive(hb?.pid) || hb.pid === process.ppid) return;
    if (process.platform === "win32") {
      // 只结束卡住的那个进程和它的子进程（按进程号），不按程序名一网打尽，免得误伤自己刚启动的子进程
      execFile("taskkill", ["/F", "/T", "/PID", String(hb.pid)], { windowsHide: true }, (err) =>
        log(err ? `结束残留进程 ${hb.pid} 未成功（可忽略）：${err.message.split("\n")[0]}` : `已结束残留进程 ${hb.pid}`),
      );
    } else {
      process.kill(hb.pid, "SIGKILL");
      log(`已结束残留进程 ${hb.pid}`);
    }
  } catch (err) {
    log("结束残留进程失败（可忽略）", err.message);
  }
}

function describe(hb) {
  if (!hb) return "没有心跳，可能是旧版本留下的进程";
  const age = Math.round((Date.now() - hb.ts) / 1000);
  return `进程 ${hb.pid}，${hb.ready ? "已启动" : "启动中"}，心跳在 ${age} 秒前，${isAlive(hb.pid) ? "进程还在" : "进程已不存在"}`;
}

function takeover(reason, hb) {
  log(`[警告] ${reason}，由本次启动接管（${describe(hb)}）`);
  tryKillStale(hb);
  return "takeover";
}

/**
 * 拿不到单实例锁时调用。
 * @returns {"quit" | "takeover"} quit：已有健康的实例并且已让它显示窗口，本程序退出；takeover：本程序接管启动。
 */
export function handleExistingInstance() {
  let hb = readHeartbeat();
  if (!hb || !isAlive(hb.pid) || Date.now() - hb.ts > STALE_MS) {
    return takeover("已有一个 AI 侧边栏占着位置但没有响应", hb);
  }

  // 对方还在启动：等它启动好（比如连续双击了好几次）
  while (!hb.ready) {
    if (Date.now() - (hb.startedAt ?? hb.ts) > START_TIMEOUT_MS || !isAlive(hb.pid)) {
      return takeover("已有一个 AI 侧边栏启动后一直没有完成", hb);
    }
    sleep(250);
    hb = readHeartbeat() ?? hb;
  }

  // 请它显示窗口，并等它的回执
  try {
    writeFileSync(showRequestFile(), String(Date.now()));
  } catch (err) {
    return takeover(`写显示请求失败（${err.message}）`, hb);
  }
  const deadline = Date.now() + ACK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    sleep(100);
    if (!existsSync(showRequestFile())) {
      log(`已有一个 AI 侧边栏在运行（进程 ${hb.pid}），已让它显示窗口，本次启动退出`);
      return "quit";
    }
  }
  rmSync(showRequestFile(), { force: true });
  return takeover("已有一个 AI 侧边栏在运行但没有回应显示请求", hb);
}
