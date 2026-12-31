import { describe, expect, it } from "vitest";
import {
  resolveKeySubmit,
  resolveSubmitMode,
  retireEchoes,
  type PendingEcho,
} from "./submission";

describe("resolveSubmitMode", () => {
  it("空闲时一律排队（后端直接起新轮）", () => {
    expect(resolveSubmitMode("steer", false, true)).toBe("queue");
    expect(resolveSubmitMode("queue", false, false)).toBe("queue");
  });
  it("运行中按偏好投递，修饰键取反", () => {
    expect(resolveSubmitMode("queue", true, false)).toBe("queue");
    expect(resolveSubmitMode("queue", true, true)).toBe("steer");
    expect(resolveSubmitMode("steer", true, false)).toBe("steer");
    expect(resolveSubmitMode("steer", true, true)).toBe("queue");
  });
});

describe("resolveKeySubmit", () => {
  const base = { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false };
  it("Shift+Enter / 输入法组合 / Alt 不提交", () => {
    expect(resolveKeySubmit({ ...base, shiftKey: true }, "queue", true)).toBeNull();
    expect(resolveKeySubmit({ ...base, isComposing: true }, "queue", true)).toBeNull();
    expect(resolveKeySubmit({ ...base, altKey: true }, "queue", true)).toBeNull();
    expect(resolveKeySubmit({ ...base, key: "a" }, "queue", true)).toBeNull();
  });
  it("普通 Enter 跟偏好，Ctrl/Meta+Enter 强制插话（运行中）", () => {
    expect(resolveKeySubmit(base, "queue", true)).toBe("queue");
    expect(resolveKeySubmit(base, "steer", true)).toBe("steer");
    expect(resolveKeySubmit({ ...base, ctrlKey: true }, "queue", true)).toBe("steer");
    expect(resolveKeySubmit({ ...base, metaKey: true }, "steer", true)).toBe("steer");
    expect(resolveKeySubmit({ ...base, ctrlKey: true }, "steer", false)).toBe("queue");
  });
});

describe("retireEchoes", () => {
  it("按 clientId 精确对账退休，不按文本误杀连发的相同消息", () => {
    const now = Date.now();
    const echoes: PendingEcho[] = [
      { localId: "echo-c1", clientUserMessageId: "c1", text: "一样的文本", placement: "transcript", createdAt: now },
      { localId: "echo-c2", clientUserMessageId: "c2", text: "一样的文本", placement: "transcript", createdAt: now },
    ];
    const turns = [
      {
        status: "inProgress",
        items: [{ type: "userMessage", raw: { id: "u1", clientId: "c1", content: [{ type: "text", text: "一样的文本" }] } }],
      },
    ];
    const left = retireEchoes(echoes, turns, false);
    expect(left.map((e) => e.clientUserMessageId)).toEqual(["c2"]);
  });

  it("轮结束时清掉未消费的 steering 回显；超时也清理", () => {
    const now = Date.now();
    const s: PendingEcho = { localId: "echo-s", clientUserMessageId: "cs", text: "插话", placement: "steering", createdAt: now };
    expect(retireEchoes([s], [], true)).toHaveLength(0);
    const old: PendingEcho = { ...s, placement: "transcript", createdAt: now - 61_000 };
    expect(retireEchoes([old], [], false)).toHaveLength(0);
  });
});
