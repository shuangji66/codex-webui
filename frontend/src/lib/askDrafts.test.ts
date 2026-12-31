import { beforeEach, describe, expect, it } from "vitest";
import { clearAskProgress, loadAskProgress, saveAskProgress, MAX_ASK_DRAFTS } from "./askDrafts";
import { parseAskQuestions, type AskDraft } from "./askQuestion";

const QS = parseAskQuestions({
  questions: [
    { id: "db", header: "数据库", question: "用哪个数据库？" },
    { id: "note", header: "备注", question: "还有别的要说明吗？" },
  ],
});

function draft(selected: string, custom = "", skipped = false): AskDraft {
  return { selected, custom, skipped };
}

// node 环境没有 localStorage：给一个内存实现（测试只用它跑存取往返）。
function installMemoryStorage(): void {
  const map = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, String(value)),
  };
}

beforeEach(() => installMemoryStorage());

describe("askDrafts", () => {
  it("按 requestId 存取，题号越界会被夹回合法范围", () => {
    saveAskProgress("req-1", 5, { db: draft("SQLite"), note: draft("", "补充") });
    const got = loadAskProgress("req-1", QS);
    expect(got?.index).toBe(1);
    expect(got?.drafts).toEqual({ db: draft("SQLite"), note: draft("", "补充") });
  });

  it("题目 id 对不上（另一轮提问）就丢弃草稿", () => {
    saveAskProgress("req-2", 0, { db: draft("SQLite"), note: draft("") });
    const other = parseAskQuestions({ questions: [{ id: "x", header: "h", question: "q" }] });
    expect(loadAskProgress("req-2", other)).toBeNull();
  });

  it("没有任何作答时不落空草稿（否则挤掉真正有用的草稿）", () => {
    saveAskProgress("req-empty", 0, { db: draft(""), note: draft("", "  ") });
    expect(loadAskProgress("req-empty", QS)).toBeNull();
  });

  it("清空后读不到", () => {
    saveAskProgress("req-clear", 0, { db: draft("SQLite"), note: draft("") });
    clearAskProgress("req-clear");
    expect(loadAskProgress("req-clear", QS)).toBeNull();
  });

  it("超过上限时按最近编辑淘汰", () => {
    for (let i = 0; i < MAX_ASK_DRAFTS + 3; i += 1) {
      saveAskProgress(`req-${i}`, 0, { db: draft("SQLite"), note: draft("") });
    }
    expect(loadAskProgress("req-0", QS)).toBeNull();
    expect(loadAskProgress(`req-${MAX_ASK_DRAFTS + 2}`, QS)).not.toBeNull();
  });
});
