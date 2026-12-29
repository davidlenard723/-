// 字数统计，口径和 Word 状态栏的“字数”一致：
// 中文（含日文）每个字、每个全角标点算 1 个字；英文、数字等按空格分开，连续的一串算 1 个字。
// 例："P = 0.057" 是 3 个字，"使用 Word 软件。" 是 6 个字。

const CJK = "\\p{Script=Han}\\u3001-\\u30ff\\u3100-\\u312f\\u31a0-\\u31ff\\uff01-\\uff9f\\uffe0-\\uffe6";
// 弯引号、破折号、省略号等中英文共用：挨着中文时按中文标点算，否则算英文单词的一部分（如 don’t、S16–S18）
const SHARED = "‘’“”—–…·";
const SHARED_IN_CJK = new RegExp(`(?<=[${CJK}])[${SHARED}]+|[${SHARED}]+(?=[${CJK}])`, "gu");
const CJK_CHAR = new RegExp(`[${CJK}]`, "gu");
const INVISIBLE = /[\u200b-\u200d\u2060\u00ad]/g;

export function countText(text) {
  let cjk = 0;
  const rest = text
    .replace(INVISIBLE, "")
    .replace(SHARED_IN_CJK, (run) => "、".repeat(run.length))
    .replace(CJK_CHAR, () => {
      cjk++;
      return " ";
    });
  const words = rest.match(/\S+/g)?.length ?? 0;
  return { words: cjk + words, chars: [...text].length };
}
