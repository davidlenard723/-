// 测试辅助：模拟“另一个软件”复制。启动后把参数写进系统剪贴板，然后保持运行，
// 直到被测试结束掉（Linux/X11 上剪贴板内容由复制它的程序持有）。参数以 image: 开头时复制该路径的 PNG 图片，否则复制文字。
const { app, clipboard, ClipboardItem } = require("electron");
const { readFileSync } = require("node:fs");
app.whenReady().then(async () => {
  const arg = process.argv[process.argv.length - 1];
  if (arg.startsWith("image:")) {
    await clipboard.write([new ClipboardItem({ "image/png": new Blob([readFileSync(arg.slice(6))], { type: "image/png" }) })]);
  } else {
    await clipboard.writeText(arg); // Electron 45+ 返回 Promise
  }
  process.stdout.write("copied\n");
});
app.on("window-all-closed", () => {});
