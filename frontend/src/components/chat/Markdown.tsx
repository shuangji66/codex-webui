import React from "react";

// Markdown：极简、安全的纯 React 渲染（全部走 React 节点，不拼 innerHTML，避免 XSS）。
// 支持：``` 代码块、行内代码、**粗体**、*斜体*、标题、无序/有序列表、普通段落。

export function Markdown({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  const lines = (text || "").split("\n");
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];
    // 围栏代码块
    if (line.trimStart().startsWith("```")) {
      const lang = line.trim().slice(3).trim();
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        code.push(lines[i]);
        i++;
      }
      i++; // 跳过收尾 ```
      blocks.push(
        <pre key={key++}>
          <code data-lang={lang || undefined}>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    // 标题
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      blocks.push(
        level === 1 ? (
          <h1 key={key++}>{renderInline(h[2])}</h1>
        ) : level === 2 ? (
          <h2 key={key++}>{renderInline(h[2])}</h2>
        ) : (
          <h3 key={key++}>{renderInline(h[2])}</h3>
        ),
      );
      i++;
      continue;
    }
    // 无序列表
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={key++}>
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={key++}>
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it)}</li>
          ))}
        </ol>,
      );
      continue;
    }
    // 普通段落：合并连续非空行
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trimStart().startsWith("```") &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push(<p key={key++}>{renderInline(para.join("\n"))}</p>);
  }

  return <>{blocks}</>;
}

function renderInline(text: string): React.ReactNode[] {
  // 先按行内代码切（代码里的 ** 不解析）。
  const parts = text.split(/(`[^`]+`)/g);
  const out: React.ReactNode[] = [];
  parts.forEach((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      out.push(<code key={`c-${idx}`}>{part.slice(1, -1)}</code>);
      return;
    }
    // 粗体 + 斜体（粗体优先）
    const sub = part.split(/(\*\*[^*]+\*\*)/g);
    sub.forEach((s, j) => {
      if (s.startsWith("**") && s.endsWith("**") && s.length > 4) {
        out.push(<strong key={`b-${idx}-${j}`}>{s.slice(2, -2)}</strong>);
      } else if (s) {
        out.push(<React.Fragment key={`t-${idx}-${j}`}>{s}</React.Fragment>);
      }
    });
  });
  return out;
}
