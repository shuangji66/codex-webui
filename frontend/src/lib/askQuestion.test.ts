import { describe, expect, it } from "vitest";
import {
  buildAskAnswers,
  emptyAskDrafts,
  firstUnanswered,
  isDraftAnswered,
  parseAskQuestions,
  splitRecommended,
  type AskQuestion,
} from "./askQuestion";

const PARAMS = {
  threadId: "t-1",
  turnId: "turn-1",
  itemId: "item-1",
  isBlocking: true,
  questions: [
    {
      id: "db",
      header: "数据库",
      question: "用哪个数据库？",
      options: [
        { label: "Postgres (Recommended)", description: "事务与扩展都成熟" },
        { label: "SQLite", description: "零运维" },
      ],
    },
    { id: "note", header: "备注", question: "还有别的要说明吗？", options: null, isOther: true },
  ],
};

describe("parseAskQuestions", () => {
  it("解析题目与选项，拆出推荐标记", () => {
    const qs = parseAskQuestions(PARAMS);
    expect(qs).toHaveLength(2);
    expect(qs[0]).toMatchObject({ id: "db", header: "数据库", question: "用哪个数据库？", isOther: false, isSecret: false });
    expect(qs[0].options.map((o) => o.label)).toEqual(["Postgres (Recommended)", "SQLite"]);
    expect(qs[0].options[0]).toMatchObject({ display: "Postgres", recommended: true, description: "事务与扩展都成熟" });
    expect(qs[1].options).toEqual([]);
    expect(qs[1].isOther).toBe(true);
  });

  it("结构不对（缺 id / 缺题面 / 没有 questions）整体返回空，交给调用方回落", () => {
    expect(parseAskQuestions(null)).toEqual([]);
    expect(parseAskQuestions({})).toEqual([]);
    expect(parseAskQuestions({ questions: [] })).toEqual([]);
    expect(parseAskQuestions({ questions: [{ id: "a", header: "h", question: "  " }] })).toEqual([]);
    expect(parseAskQuestions({ questions: [{ header: "h", question: "q" }] })).toEqual([]);
    // id 重复也不行：answers 是按 id 做键的 map，重了会丢一题
    expect(
      parseAskQuestions({
        questions: [
          { id: "a", header: "h", question: "q1" },
          { id: "a", header: "h", question: "q2" },
        ],
      }),
    ).toEqual([]);
  });

  it("单个坏选项只跳过它自己，不废掉整题", () => {
    const qs = parseAskQuestions({
      questions: [{ id: "a", header: "h", question: "q", options: [{ label: "  " }, { label: "ok" }] }],
    });
    expect(qs).toHaveLength(1);
    expect(qs[0].options.map((o) => o.label)).toEqual(["ok"]);
  });
});

describe("splitRecommended", () => {
  it("认英文与中文的推荐后缀（只认行尾）", () => {
    expect(splitRecommended("A (Recommended)")).toEqual({ label: "A", recommended: true });
    expect(splitRecommended("A（推荐）")).toEqual({ label: "A", recommended: true });
    expect(splitRecommended("A (recommended) extra")).toEqual({ label: "A (recommended) extra", recommended: false });
  });
});

describe("草稿与答案编码", () => {
  const qs: AskQuestion[] = parseAskQuestions(PARAMS);

  it("空草稿每题都是未答；选了 / 写了 / 跳过了才算答过", () => {
    const drafts = emptyAskDrafts(qs);
    expect(qs.map((q) => isDraftAnswered(drafts[q.id]))).toEqual([false, false]);
    expect(firstUnanswered(qs, drafts)).toBe(0);
    expect(isDraftAnswered({ selected: "SQLite", custom: "", skipped: false })).toBe(true);
    expect(isDraftAnswered({ selected: "", custom: "  ", skipped: false })).toBe(false);
    expect(isDraftAnswered({ selected: "", custom: "", skipped: true })).toBe(true);
  });

  it("按题目 id 编码成 {answers: {id: {answers: [文本]}}}", () => {
    const drafts = {
      db: { selected: "SQLite", custom: "", skipped: false },
      note: { selected: "", custom: "记得迁移", skipped: false },
    };
    expect(buildAskAnswers(qs, drafts)).toEqual({
      answers: { db: { answers: ["SQLite"] }, note: { answers: ["记得迁移"] } },
    });
  });

  it("自由文本优先于选项；跳过的题不进 answers（空答案 = 让模型自己判断）", () => {
    const drafts = {
      db: { selected: "SQLite", custom: "用 Postgres 15", skipped: false },
      note: { selected: "", custom: "", skipped: true },
    };
    expect(buildAskAnswers(qs, drafts)).toEqual({ answers: { db: { answers: ["用 Postgres 15"] } } });
  });
});
