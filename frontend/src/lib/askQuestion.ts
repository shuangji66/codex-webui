// 模型提问（codex 的 `item/tool/requestUserInput`）的协议解析与答案编码。
//
// 协议事实（app-server 0.180.0 的 ToolRequestUserInputParams / Response schema）：
//   - params.questions[] = `{id, header, question, options?: [{label, description}], isOther, isSecret}`；
//     必填 `id` / `header` / `question`；
//   - 响应是 `{answers: {<question id>: {answers: string[]}}}`——**按 id 映射**，不是按题面文本；
//   - 没有 multiSelect 字段：每题单选一个选项，或者一段自由文本（codex 自己的 TUI 也是
//     「选项 or Other (free-form)」二选一，见 codex-rs tui/bottom_pane/request_user_input）；
//   - 没有「跳过」的占位文本：未回答的题直接**不出现在 answers 里**，模型收到空答案会按
//     自己的最佳判断继续（codex 的 collaboration_mode 指令原话：「If request_user_input
//     returns no answers, continue with best judgment」）。
//
// 与 ccweb 的 AskUserQuestion（claude）差别（别照搬）：claude 是「按题面文本做键 + 跳过要
// 回一句占位文本 + 支持多选」；codex 是「按 id 做键 + 省略即跳过 + 单选」。
import { str } from "./items";

export interface AskOption {
  /** 原始 label（回给模型时原样给，含 `(Recommended)` 后缀）。 */
  label: string;
  /** 展示用 label（去掉末尾的推荐标记，避免徽章旁还挂半截英文）。 */
  display: string;
  description: string;
  /** 末尾带 `(Recommended)` / `（推荐）`：只做徽章，不预选。 */
  recommended: boolean;
}

export interface AskQuestion {
  id: string;
  header: string;
  question: string;
  options: AskOption[];
  /** 允许自由作答（codex 的 UI 总是提供自由文本，这里只用来调占位文案）。 */
  isOther: boolean;
  /** 敏感输入（密码等）：自由文本输入框单独给出（明文显示，不自动填充）。 */
  isSecret: boolean;
}

export interface AskDraft {
  /** 选中的原始 label；单选，空串表示没选。 */
  selected: string;
  /** 自由回答；非空时与 selected 互斥（单选语义）。 */
  custom: string;
  /** 明确不答这一题：提交时省略该题，模型按自己的判断继续。 */
  skipped: boolean;
}

/** 推荐的两种写法（对齐 ccweb）：只认行尾。 */
const RECOMMENDED_RE = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;

/** 拆出 label 末尾的推荐标记；`label` 是去掉标记后的展示文本。 */
export function splitRecommended(label: string): { label: string; recommended: boolean } {
  const trimmed = label.trim();
  if (!RECOMMENDED_RE.test(trimmed)) return { label: trimmed, recommended: false };
  return { label: trimmed.replace(RECOMMENDED_RE, "").trim(), recommended: true };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 解析 params.questions。
 *
 * 结构不对（没有 questions / 某题缺 id 或缺题面）就整体返回空数组：调用方据此回落到通用
 * 审批面板，而不是渲染一张半截卡片——半截卡片提交出去就是一份缺题的 answers。
 * 选项层的容错相反：单个坏选项只跳过它自己，不废掉整题。
 */
export function parseAskQuestions(params: unknown): AskQuestion[] {
  if (!isRecord(params)) return [];
  const raw = params.questions;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: AskQuestion[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return [];
    const id = str(item.id).trim();
    const question = str(item.question).trim();
    if (!id || !question || seen.has(id)) return [];
    seen.add(id);
    const options: AskOption[] = [];
    if (Array.isArray(item.options)) {
      for (const opt of item.options) {
        if (!isRecord(opt)) continue;
        const label = str(opt.label);
        if (!label.trim()) continue;
        const split = splitRecommended(label);
        options.push({
          label,
          display: split.label,
          description: str(opt.description).trim(),
          recommended: split.recommended,
        });
      }
    }
    out.push({
      id,
      header: str(item.header).trim(),
      question,
      options,
      isOther: item.isOther === true,
      isSecret: item.isSecret === true,
    });
  }
  return out;
}

/** 每题一份空草稿。 */
export function emptyAskDrafts(questions: AskQuestion[]): Record<string, AskDraft> {
  const out: Record<string, AskDraft> = {};
  for (const q of questions) out[q.id] = { selected: "", custom: "", skipped: false };
  return out;
}

/** 这道题算不算处理过：选了选项、写了非空白的自由回答，或明确跳过。 */
export function isDraftAnswered(d: AskDraft | undefined): boolean {
  if (!d) return false;
  return d.skipped || d.selected !== "" || d.custom.trim() !== "";
}

/** 第一道没答的题的下标；全答完返回 -1。提交前的自检就靠它。 */
export function firstUnanswered(questions: AskQuestion[], drafts: Record<string, AskDraft>): number {
  for (let i = 0; i < questions.length; i += 1) {
    if (!isDraftAnswered(drafts[questions[i].id])) return i;
  }
  return -1;
}

/**
 * 把草稿编码成 codex 要的响应体 `{answers: {<id>: {answers: [text]}}}`。
 *
 * 跳过（或没答）的题**不写进 map**——空答案对 codex 就是「用户没答，按你的判断继续」。
 */
export function buildAskAnswers(
  questions: AskQuestion[],
  drafts: Record<string, AskDraft>,
): { answers: Record<string, { answers: string[] }> } {
  const answers: Record<string, { answers: string[] }> = {};
  for (const q of questions) {
    const d = drafts[q.id];
    if (!d || d.skipped) continue;
    const value = d.custom.trim() !== "" ? d.custom.trim() : d.selected;
    if (value === "") continue;
    answers[q.id] = { answers: [value] };
  }
  return { answers };
}
