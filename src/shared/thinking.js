// 思考等级：不同模型支持的等级和参数写法不一样，界面（列出可选等级）和主进程（组装请求参数）都用这里的规则。

/** 所有等级，从低到高。"auto" 表示不指定，由软件或模型自己决定。 */
export const THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"];
export const THINKING_LABELS = { auto: "自动", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" };

const BASIC = ["low", "medium", "high"];

/** 从模型名里认出 Claude 的版本号。中转的模型名可能带前缀、后缀或日期，例如 anthropic/claude-opus-4.5-20251101 */
function claudeVersion(name) {
  const m = name.match(/claude-(?:[a-z]+-)?(\d{1,2})(?:-(\d{1,2}))?(?!\d)/);
  return m ? Number(m[1]) + Number(m[2] ?? 0) / 10 : null;
}

/**
 * 某个模型用哪种写法、支持哪些等级。levels 为空表示这个模型没有思考等级。
 * kind：adaptive = Claude 4.6 及以后（effort）；budget = 较早的 Claude（思考 token 上限）；
 *       effort = Anthropic 接口上的其他模型；reasoning = OpenAI 接口的 reasoning_effort；qwen = 通义千问的思考 token 上限
 */
function profile(type, model) {
  const name = String(model ?? "").toLowerCase().replace(/[._]/g, "-");
  if (!name) return { kind: "none", levels: [] };
  const isClaude = name.includes("claude");
  const v = isClaude ? claudeVersion(name) : null;
  let levels;
  if (isClaude) {
    if (v !== null && v < 3.7) levels = [];
    else if (v !== null && v < 4.6) levels = BASIC;
    else if (v === 4.6) levels = ["low", "medium", "high", "max"];
    else levels = THINKING_LEVELS;
  } else if (/gpt-3|gpt-4|chatgpt/.test(name)) levels = [];
  else if (/gpt-5-[2-9]|gpt-([6-9]|\d\d)/.test(name)) levels = ["low", "medium", "high", "xhigh"];
  else if (/deepseek|glm/.test(name)) levels = ["low", "high", "max"];
  else levels = BASIC;

  if (!levels.length) return { kind: "none", levels };
  if (type === "openai") return { kind: /qwen|qwq/.test(name) ? "qwen" : "reasoning", levels };
  if (!isClaude) return { kind: "effort", levels };
  return { kind: v !== null && v < 4.6 ? "budget" : "adaptive", levels };
}

/** 这个模型可以选择的思考等级（不含“自动”）。 */
export function thinkingLevels(type, model) {
  return profile(type, model).levels;
}

/** 换到不支持当前等级的模型时，改用不超过它的最高一档；模型没有思考等级时返回 "auto"。 */
export function fitThinking(level, type, model) {
  const want = THINKING_LEVELS.indexOf(level);
  const levels = thinkingLevels(type, model);
  if (want < 0 || !levels.length) return "auto";
  return levels.filter((l) => THINKING_LEVELS.indexOf(l) <= want).at(-1) ?? levels[0];
}

// 较早的 Claude 和通义千问没有等级，用思考 token 上限代替
const CLAUDE_BUDGET = { low: 2048, medium: 8192, high: 16000 };
const QWEN_BUDGET = { low: 1024, medium: 4096, high: 16384 };

/**
 * 选定等级后要加到请求里的参数。level 为 "auto" 时返回 null（什么都不加）。
 * 思考也占用 max_tokens，所以等级高时一起调大，避免还没开始回答就到了上限。
 */
export function thinkingParams(level, type, model) {
  const fitted = fitThinking(level, type, model);
  if (fitted === "auto") return null;
  switch (profile(type, model).kind) {
    case "adaptive":
      return {
        thinking: { type: "adaptive" },
        output_config: { effort: fitted },
        max_tokens: { low: 16000, medium: 32000 }[fitted] ?? 64000,
      };
    case "budget":
      return {
        thinking: { type: "enabled", budget_tokens: CLAUDE_BUDGET[fitted] },
        max_tokens: 16000 + CLAUDE_BUDGET[fitted],
      };
    case "effort":
      return { output_config: { effort: fitted } };
    case "qwen":
      return { enable_thinking: true, thinking_budget: QWEN_BUDGET[fitted] };
    default:
      return { reasoning_effort: fitted };
  }
}
