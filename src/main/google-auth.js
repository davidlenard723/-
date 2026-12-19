// Google 账号登录（OAuth 2.0 授权码 + PKCE，桌面应用“回环地址”方式）。
// 流程：在系统浏览器里打开 Google 登录页 → 用户登录并同意 → Google 跳回本机临时端口 → 用授权码换取身份信息。
// 不需要自己的服务器；只保存邮箱、名字、头像到本机，不保存 Google 的访问令牌。
import http from "node:http";
import crypto from "node:crypto";
import { shell } from "electron";

// 构建时注入（见 build.mjs），运行时也可以用环境变量覆盖，方便开发调试
/* global __GOOGLE_CLIENT_ID__, __GOOGLE_CLIENT_SECRET__ */
const BUILD_CLIENT_ID = typeof __GOOGLE_CLIENT_ID__ !== "undefined" ? __GOOGLE_CLIENT_ID__ : "";
const BUILD_CLIENT_SECRET = typeof __GOOGLE_CLIENT_SECRET__ !== "undefined" ? __GOOGLE_CLIENT_SECRET__ : "";

const AUTH_URL = process.env.AI_SIDEBAR_GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = process.env.AI_SIDEBAR_GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export function googleConfig() {
  const clientId = process.env.AI_SIDEBAR_GOOGLE_CLIENT_ID || BUILD_CLIENT_ID;
  const clientSecret = process.env.AI_SIDEBAR_GOOGLE_CLIENT_SECRET || BUILD_CLIENT_SECRET;
  return { clientId, clientSecret, enabled: Boolean(clientId) };
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function decodeJwtPayload(jwt) {
  const part = jwt.split(".")[1];
  return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
}

const PAGE = (title, body) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title>
<body style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;text-align:center;padding-top:80px;color:#1f2330">
<h2>${title}</h2><p>${body}</p></body></html>`;

let pending = null; // 正在进行的登录，用于取消

export function cancelSignIn() {
  pending?.cancel();
}

/**
 * 打开浏览器让用户用 Google 账号登录。
 * @returns {Promise<{ email: string, name: string, picture: string, sub: string, signedInAt: number }>}
 */
export function signInWithGoogle() {
  const { clientId, clientSecret, enabled } = googleConfig();
  if (!enabled) return Promise.reject(new Error("还没有配置 Google 登录（缺少 OAuth 客户端 ID）。"));
  pending?.cancel();

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      pending = null;
      err ? reject(err) : resolve(value);
    };

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (error || !code || url.searchParams.get("state") !== state) {
        res.end(PAGE("登录没有完成", "请回到 AI 侧边栏重新点击登录。"));
        finish(new Error(error === "access_denied" ? "你取消了登录。" : "登录失败，请重试。"));
        return;
      }
      res.end(PAGE("登录成功 ✅", "现在可以关闭这个页面，回到 AI 侧边栏了。"));
      try {
        finish(null, await exchangeCode({ code, verifier, clientId, clientSecret, redirectUri }));
      } catch (e) {
        finish(e);
      }
    });

    let redirectUri = "";
    const timer = setTimeout(() => finish(new Error("登录超时，请重试。")), LOGIN_TIMEOUT_MS);
    pending = { cancel: () => finish(new Error("已取消登录。")) };

    server.listen(0, "127.0.0.1", () => {
      redirectUri = `http://127.0.0.1:${server.address().port}`;
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        prompt: "select_account",
      });
      shell.openExternal(`${AUTH_URL}?${params}`);
    });
    server.on("error", (e) => finish(e));
  });
}

async function exchangeCode({ code, verifier, clientId, clientSecret, redirectUri }) {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
  // Google 的“桌面应用”类型客户端也会发一个 client secret；按 Google 文档，它在桌面应用里不算机密
  if (clientSecret) body.set("client_secret", clientSecret);

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id_token) {
    throw new Error(`登录失败：${json.error_description || json.error || res.status}`);
  }
  // id_token 是直接从 Google 的令牌接口通过 HTTPS 拿到的，这里只核对签发方和接收方
  const claims = decodeJwtPayload(json.id_token);
  if (claims.aud !== clientId || !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss)) {
    throw new Error("登录失败：身份信息校验不通过。");
  }
  return {
    email: claims.email,
    name: claims.name || claims.email,
    picture: claims.picture || "",
    sub: claims.sub,
    signedInAt: Date.now(),
  };
}
