# AI 侧边栏 · 翻译与总结

一个类似 Monica 全局侧边栏的桌面小应用（Windows / macOS）。侧边栏贴在屏幕右侧，**在任何软件里复制文字，内容会自动出现在侧边栏**，不用再手动粘贴，点一下就能翻译、总结或解释，还可以接着追问。

<p>
  <img src="docs/screenshot-main.png" width="300" alt="主界面">
  <img src="docs/screenshot-settings.png" width="300" alt="设置">
  <img src="docs/screenshot-login.png" width="300" alt="登录">
</p>

## 功能

- **全局复制监听**：微信、Word、PDF 阅读器、浏览器……任何软件里按 `Ctrl/Cmd + C`，侧边栏立刻显示复制的内容；侧边栏隐藏时会自动弹出（不抢焦点，可关闭）。
- **一键翻译 / 总结 / 解释**：结果流式输出，支持 Markdown 排版，可一键复制结果。
  - 翻译：原文已经是目标语言时，自动译成英文（目标语言为英文时译成中文）。
  - 也可以在设置里改成“复制后自动翻译 / 总结 / 解释”。
- **追问**：结果出来后，在底部输入框继续提问，会带上之前的对话。
- **多家 API 服务商**：
  - Claude 官方（默认，模型默认 `claude-opus-5-5`，可选 Sonnet 5.5 / Haiku 5.5）
  - Anthropic 兼容的第三方中转
  - OpenAI 兼容的任意服务（自定义接口地址和模型）
  - DeepSeek、通义千问（预设好接口地址）
- **Google（Gmail）账号登录**：配置后，打开软件需要先用 Google 账号登录才能使用（不需要自己的服务器）。
- **历史页面**：每点一次「新对话」就开一页，整页对话（翻译、总结、追问）自动保存在本机，关闭软件后还在。点左下角的时钟图标打开「历史页面」，点任意一页即可整页恢复并接着追问；可以删除单页或清空全部。不同 Google 账号的历史分开保存。
- **复制和引用消息**：每条提问和回答下方都有两个小图标。「复制」把整条内容放进剪贴板；「引用」把它放到输入框上方，接着输入问题就会针对它回答，点「翻译 / 总结 / 解释」则直接处理引用的内容，点 × 取消引用。
- **字数统计**：复制的内容上方显示“240 字 · 1675 字符”。“字”和 Word 的口径一致（中文按字、英文按单词），“字符”包含空格和标点。
- **复制记录**：历史面板里的「复制记录」保留最近 20 条复制的文字（只在内存里，关闭软件即清空）。
- **托盘常驻 + 全局快捷键**（都可以在设置里改）：
  - `Ctrl + Shift + Y`（Mac 为 `Cmd + Shift + Y`）显示/隐藏
  - `Alt + Shift + Q` 快速提问
  - `Alt + Shift + T` / `Alt + Shift + S` 直接翻译/总结剪贴板里的文字
  - 也可以置顶、暂停监听、开机自启
- **模型随便选**：设置页会从服务商接口获取全部可用模型；输入框左下角也能随时切换模型。
- **思考等级可选**：输入框旁的「思考」和设置 →「模型」里都能选自动 / 低 / 中 / 高 / 极高 / 最高，可选项随模型变化（没有思考等级的模型会变灰）。等级越高回答越仔细，但更慢、费用更高。第三方接口也支持；如果接口不接受，会自动改用模型默认的方式回答并提示。实际使用的等级显示在每条回答的模型名后面。
- **文本框高度可调**：「最新复制」框和输入框的上边缘都有一条小横杠，按住上下拖动即可调整高度，松手后自动记住；双击小横杠恢复默认。
- **字体和字号可调**：设置 →「字体与字号」里可以选常用中文字体或本机安装的任意字体，拖动滑块调字号（12–24），改动实时预览。侧边栏里也可以用 `Ctrl + 滚轮`、`Ctrl + =` / `Ctrl + -` 快速调字号，`Ctrl + 0` 恢复默认。

## 安装

### 方式一：下载安装包

仓库的 GitHub Actions 会自动打包：进入仓库 **Actions** 页面 → 打开最新一次“测试与打包”运行记录 → 在 **Artifacts** 里下载 `AI-Sidebar-windows`（`.exe`，下载后先解压 zip）。

macOS 安装包不会自动打包：在 **Actions → 测试与打包 → Run workflow** 手动运行一次，完成后下载 `AI-Sidebar-macos`（`.dmg`）。

> 安装包没有做代码签名：
> - Windows 首次运行如果出现“Windows 已保护你的电脑”，点「更多信息」→「仍要运行」。
> - Windows 安装包是一键安装：自动装到 `%LOCALAPPDATA%\Programs\ai-sidebar`（路径里没有中文，避免 Electron 在中文路径下启动崩溃），装完自动打开，并在桌面创建“AI 侧边栏”快捷方式。
> - macOS 首次打开如果提示“无法验证开发者”，在“访达”里右键应用 →「打开」，或到「系统设置 → 隐私与安全性」里点「仍要打开」。
> - macOS 如果提示“已损坏，无法打开”，在“终端”里运行 `xattr -cr "/Applications/AI 侧边栏.app"` 后再打开。
> - 苹果芯片（M 系列）的 Mac 下载 `arm64` 版本，Intel 芯片的 Mac 下载 `x64` 版本。

### 方式二：从源码运行

