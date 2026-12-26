// 各个任务的提示词模板。

// 单次请求最多发送的字符数。复制的内容超过这个长度时会截取前面部分，并在界面上明确提示用户。
export const MAX_INPUT_CHARS = 150_000;

function secondLang(target) {
  // 如果原文已经是目标语言，就翻译成这个“第二语言”，这样划词时不论中英文都能得到有用的结果。
  return target === "English" ? "简体中文" : "English";
}

export function translatePrompt(text, targetLang) {
  return `请把 <material> 里的文本翻译成${targetLang}。
- 如果原文已经是${targetLang}，就翻译成${secondLang(targetLang)}。
- 只输出译文，保留原文的段落和列表结构，不要解释。
- 专有名词、代码、网址保持原样。

<material>
${text}
</material>`;
}

export function summarizePrompt(text, targetLang) {
  return `请用${targetLang}总结 <material> 里的内容：
1. 先用一句话概括核心内容（加粗）。
2. 再列出 3–7 条关键要点。
3. 如果有明确的结论、数据或行动建议，单独列出。

<material>
${text}
</material>`;
}

export function explainPrompt(text, targetLang) {
  return `请用${targetLang}解释 <material> 里的内容，帮助我理解它：
- 如果是单词或短语：给出含义、词性/用法和 1–2 个例句。
- 如果是句子或段落：说明它在讲什么，解释其中的难点、术语或背景。
- 如果是代码：说明它做了什么，以及关键的几行。

<material>
${text}
</material>`;
}

/** 带引用的提问：引用的内容放在 <material> 里，和用户自己的问题分开。 */
export function quotePrompt(text, quote) {
  return `<material> 里是我引用的内容，请针对它回答后面的问题。

<material>
${quote}
</material>

${text}`;
}

/** 超长文本按上限截断，返回截断后的文本和是否被截断。 */
export function clip(text) {
  if (text.length <= MAX_INPUT_CHARS) return { text, clipped: false };
  return { text: text.slice(0, MAX_INPUT_CHARS), clipped: true };
}
