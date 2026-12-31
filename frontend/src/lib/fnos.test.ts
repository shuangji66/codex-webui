import { describe, expect, it } from "vitest";
import {
  authCallbackPath,
  authStatusOutcome,
  authSucceeded,
  isAuthCallbackPath,
  readAuthResult,
} from "./fnosAuth";
import { readAuthMessage } from "./fnosRouteAuth";
import { isProtectedDir } from "./dirs";
import { classifyAuthorizeResult, classifyPickResult, classifyRouteAuthResult, canRouteAuth, canPickFnos } from "./fnos";

describe("fnosAuth", () => {
  it("解析回调 query 里的 status 与 path JSON 数组", () => {
    const r = readAuthResult("?status=success&method=pickUserFile&path=%5B%22%2Fvol1%2Fa%22%5D&state=abc");
    expect(r.status).toBe("success");
    expect(r.paths).toEqual(["/vol1/a"]);
    expect(r.state).toBe("abc");
  });

  it("坏 JSON 的 path 当空数组处理", () => {
    const r = readAuthResult("?status=error&path=notjson");
    expect(r.paths).toEqual([]);
  });

  it("state 不一致时 authSucceeded 拒绝", () => {
    const r = readAuthResult("?status=success&state=good");
    expect(authSucceeded(r, "good")).toBe(true);
    expect(authSucceeded(r, "evil")).toBe(false);
  });

  it("isAuthCallbackPath 只认前缀+/callback", () => {
    expect(isAuthCallbackPath("/app/CodexWebUI/callback", "/app/CodexWebUI")).toBe(true);
    expect(isAuthCallbackPath("/app/CodexWebUI/callback/", "/app/CodexWebUI")).toBe(true);
    expect(isAuthCallbackPath("/app/CodexWebUI/", "/app/CodexWebUI")).toBe(false);
    expect(authCallbackPath("/app/CodexWebUI/")).toBe("/app/CodexWebUI/callback");
  });

  it("authStatusOutcome 区分 success/cancel/error", () => {
    expect(authStatusOutcome({ status: "success", paths: [] })).toBe("ok");
    expect(authStatusOutcome({ status: "error", error: "access_denied", paths: [] })).toBe("cancel");
    expect(authStatusOutcome({ status: "error", paths: [] })).toBe("error");
  });
});

describe("fnosRouteAuth", () => {
  it("postMessage 校验同源与 type", () => {
    const data = { type: "codexwebui:dir-auth", result: { status: "success", paths: ["/a"], state: "s1" } };
    expect(readAuthMessage(data, "https://a.local", "https://a.local")).not.toBeNull();
    expect(readAuthMessage(data, "https://evil.local", "https://a.local")).toBeNull();
    expect(readAuthMessage({ type: "other", result: {} }, "https://a.local", "https://a.local")).toBeNull();
  });
});

describe("fnos.ts 分类与判定", () => {
  it("authorize 回包：code 0 且 data!==false 为 ok；cancel 文案归取消", () => {
    expect(classifyAuthorizeResult({ code: 0, data: true })).toEqual({ state: "ok" });
    expect(classifyAuthorizeResult({ code: 1, msg: "Operation failed" })).toEqual({
      state: "denied",
      reason: "cancel",
    });
    expect(classifyAuthorizeResult({ code: 1, msg: "permission denied" })).toEqual({
      state: "denied",
      reason: "message",
      message: "permission denied",
    });
  });

  it("pick 空数组按取消处理，不能误判成功", () => {
    expect(classifyPickResult({ code: 0, data: [] }).state).toBe("denied");
    expect(classifyPickResult({ code: 0, data: ["/vol1/pick"] })).toEqual({ state: "ok", path: "/vol1/pick" });
  });

  it("route auth 结果必须 state 一致", () => {
    const ok = classifyRouteAuthResult({ status: "success", paths: ["/a"], state: "x" }, "x");
    expect(ok).toEqual({ state: "ok", paths: ["/a"] });
    const bad = classifyRouteAuthResult({ status: "success", paths: ["/a"], state: "y" }, "x");
    expect(bad.state).toBe("denied");
  });

  it("直连 TCP 端口（无网关前缀）不提供路由授权与飞牛选择入口", () => {
    expect(canRouteAuth("")).toBe(false);
    expect(canRouteAuth("/app/CodexWebUI")).toBe(true);
    expect(canPickFnos({ channel: "tcp", inHost: false, routeAuth: false })).toBe(false);
    expect(canPickFnos({ channel: "tcp", inHost: true, routeAuth: false })).toBe(false);
    expect(canPickFnos({ channel: "unix", inHost: false, routeAuth: true })).toBe(true);
  });
});

describe("isProtectedDir", () => {
  const guards = ["/vol1/@appcenter/CodexWebUI", "/vol1/@appdata/CodexWebUI"];

  it("自身、父目录、子目录都算受保护", () => {
    expect(isProtectedDir("/vol1/@appcenter/CodexWebUI", guards)).toBe(true);
    expect(isProtectedDir("/vol1/@appcenter", guards)).toBe(true);
    expect(isProtectedDir("/vol1/@appcenter/CodexWebUI/bin", guards)).toBe(true);
  });

  it("根目录受保护", () => {
    expect(isProtectedDir("/", guards)).toBe(true);
  });

  it("普通目录不受保护，前缀相似但不同目录也不误判", () => {
    expect(isProtectedDir("/vol1/share/docs", guards)).toBe(false);
    expect(isProtectedDir("/vol1/@appcenter/CodexWebUI2", guards)).toBe(false);
  });
});
