// 思考（reasoning）展示用的文本工具：摘要行怎么取、Markdown 标记怎么剥。
//
// 与 ccweb 的 `ThinkingBlock` 同一口径：
//   - 折叠时显示的那一行是「思考正文的首行」——那是这段思考的标题，读它的开头；
//   - 流式期间取「最后一个已完成段落的首行」：段落是模型自己划定的语义单元，
//     写完就不再动，不会每帧都变（取最后一行的末尾会截在词中间、界面跟着抖）；
//   - 摘要行剥掉 Markdown 标记（正文已经按 Markdown 渲染了，收起时再把反引号与
//     星号原样摆出来，同一句话读起来像两段不同的文本）。

/**
 * 流式摘要取「最后一个已完成段落的首行」。
 *
 * 段落按空行（`\n\n`）划分；段落的首行是**稳定**的标题。流式期间还没写完第一段时
 * 退回已收到的首行，不至于一片空白。
 */
export function latestParagraphFirstLine(text: string): string {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd =
      nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}

/** 正文首行（非空的第一行）。 */
export function firstLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/**
 * 剥掉常见 Markdown 标记，得到一行纯文本（摘要行用）。
 *
 * 只处理摘要会遇到的几种：围栏、标题井号、引用、列表符号、图片 / 链接语法、
 * 行内代码反引号、粗体 / 删除线 / 斜体。
 */
export function plainText(md: string): string {
  return (
    md
      .replace(/```[\s\S]*?```/g, " ")
      // 只剩半截围栏（流式正好切在开头那一行）也要剥掉，否则摘要开头是一串反引号。
      .replace(/^\s*```[\w+-]*\s*$/gm, "")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^\s*>\s?/gm, "")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/^\s*\d{1,9}[.)]\s+/gm, "")
      .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/(\*\*|__)([^*_]+)\1/g, "$2")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, "$1")
      .replace(/(?<![\w_])_([^_\n]+)_(?![\w_])/g, "$1")
      // 剥掉围栏后剩下的空白（摘要是一行，不需要保留原排版）。
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * 思考块的摘要行：流式取最后段落首行、结束取首行，都剥掉 Markdown 标记；
 * 两者都取不到时退回字数（`12 字`）。正文全是空白时返回空串（调用方据此不画这一行）。
 */
export function thinkingPreview(text: string, streaming: boolean): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  const line = streaming ? latestParagraphFirstLine(trimmed) : firstLine(trimmed);
  const preview = plainText(line || firstLine(trimmed)).trim();
  return preview !== "" ? preview : `${trimmed.length} 字`;
}
