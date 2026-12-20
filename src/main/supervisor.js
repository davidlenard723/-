// 启动守护：保证“双击就能打开”。
//
// 个别 Windows 电脑（预览版系统、显卡驱动、安全软件等）上，Electron 会在初始化完成前直接崩溃，
// 用户看到的就是“双击没反应”。所以打包后的程序双击时先作为“启动器”运行：
// 1. 启动器不建窗口，只把真正的侧边栏作为子进程启动，然后等它报告“界面已加载”。
// 2. 子进程在完成前退出或卡住，就自动换更保守的启动参数（关闭显卡、沙箱等）再试，直到成功。
// 3. 记住成功的那一档，下次直接用；升级新版本后重新从正常模式试起。
// 整个过程在启动器里同步进行（这时 Electron 自身还没开始初始化），所以启动器本身不会受同样的问题影响。
import { app, dialog } from "electron";
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import path from "node:path";
import { log, logDir } from "./logger.js";

const NO_GPU = ["--disable-gpu", "--disable-gpu-compositing"];
const FEATURES = "--disable-features=RendererCodeIntegrity,CalculateNativeWinOcclusion";

export const LEVELS = [
  { name: "正常模式", args: [] },
  { name: "安全模式 1（关闭显卡加速和显卡沙箱）", args: [...NO_GPU, "--disable-gpu-sandbox", FEATURES] },
  { name: "安全模式 2（关闭沙箱，显卡功能放在主进程）", args: [...NO_GPU, "--no-sandbox", "--in-process-gpu", FEATURES] },
  {
    name: "安全模式 3（另外关闭各服务的沙箱和系统合成）",
    args: [
      ...NO_GPU,
      "--no-sandbox",
      "--in-process-gpu",
      "--disable-direct-composition",
      "--disable-software-rasterizer",
      `${FEATURES},NetworkServiceSandbox,AudioServiceSandbox`,
    ],
  },
];

const CHILD_TIMEOUT_MS = Number(process.env.AI_SIDEBAR_CHILD_TIMEOUT_MS) || 45000;

const levelFile = () => path.join(app.getPath("userData"), "safe-mode.json");

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    // Linux/macOS 上已经退出、但还没被回收的子进程（僵尸进程）也算“存在”，需要单独判断
    if (process.platform === "linux") return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function readSavedLevel() {
  try {
    const saved = JSON.parse(readFileSync(levelFile(), "utf8"));
    if (saved.version === app.getVersion() && Number.isInteger(saved.level)) return Math.min(saved.level, LEVELS.length - 1);
  } catch {
    /* 没有记录 */
  }
  return 0;
}

function readStatus(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8")).state;
  } catch {
    return null;
  }
}

function killPid(pid) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
  } catch {
    /* 已经退出或结束不了 */
  }
}

/** 启动子进程并等待结果：ready / handed-off / exited / timeout / spawn-failed */
function tryLevel(level, statusFile) {
  rmSync(statusFile, { force: true });
  let child;
  try {
    child = spawn(process.execPath, [...process.argv.slice(1), ...LEVELS[level].args], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      env: { ...process.env, AISB_CHILD: "1", AISB_LEVEL: String(level), AISB_STATUS: statusFile },
    });
    child.on("error", () => {}); // 错误在下面通过 pid 判断
    child.unref();
  } catch (err) {
    log("[错误] 启动器无法启动子进程", err);
    return "spawn-failed";
  }
  if (!child.pid) return "spawn-failed";
  const deadline = Date.now() + CHILD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    sleep(200);
    const state = readStatus(statusFile);
    if (state) return state;
    if (!isAlive(child.pid)) return readStatus(statusFile) ?? "exited";
  }
  killPid(child.pid);
  return "timeout";
}

const hasNonAscii = (s) => /[^\x00-\x7f]/.test(s);

/**
 * 打包后的程序（且不是子进程）作为启动器运行。返回 true 表示启动器已完成工作，调用方应立即退出。
 */
export function runAsLauncher() {
  const enabled = (app.isPackaged || process.env.AI_SIDEBAR_SUPERVISOR) && !process.env.AISB_CHILD;
  if (!enabled) return false;

  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
  } catch {
    /* 写不了也照样尝试启动 */
  }
  const start = readSavedLevel();
  log(`启动器 ${process.pid}：从「${LEVELS[start].name}」开始`);
  const statusFile = path.join(app.getPath("userData"), `launch-${process.pid}.json`);

  for (let level = start; level < LEVELS.length; level++) {
    const result = tryLevel(level, statusFile);
    rmSync(statusFile, { force: true });
    if (result === "ready" || result === "handed-off") {
      log(`启动器 ${process.pid}：${result === "ready" ? `已用「${LEVELS[level].name}」打开侧边栏` : "已交给正在运行的侧边栏显示窗口"}`);
      if (result === "ready" && level !== start) {
        try {
          writeFileSync(levelFile(), JSON.stringify({ level, version: app.getVersion() }));
        } catch {
          /* 下次再试 */
        }
      }
      return true;
    }
    log(`[警告] 启动器 ${process.pid}：「${LEVELS[level].name}」没有成功（${result}），换下一档再试`);
  }

  log("[错误] 所有启动方式都失败了");
  const pathHint = hasNonAscii(process.execPath)
    ? `\n\n程序安装在含中文的路径：\n${path.dirname(process.execPath)}\n请卸载后重新安装（使用默认安装位置），通常就能解决。`
    : "";
  dialog.showErrorBox(
    "AI 侧边栏无法启动",
    `已经自动尝试了 ${LEVELS.length} 种启动方式，都没有成功。${pathHint}\n\n日志文件夹：${logDir()}\n请把其中的 main.log 发给开发者。`,
  );
  return true;
}

/** 子进程报告自己的状态给启动器 */
export function reportToLauncher(state) {
  const file = process.env.AISB_STATUS;
  if (!file) return;
  try {
    writeFileSync(file, JSON.stringify({ state, pid: process.pid }));
  } catch {
    /* 启动器会按超时处理 */
  }
}

export const launchLevel = () => Number(process.env.AISB_LEVEL || 0);
export const isLaunchedChild = () => Boolean(process.env.AISB_CHILD);