需要先安装 [Node.js](https://nodejs.org/) 22 或更新版本。

```bash
npm install
npm start          # 构建并启动
npm run dist       # 在本机打包安装包（输出到 release/）
```

## 使用

1. 第一次打开，点右上角 ⚙️ 进入设置：
   - 选择 **API 服务商**，填入 **API key**（第三方服务还要填接口地址和模型名称）。
   - 点「测试连接」确认能用，再点「保存」。
2. 在任意软件里选中文字并复制，侧边栏会显示这段文字，点「翻译」「总结」或「解释」。
3. 每条提问和回答下方都有「复制」和「引用」按钮，底部输入框可以继续追问；点「+」开始新对话。
4. 点 ✕ 或按 `Esc` 隐藏侧边栏（软件仍在托盘里运行），想彻底退出请在托盘图标的菜单里选「退出」。

标题栏按钮：📋 暂停/恢复监听剪贴板，📌 置顶/取消置顶，⚙️ 设置，✕ 隐藏。

### 第三方 API 怎么填

| 服务商 | 接口地址（Base URL） | 模型示例 |
| --- | --- | --- |
| Claude 官方 | 不用填 | `claude-opus-5-5` |
| Anthropic 兼容中转 | 中转商提供的地址，一般**不带** `/v1`，如 `https://example.com` | 中转商支持的 Claude 模型名 |
| OpenAI 兼容（自定义） | 一般**以 `/v1` 结尾**，如 `https://example.com/v1` | 服务商的模型名 |
| DeepSeek | 已预设 `https://api.deepseek.com` | `deepseek-chat` |
| 通义千问 | 已预设 `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |

模型名称可以直接输入，服务商更新了模型也不用等软件更新。每个服务商的 key 分开保存，切换服务商不会丢失。

## 开启 Google 登录（可选）

不配置时软件打开即可使用；配置后，启动时需要先用 Google 账号登录。整个过程不需要服务器：软件在系统浏览器里打开 Google 登录页，登录完成后 Google 跳回本机，软件只在本机保存邮箱、名字和头像。

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建一个项目（免费）。
2. 进入「API 和服务 → OAuth 同意屏幕」，用户类型选「外部」，填写应用名称和邮箱后保存。
   - 测试阶段只有加入“测试用户”列表的 Google 账号能登录；要让所有人都能登录，点「发布应用」。
3. 进入「API 和服务 → 凭据 → 创建凭据 → OAuth 客户端 ID」，应用类型选 **桌面应用**，创建后下载 JSON。
4. 把配置交给构建脚本（二选一）：
   - 本机：把下载的 JSON 改名为 `google-oauth.json` 放到项目根目录（已在 `.gitignore` 里，不会被提交），然后 `npm start` 或 `npm run dist`。
   - GitHub 自动打包：在仓库「Settings → Secrets and variables → Actions」里添加 `GOOGLE_CLIENT_ID` 和 `GOOGLE_CLIENT_SECRET` 两个 Secret。

> 按 Google 的说明，桌面应用的 client secret 会被打包进软件，不算机密信息；登录使用 PKCE 保护。

## 打不开怎么办

软件自带启动守护：如果在你的电脑上正常模式启动失败（比如显卡驱动、预览版 Windows、安全软件导致崩溃），
会自动换安全模式（关闭显卡加速、沙箱等）重新打开，并记住能用的那一档。所以一般双击一次就能打开。

1. 先看任务栏右下角托盘（点 `^` 展开隐藏的图标）里有没有 AI 侧边栏的图标，点它或按 `Ctrl + Shift + Y` 打开侧边栏。
2. 如果还是没反应：打开任务管理器，结束所有“AI 侧边栏”进程，再双击桌面图标。如果结束时提示“拒绝访问”，重启电脑即可。
   （新版本发现后台有卡住、没启动完成或不回应的进程时，会自动接管并显示窗口。）
3. 仍然不行，请把日志文件发给开发者：
   - Windows：在资源管理器地址栏输入 `%APPDATA%\ai-sidebar\logs`（0.1.0 早期版本在 `%APPDATA%\AI 侧边栏\logs`），里面的 `main.log`
   - macOS：`~/Library/Application Support/ai-sidebar/logs/main.log`
   - 也可以在托盘菜单或设置页点「打开日志文件夹」。
4. Windows 上还可以运行诊断脚本 `scripts/diagnose.ps1`：右键 →「使用 PowerShell 运行」，完成后把桌面上的 `aisb-diag.txt` 发给开发者。
   脚本只读取信息，并从命令行启动一次软件、收集 Chromium 自身的日志。

## 隐私说明

- 软件**只在你点击按钮（或开启了“复制后自动操作”）时**，才把内容发送给你选择的 AI 服务商；只是复制不会发送任何内容。
- API key 保存在本机，优先使用系统钥匙串加密（Windows 凭据保护 / macOS 钥匙串），不会上传到任何地方。
- 复制密码等敏感信息前，可以点 📋 暂停监听；开启“自动操作”时尤其注意。

## 开发

```
src/main/          Electron 主进程
  main.js            窗口、托盘、快捷键、IPC、请求调度
  clipboard-watcher.js  剪贴板监听（每 0.5 秒检查一次）
  llm.js             调用模型（Anthropic SDK / OpenAI SDK）
  providers.js       服务商预设
  prompts.js         翻译/总结/解释的提示词
  google-auth.js     Google 登录（OAuth 2.0 + PKCE）
  settings-store.js  本地设置与加密存储
  preload.js         暴露给界面的安全接口
src/renderer/      侧边栏界面（HTML/CSS/JS）
tests/e2e.mjs      端到端测试（用本地假服务器模拟 API，不花钱）
```

```bash
npm run build      # 构建到 dist/
npm test           # 端到端测试（Linux 无桌面环境：xvfb-run -a npm test）
```

说明：从 Electron 45 起 `clipboard.readText()` / `writeText()` 返回 Promise，监听代码已按异步方式实现。
