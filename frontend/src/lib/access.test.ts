import { describe, expect, it } from "vitest";
import {
  LOGIN_TTL_DEFAULT,
  LOGIN_TTL_MAX,
  LOGIN_TTL_MIN,
  TCP_PORT_MAX,
  TCP_PORT_MIN,
  clampLoginTTL,
  passwordIssue,
  validTCPPort,
} from "./access";

describe("validTCPPort", () => {
  it("接受范围内端口", () => {
    expect(validTCPPort(TCP_PORT_MIN)).toBe(true);
    expect(validTCPPort("1618")).toBe(true);
    expect(validTCPPort(TCP_PORT_MAX)).toBe(true);
  });

  it("拒绝特权端口与越界端口", () => {
    expect(validTCPPort(80)).toBe(false);
    expect(validTCPPort("1024")).toBe(false);
    expect(validTCPPort(65536)).toBe(false);
    expect(validTCPPort(0)).toBe(false);
  });

  it("拒绝非整数与空值", () => {
    expect(validTCPPort("1618.5")).toBe(false);
    expect(validTCPPort("")).toBe(false);
    expect(validTCPPort("abc")).toBe(false);
  });
});

describe("clampLoginTTL", () => {
  it("落在 12/24/36/48/60/72 这些档位上", () => {
    for (const v of [12, 24, 36, 48, 60, 72]) expect(clampLoginTTL(v)).toBe(v);
  });

  it("不在档位上的值归到最近档位", () => {
    expect(clampLoginTTL(28)).toBe(24);
    expect(clampLoginTTL(30)).toBe(36);
    expect(clampLoginTTL(31)).toBe(36);
    expect(clampLoginTTL(7)).toBe(LOGIN_TTL_MIN);
  });

  it("越界与脏值夹到两端或默认值", () => {
    expect(clampLoginTTL(0)).toBe(LOGIN_TTL_MIN);
    expect(clampLoginTTL(1000)).toBe(LOGIN_TTL_MAX);
    expect(clampLoginTTL(Number.NaN)).toBe(LOGIN_TTL_DEFAULT);
  });
});

describe("passwordIssue", () => {
  it("合规密码返回 null", () => {
    expect(passwordIssue("s3cret123")).toBeNull();
    expect(passwordIssue("密码password1")).toBeNull();
  });

  it("按最短的失败原因返回", () => {
    expect(passwordIssue("abc1")).toBe("short");
    expect(passwordIssue("abcdefgh")).toBe("digit");
    expect(passwordIssue("12345678")).toBe("letter");
    expect(passwordIssue("a".repeat(129) + "1")).toBe("long");
    expect(passwordIssue("abc12345\u0000")).toBe("control");
  });
});
