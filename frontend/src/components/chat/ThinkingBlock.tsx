import { Collapsible } from "../common/Collapsible";
import { IconSpark } from "../common/Icons";
import { Markdown } from "./Markdown";
import { thinkingPreview } from "../../lib/thinking";

/**
 * 思考块：一行摘要（思考首行）＋ 点开看全文，默认收起（对齐 ccweb 的 ThinkingBlock）。
 *
 * **正文走 Markdown 渲染，但不是斜体**：模型在思考里照样写 `` `路径` ``、`**重点**`、
 * 列表、代码块——按纯文本摊开时这些标记原样出现在界面上，读者得自己脑补格式。
 * 字号与颜色压到 `text-xs text-muted`——那是「这是推理，不是结论」的全部表达。
 * 不用 `italic`：思考常常几十段，整片斜体在中文下几乎没有可读性。
 *
 * 摘要行按 `streaming` 取「最后段落首行」（显示进展）或「首行」（这段思考的标题），
 * 见 `lib/thinking.thinkingPreview`。
 *
 * **它自己不管收起时机**：整轮过程什么时候收进轮首那一行，是 `TurnCollapse` 的事。
 *
 * 正文全空白就不画这一行：上游会在工具调用之间发一个 `" "` 的 reasoning，
 * 留一个空壳行既没信息又点不动。
 */
export function ThinkingBlock({
  text,
  dense = false,
  streaming = false,
}: {
  text: string;
  /** 紧凑档（简洁 / 标准）：无边框压成一行；详细档给卡片外壳。 */
  dense?: boolean;
  streaming?: boolean;
}) {
  if (!text.trim()) return null;
  const summary = thinkingPreview(text, streaming);
  const chars = `${text.trim().length} 字`;
  return (
    <Collapsible
      title="思考过程"
      summary={summary || chars}
      tone="muted"
      dense={dense}
      icon={<IconSpark size={dense ? 12 : 13} />}
    >
      <div className="md text-xs leading-relaxed text-muted whitespace-pre-wrap break-words">
        <Markdown text={text} />
      </div>
    </Collapsible>
  );
}
