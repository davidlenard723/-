// 测试辅助：模拟“另一个软件”复制文字。启动后把参数写进系统剪贴板，然后保持运行，
// 直到被测试结束掉（Linux/X11 上剪贴板内容由复制它的程序持有）。
const { app, clipboard } = require("electron");
app.whenReady().then(async () => {
  await clipboard.writeText(process.argv[process.argv.length - 1]); // Electron 45+ 返回 Promise
  process.stdout.write("copied\n");
});
app.on("window-all-closed", () => {});
