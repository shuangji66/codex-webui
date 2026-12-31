// store 层的删除 / 归档行为（node 环境 + mock fetch）。
//
// 守两条容易出问题的口径：
//   1. 历史记录页里删掉 / 归档「当前打开的那条会话」时，**不能把用户踢回对话页**
//      （view 保持 "history"）；在对话页里删掉它才回草稿页（view = "chat"）。
//   2. 批量删除返回成功删除的条数；失败的留在列表里。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./useAppStore";
import type { Conversation } from "../transport/types";

const conv = (id: string, patch: Partial<Conversation> = {}): Conversation => ({
  id,
  title: `会话 ${id}`,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

const originalFetch = globalThis.fetch;
// `apiUrl()` 读 `document.querySelector("base")`（AGENTS.md 的 baseurl 规则）；
// node 测试环境没有 DOM，补一个最小 document 让它返回空前缀。
const hadDocument = "document" in globalThis;

beforeAll(() => {
  if (!hadDocument) {
    (globalThis as { document?: unknown }).document = { querySelector: () => null };
  }
});

afterAll(() => {
  if (!hadDocument) delete (globalThis as { document?: unknown }).document;
});

/** 用可控的失败集合替换 fetch；返回实际发出的 DELETE url 列表。 */
function mockApi(failIds: Set<string> = new Set()) {
  const deleted: string[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || (typeof input === "object" && "method" in input ? input.method : "GET");
    if (method === "DELETE" && url.includes("/api/conversation/")) {
      const id = decodeURIComponent(url.split("/api/conversation/")[1]);
      if (failIds.has(id)) {
        return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      }
      deleted.push(id);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    // GET /api/conversations（loadConversations）
    const list = useAppStore.getState().conversations;
    return new Response(JSON.stringify({ data: list }), { status: 200 });
  }) as typeof fetch;
  return deleted;
}

describe("删除 / 归档会话的落点", () => {
  beforeEach(() => {
    useAppStore.setState({
      conversations: [conv("a"), conv("b"), conv("c")],
      activeConversationId: null,
      newChatDraft: true,
      view: "chat",
      errorBanner: null,
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("在对话页删掉当前会话：回新对话草稿页", async () => {
    useAppStore.setState({ activeConversationId: "a", view: "chat" });
    mockApi();
    await useAppStore.getState().deleteConversation("a");
    expect(useAppStore.getState().activeConversationId).toBeNull();
    expect(useAppStore.getState().view).toBe("chat");
  });

  it("在历史记录页删掉当前会话：留在历史记录页", async () => {
    useAppStore.setState({ activeConversationId: "a", view: "history" });
    mockApi();
    await useAppStore.getState().deleteConversation("a");
    const s = useAppStore.getState();
    expect(s.activeConversationId).toBeNull();
    expect(s.view).toBe("history");
    expect(s.conversations.map((c) => c.id)).toEqual(["b", "c"]);
  });

  it("在历史记录页归档当前会话：留在历史记录页", async () => {
    useAppStore.setState({ activeConversationId: "a", view: "history" });
    mockApi();
    await useAppStore.getState().archiveConversation("a", true);
    const s = useAppStore.getState();
    expect(s.activeConversationId).toBeNull();
    expect(s.view).toBe("history");
  });

  it("在历史记录页删掉非当前会话：连当前会话都不动", async () => {
    useAppStore.setState({ activeConversationId: "c", view: "history" });
    mockApi();
    await useAppStore.getState().deleteConversation("a");
    const s = useAppStore.getState();
    expect(s.activeConversationId).toBe("c");
    expect(s.view).toBe("history");
  });
});

describe("deleteConversations 批量删除", () => {
  beforeEach(() => {
    useAppStore.setState({
      conversations: [conv("a"), conv("b"), conv("c")],
      activeConversationId: null,
      newChatDraft: true,
      view: "history",
      errorBanner: null,
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("按 id 去重并顺序删除，返回成功条数", async () => {
    const deleted = mockApi();
    const done = await useAppStore.getState().deleteConversations(["a", "a", "b"]);
    expect(done).toBe(2);
    expect(deleted).toEqual(["a", "b"]);
    expect(useAppStore.getState().conversations.map((c) => c.id)).toEqual(["c"]);
  });

  it("部分失败时失败的留在列表里", async () => {
    mockApi(new Set(["b"]));
    const done = await useAppStore.getState().deleteConversations(["a", "b"]);
    expect(done).toBe(1);
    expect(useAppStore.getState().conversations.map((c) => c.id)).toEqual(["b", "c"]);
  });

  it("批量删除当前会话时只回一次草稿（不每条都触发），且留在历史页", async () => {
    useAppStore.setState({ activeConversationId: "a", view: "history" });
    mockApi();
    const done = await useAppStore.getState().deleteConversations(["a", "b"]);
    expect(done).toBe(2);
    const s = useAppStore.getState();
    expect(s.view).toBe("history");
    expect(s.activeConversationId).toBeNull();
  });
});
