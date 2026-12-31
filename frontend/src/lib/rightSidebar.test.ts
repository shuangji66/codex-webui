import { beforeEach, describe, expect, it } from "vitest";
import {
  asAddedDiff,
  decodeGitPath,
  diffStat,
  groupChanges,
  lineCountParts,
  parseDiffFiles,
  parseUnifiedDiff,
  pickRepo,
  refPills,
  refsLabel,
  statusOfXY,
} from "./git";
import { absolutePath, baseName, dirName, relativeToWorkspace, withinWorkspace } from "./filePath";
import {
  MAX_TERMINALS,
  loadRightTabs,
  maxTermSeq,
  nextTerminalLabel,
  parseRightTabs,
  rightTabsScope,
  saveRightTabs,
} from "./rightTabs";

describe("git status grouping", () => {
  it("splits staged / unstaged / conflict", () => {
    const groups = groupChanges([
      { path: "a.ts", xy: "M " },
      { path: "b.ts", xy: " M" },
      { path: "c.ts", xy: "MM" },
      { path: "d.ts", xy: "??" },
      { path: "e.ts", xy: "UU" },
    ]);
    expect(groups.staged.map((r) => r.entry.path)).toEqual(["a.ts", "c.ts"]);
    expect(groups.unstaged.map((r) => r.entry.path)).toEqual(["b.ts", "c.ts", "d.ts"]);
    expect(groups.conflicts.map((r) => r.entry.path)).toEqual(["e.ts"]);
  });

  it("maps untracked to U", () => {
    expect(statusOfXY("??")?.letter).toBe("U");
    expect(statusOfXY("  ")).toBeUndefined();
  });

  it("formats line count parts", () => {
    expect(lineCountParts({ additions: 2, deletions: 0 })).toEqual([{ text: "+2", tone: "text-ok" }]);
    expect(lineCountParts({ additions: 0, deletions: 0 })).toEqual([]);
    expect(lineCountParts({ additions: 0, deletions: 0, binary: true })[0]?.text).toBe("bin");
  });
});

describe("unified diff parsing", () => {
  const patch = `diff --git a/a.txt b/a.txt
index 1111111..2222222 100644
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
-one
+two
 keep
`;

  it("parses lines and counts", () => {
    const lines = parseUnifiedDiff(patch);
    expect(lines.filter((l) => l.kind === "add").map((l) => l.text)).toEqual(["two"]);
    expect(lines.filter((l) => l.kind === "del").map((l) => l.text)).toEqual(["one"]);
    expect(diffStat(lines)).toEqual({ added: 1, removed: 1 });
  });

  it("splits files and detects tags", () => {
    const files = parseDiffFiles(patch + "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hi\n");
    expect(files).toHaveLength(2);
    expect(files[0]!.path).toBe("a.txt");
    expect(files[1]!.path).toBe("new.txt");
    expect(files[1]!.tag).toBe("added");
    expect(files[1]!.added).toBe(1);
  });

  it("decodes quoted git paths", () => {
    expect(decodeGitPath('"\\346\\226\\207.md"')).toBe("文.md");
    expect(decodeGitPath("plain.md")).toBe("plain.md");
  });

  it("builds added pseudo-diff", () => {
    expect(asAddedDiff("a\nb\n")).toBe("+a\n+b");
  });

  it("parses ref pills and labels", () => {
    const pills = refPills("HEAD -> main, origin/main, tag: v1", new Set(["origin/main"]));
    expect(pills.map((p) => p.name)).toEqual(["main", "origin/main", "v1"]);
    expect(pills[1]!.kind).toBe("remote");
    expect(refsLabel("HEAD -> main, origin/main")).toBe("main, origin/main");
  });

  it("picks repo by cwd", () => {
    const repos = [
      { path: "svc", root: "/w/svc", name: "svc" },
      { path: "", root: "/w", name: "w" },
    ];
    expect(pickRepo(repos, "", "/w/svc/app")).toBe("/w/svc");
    expect(pickRepo(repos, "", "/w/other")).toBe("/w");
    expect(pickRepo(repos, "/w/svc", "/w")).toBe("/w/svc");
  });
});

describe("file paths", () => {
  it("relativizes and checks workspace", () => {
    expect(relativeToWorkspace("/w/a/b.ts", "/w")).toBe("a/b.ts");
    expect(relativeToWorkspace("/etc/passwd", "/w")).toBe("/etc/passwd");
    expect(withinWorkspace("/w/a.ts", "/w")).toBe(true);
    expect(withinWorkspace("/other/a.ts", "/w")).toBe(false);
    expect(absolutePath("../x/y", "/w/z")).toBe("/w/x/y");
    expect(baseName("a/b/c.ts")).toBe("c.ts");
    expect(dirName("a/b/c.ts")).toBe("a/b");
  });
});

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

describe("right sidebar tabs persistence", () => {
  beforeEach(() => installMemoryStorage());

  it("round-trips through storage", () => {
    const scope = rightTabsScope("/w", "conv1");
    expect(scope).toBe("s:conv1");
    saveRightTabs(scope, {
      cwd: "/w",
      tabs: [
        { id: "files-main", kind: "files", label: "文件" },
        { id: "term-2", kind: "terminal", label: "bash", terminalId: "abc" },
      ],
      activeId: "term-2",
    });
    const loaded = loadRightTabs(scope, "/w");
    expect(loaded?.tabs).toHaveLength(2);
    expect(loaded?.tabs[1]!.terminalId).toBe("abc");
    expect(loaded?.activeId).toBe("term-2");
    // cwd 不同视为没有存档。
    expect(loadRightTabs(scope, "/other")).toBeNull();
  });

  it("rejects garbage and caps terminals", () => {
    expect(parseRightTabs(null)).toBeNull();
    const raw = {
      cwd: "/w",
      tabs: [
        { id: "bad", kind: "nope" },
        ...Array.from({ length: MAX_TERMINALS + 3 }, (_, i) => ({ id: `term-${i + 1}`, kind: "terminal", label: "bash" })),
      ],
      activeId: "missing",
    };
    const parsed = parseRightTabs(raw);
    expect(parsed?.tabs.filter((t) => t.kind === "terminal")).toHaveLength(MAX_TERMINALS);
    expect(parsed?.activeId).toBe("");
  });

  it("computes sequence and labels", () => {
    expect(maxTermSeq([{ id: "term-4", kind: "terminal", label: "bash" }])).toBe(4);
    expect(nextTerminalLabel([])).toBe("bash");
    expect(nextTerminalLabel([{ id: "term-1", kind: "terminal", label: "bash" }])).toBe("bash 2");
  });
});
