// 监听系统剪贴板：在任何软件里复制文字后，回调 onChange(text)。
// 操作系统没有统一的“剪贴板变化”事件，所以这里每隔一小段时间读一次，读到新内容就通知。
// 注意：从 Electron 45 起，clipboard.readText()/writeText() 返回 Promise。
import { clipboard } from "electron";

export class ClipboardWatcher {
  /**
   * @param {(text: string) => void} onChange
   * @param {number} intervalMs
   */
  constructor(onChange, intervalMs = 500, onReady = () => {}) {
    this.onChange = onChange;
    this.onReady = onReady; // 记录下初始内容、真正开始监听时调用
    this.intervalMs = intervalMs;
    this.timer = null;
    this.last = null;
    this.ignoreNext = null;
    this.reading = false;
  }

  start() {
    if (this.timer) return;
    this.last = null; // 第一次读取只记录当前内容：开始监听前已在剪贴板里的内容不算“新复制”
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.tick();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  get running() {
    return this.timer !== null;
  }

  async read() {
    try {
      const text = await clipboard.readText();
      return typeof text === "string" ? text : "";
    } catch {
      return "";
    }
  }

  /** 应用自己写入剪贴板（比如点了“复制结果”）时调用，避免把自己的复制再显示一遍。 */
  async writeText(text) {
    this.ignoreNext = text;
    await clipboard.writeText(text);
  }

  async tick() {
    if (this.reading) return; // 上一次读取还没结束
    this.reading = true;
    try {
      const text = await this.read();
      if (this.last === null) {
        this.last = text;
        this.onReady();
        return;
      }
      if (text === this.last) return;
      this.last = text;
      if (this.ignoreNext !== null && text === this.ignoreNext) {
        this.ignoreNext = null;
        return;
      }
      this.ignoreNext = null;
      if (!text.trim()) return; // 复制了图片或空内容
      this.onChange(text);
    } catch (err) {
      console.error("读取剪贴板失败：", err);
    } finally {
      this.reading = false;
    }
  }
}
