// 构建脚本：把 src/ 打包到 dist/。dist/main.js 是 Electron 的入口。
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";

const watch = process.argv.includes("--watch");
const outdir = "dist";

rmSync(outdir, { recursive: true, force: true });
mkdirSync(`${outdir}/renderer`, { recursive: true });

function copyStatic() {
  cpSync("src/renderer/index.html", `${outdir}/renderer/index.html`);
  cpSync("src/renderer/style.css", `${outdir}/renderer/style.css`);
  cpSync("assets", `${outdir}/assets`, { recursive: true });
}

// Google 登录的 OAuth 客户端：优先读环境变量，其次读项目根目录的 google-oauth.json（已加入 .gitignore，不会提交）
let oauth = { clientId: process.env.GOOGLE_CLIENT_ID || "", clientSecret: process.env.GOOGLE_CLIENT_SECRET || "" };
if (!oauth.clientId && existsSync("google-oauth.json")) {
  const f = JSON.parse(readFileSync("google-oauth.json", "utf8"));
  const c = f.installed ?? f; // 兼容直接从 Google Cloud 下载的 JSON
  oauth = { clientId: c.client_id ?? c.clientId ?? "", clientSecret: c.client_secret ?? c.clientSecret ?? "" };
}
console.log(oauth.clientId ? "Google 登录：已配置" : "Google 登录：未配置（应用启动时不要求登录）");

const common = { bundle: true, minify: !watch, sourcemap: watch ? "inline" : false, logLevel: "info" };

const builds = [
  // 主进程（Node.js）：@anthropic-ai/sdk 一起打包进来，安装包里不需要 node_modules
  { ...common, entryPoints: ["src/main/main.js"], outfile: `${outdir}/main.js`, platform: "node", format: "cjs", target: "node22", external: ["electron"],
    define: { __GOOGLE_CLIENT_ID__: JSON.stringify(oauth.clientId), __GOOGLE_CLIENT_SECRET__: JSON.stringify(oauth.clientSecret) } },
  { ...common, entryPoints: ["src/main/preload.js"], outfile: `${outdir}/preload.js`, platform: "node", format: "cjs", target: "node22", external: ["electron"] },
  // 界面（浏览器环境）
  { ...common, entryPoints: ["src/renderer/app.js"], outfile: `${outdir}/renderer/app.js`, platform: "browser", format: "iife", target: "chrome130" },
];

copyStatic();
if (watch) {
  for (const b of builds) {
    const ctx = await esbuild.context({ ...b, plugins: [{ name: "static", setup: (bld) => bld.onEnd(copyStatic) }] });
    await ctx.watch();
  }
  console.log("正在监听文件变化…（改完后重启应用生效）");
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
  console.log(`构建完成 → ${outdir}/`);
}
