// 右侧栏文件树 / Git 面板的纯函数：porcelain 状态分组、unified diff 解析、路径/引用展示。
//
// 把规则放在这里而不是塞进组件：这两块最容易回归，单测覆盖成本也最低。

export type GitTone = "modified" | "added" | "deleted" | "untracked" | "renamed" | "copied" | "conflict";

export interface GitStatusEntry {
  path: string;
  xy: string;
  staged?: GitLineCounts;
  unstaged?: GitLineCounts;
}

export interface GitLineCounts {
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface GitFileStatus {
  letter: string;
  tone: GitTone;
  staged: boolean;
  unstaged: boolean;
  conflict: boolean;
}

function toneOfLetter(letter: string): GitTone | undefined {
  switch (letter) {
    case "M":
    case "T":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "conflict";
    default:
      return undefined;
  }
}

/** 解析 porcelain 的 XY 两字母；干净/忽略项返回 undefined。 */
export function statusOfXY(xy: string): GitFileStatus | undefined {
  if (xy === "??") return { letter: "U", tone: "untracked", staged: false, unstaged: true, conflict: false };
  if (xy.length < 2 || xy === "!!") return undefined;
  const x = xy[0]!;
  const y = xy[1]!;
  if (x === " " && y === " ") return undefined;
  const staged = x !== " " && x !== "?";
  const unstaged = y !== " " && y !== "?";
  const conflict = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
  const tone = conflict ? "conflict" : toneOfLetter(staged ? x : y) ?? "modified";
  return { letter: staged ? x : y, tone, staged, unstaged, conflict };
}

export interface ChangeRow {
  entry: GitStatusEntry;
  xy: string;
  status: GitFileStatus;
}

export interface ChangeGroups {
  conflicts: ChangeRow[];
  staged: ChangeRow[];
  unstaged: ChangeRow[];
}

/** 把 status 列表拆成 Merge / Staged / Changes 三组。 */
export function groupChanges(entries: readonly GitStatusEntry[]): ChangeGroups {
  const conflicts: ChangeRow[] = [];
  const staged: ChangeRow[] = [];
  const unstaged: ChangeRow[] = [];
  for (const entry of entries) {
    const status = statusOfXY(entry.xy);
    if (!status) continue;
    if (status.conflict) {
      conflicts.push({ entry, xy: entry.xy, status });
      continue;
    }
    if (status.staged) {
      const xy = `${entry.xy[0] ?? " "} `;
      staged.push({ entry, xy, status: statusOfXY(xy) ?? status });
    }
    if (status.unstaged) {
      const xy = entry.xy === "??" ? "??" : ` ${entry.xy[1] ?? " "}`;
      unstaged.push({ entry, xy, status: statusOfXY(xy) ?? status });
    }
  }
  const byPath = (a: ChangeRow, b: ChangeRow) => a.entry.path.localeCompare(b.entry.path);
  conflicts.sort(byPath);
  staged.sort(byPath);
  unstaged.sort(byPath);
  return { conflicts, staged, unstaged };
}

export type DiffKind = "meta" | "hunk" | "add" | "del" | "ctx";

export interface DiffLine {
  kind: DiffKind;
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  tag?: "added" | "deleted" | "renamed" | "binary";
  lines: DiffLine[];
  added: number;
  removed: number;
}

/** 解析 unified diff 文本（`git diff -U3` 的输出）。 */
export function parseUnifiedDiff(text: string): DiffLine[] {
  return parseDiffFiles(text).flatMap((file) => file.lines);
}

/** 按文件切分 unified diff。 */
export function parseDiffFiles(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  let current: DiffFile | null = null;

  const start = (): DiffFile => {
    const file: DiffFile = { path: "", lines: [], added: 0, removed: 0 };
    files.push(file);
    return file;
  };

  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      current = start();
      current.lines.push({ kind: "meta", text: raw });
      const rest = raw.slice("diff --git ".length);
      const split = splitGitHeaderPaths(rest);
      if (split) {
        current.oldPath = split.old;
        current.path = stripDiffPrefix(split.new);
      }
      continue;
    }
    if (current === null) {
      if (raw === "") continue;
      current = start();
    }
    if (raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      inHunk = true;
      current.lines.push({ kind: "hunk", text: raw });
      continue;
    }
    // `---` / `+++` 只在 hunk 外是文件头；hunk 内它们是内容行。
    if (!inHunk && (raw.startsWith("--- ") || raw.startsWith("+++ "))) {
      current.lines.push({ kind: "meta", text: raw });
      if (raw.startsWith("+++ ")) {
        const path = stripDiffPrefix(headerPath(raw.slice(4)));
        if (path && path !== "/dev/null") current.path = path;
      } else {
        const path = stripDiffPrefix(headerPath(raw.slice(4)));
        if (path && path !== "/dev/null" && !current.oldPath) current.oldPath = path;
      }
      continue;
    }
    if (!inHunk && raw.startsWith("rename from ")) {
      current.oldPath = headerPath(raw.slice("rename from ".length));
      current.tag = "renamed";
      current.lines.push({ kind: "meta", text: raw });
      continue;
    }
    if (!inHunk && raw.startsWith("rename to ")) {
      current.path = headerPath(raw.slice("rename to ".length));
      current.lines.push({ kind: "meta", text: raw });
      continue;
    }
    if (raw.startsWith("Binary files ") || raw === "GIT binary patch") {
      inHunk = false;
      current.tag = "binary";
      current.lines.push({ kind: "meta", text: raw });
      continue;
    }
    if (!inHunk && raw.startsWith("new file mode ")) current.tag = "added";
    if (!inHunk && raw.startsWith("deleted file mode ")) current.tag = "deleted";
    if (
      !inHunk &&
      (raw.startsWith("index ") ||
        raw.startsWith("new file mode ") ||
        raw.startsWith("deleted file mode ") ||
        raw.startsWith("similarity index ") ||
        raw.startsWith("old mode ") ||
        raw.startsWith("new mode "))
    ) {
      current.lines.push({ kind: "meta", text: raw });
      continue;
    }
    if (raw.startsWith("\\ No newline")) {
      current.lines.push({ kind: "meta", text: raw });
      continue;
    }
    if (inHunk) {
      if (raw.startsWith("+")) {
        current.lines.push({ kind: "add", text: raw.slice(1), newNo });
        current.added += 1;
        newNo += 1;
      } else if (raw.startsWith("-")) {
        current.lines.push({ kind: "del", text: raw.slice(1), oldNo });
        current.removed += 1;
        oldNo += 1;
      } else if (raw.startsWith(" ")) {
        current.lines.push({ kind: "ctx", text: raw.slice(1), oldNo, newNo });
        oldNo += 1;
        newNo += 1;
      } else if (raw === "") {
        // diff 末尾的空行不是内容。
      } else {
        current.lines.push({ kind: "ctx", text: raw, oldNo, newNo });
        oldNo += 1;
        newNo += 1;
      }
      continue;
    }
    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", text: raw.slice(1) });
      current.added += 1;
    } else if (raw !== "") {
      current.lines.push({ kind: "meta", text: raw });
    }
  }
  for (const file of files) {
    if (!file.path && file.oldPath) file.path = file.oldPath;
    if (file.oldPath === file.path) file.oldPath = undefined;
  }
  return files;
}

function headerPath(raw: string): string {
  return decodeGitPath(raw.endsWith("\t") ? raw.slice(0, -1) : raw);
}

function stripDiffPrefix(path: string): string {
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

function splitGitHeaderPaths(rest: string): { old: string; new: string } | null {
  if (rest.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
    if (quoted) return { old: decodeGitPath(quoted[1]!), new: decodeGitPath(quoted[2]!) };
    return null;
  }
  for (let at = rest.indexOf(" b/"); at !== -1; at = rest.indexOf(" b/", at + 1)) {
    const oldPath = rest.slice(0, at);
    const newPath = rest.slice(at + 1);
    if (oldPath.startsWith("a/") && newPath.startsWith("b/") && oldPath.slice(2) === newPath.slice(2)) {
      return { old: oldPath.slice(2), new: newPath.slice(2) };
    }
  }
  const at = rest.lastIndexOf(" b/");
  if (at === -1) return null;
  const oldPath = rest.slice(0, at);
  const newPath = rest.slice(at + 1);
  if (!oldPath.startsWith("a/") || !newPath.startsWith("b/")) return null;
  return { old: oldPath.slice(2), new: newPath.slice(2) };
}

/** 还原 git 的 C 引用路径（`"\346\226\207.md"` → `文.md`）。 */
export function decodeGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]!;
    if (char !== "\\") {
      for (const byte of encoder.encode(char)) bytes.push(byte);
      continue;
    }
    const next = body[i + 1];
    const simple = next === undefined ? undefined : escapes[next];
    if (simple !== undefined) {
      bytes.push(simple);
      i += 1;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += octal[0].length;
      continue;
    }
    for (const byte of encoder.encode(char)) bytes.push(byte);
  }
  return decoder.decode(new Uint8Array(bytes));
}

/** 统计 diff 的增删行数（只数 add/del）。 */
export function diffStat(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
  }
  return { added, removed };
}

/** 把纯文本包装成「整文件新增」的伪 diff，供未跟踪文件预览。 */
export function asAddedDiff(text: string): string {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => `+${line}`).join("\n");
}

export type FilePreviewKind = "markdown" | "html" | "image" | "pdf" | "text";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"]);

/** 扩展名 → 预览方式；未知扩展名按文本尝试（后端会判定二进制）。 */
export function previewKind(name: string): FilePreviewKind {
  const ext = extensionOf(name);
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (IMAGE_EXT.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  return "text";
}

export function extensionOf(name: string): string {
  const base = name.split("/").pop() ?? name;
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx + 1).toLowerCase();
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export interface LineCountPart {
  text: string;
  tone: string;
}

/** Git 数字徽标的分段（每段自带色调，调用方逐段渲染）。 */
export function lineCountParts(counts: GitLineCounts | undefined): LineCountPart[] {
  if (!counts) return [];
  if (counts.binary) return [{ text: "bin", tone: "text-faint" }];
  const parts: LineCountPart[] = [];
  if (counts.additions > 0) parts.push({ text: `+${counts.additions}`, tone: "text-ok" });
  if (counts.deletions > 0) parts.push({ text: `−${counts.deletions}`, tone: "text-danger" });
  return parts;
}

/** 分支/引用展示：`HEAD -> main, origin/main` → 去掉 HEAD 前缀。 */
export function refsLabel(refs: string): string {
  return refs
    .split(",")
    .map((r) => r.trim().replace(/^HEAD -> /, ""))
    .filter(Boolean)
    .join(", ");
}

/** 提交行上的一个 ref 胶囊（本地分支 / 远程分支 / 标签 / 当前 HEAD）。 */
export interface RefPill {
  name: string;
  kind: "head" | "local" | "remote" | "tag";
  current: boolean;
}

/** 把 `git log --decorate=short` 的 `%D` 拆成胶囊。 */
export function refPills(refs: string, remotes: ReadonlySet<string> = new Set()): RefPill[] {
  const items = refs
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  const atHead = items.includes("HEAD");
  const pills: RefPill[] = [];
  for (const item of items) {
    if (item === "HEAD") continue;
    if (item.startsWith("HEAD -> ")) {
      pills.push({ name: item.slice("HEAD -> ".length), kind: "head", current: true });
      continue;
    }
    if (item.startsWith("tag: ")) {
      pills.push({ name: item.slice("tag: ".length), kind: "tag", current: false });
      continue;
    }
    pills.push({ name: item, kind: remotes.has(item) ? "remote" : "local", current: false });
  }
  if (atHead && !pills.some((pill) => pill.current)) {
    pills.unshift({ name: "HEAD", kind: "head", current: true });
  }
  return pills;
}

/** 工作区里的仓库项。 */
export interface RepoRef {
  path: string;
  root: string;
  name?: string;
  nested?: boolean;
}

function repoName(r: RepoRef): string {
  const name = r.name?.trim();
  if (name) return name;
  const segs = r.path.split("/").filter(Boolean);
  return segs[segs.length - 1] ?? r.path ?? r.root;
}

/** 每个仓库 chip 的展示文案，按 root 索引（重名时改显示相对路径）。 */
export function repoLabels(repos: readonly RepoRef[]): Map<string, string> {
  const names = repos.map(repoName);
  const counts = new Map<string, number>();
  for (const name of names) {
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  repos.forEach((r, i) => {
    const name = names[i] ?? r.root;
    const dup = (counts.get(name.toLowerCase()) ?? 0) > 1;
    labels.set(r.root, dup && r.path ? r.path : name);
  });
  return labels;
}

/** 包含 cwd 的最内层仓库（没有时返回空串）。 */
function repoContaining(repos: readonly RepoRef[], cwd: string): string {
  if (!cwd) return "";
  let best = "";
  for (const repo of repos) {
    const root = repo.root.replace(/[/\\]+$/, "");
    if (!root) continue;
    if ((cwd === root || cwd.startsWith(root + "/")) && root.length > best.length) best = root;
  }
  return best;
}

/** 选哪个仓库：保持当前选中；否则选 cwd 所在仓库；再否则工作区根，最后第一个。 */
export function pickRepo(repos: RepoRef[], current: string, cwd = "", cwdRepo = ""): string {
  if (current && repos.some((r) => r.root === current)) return current;
  const inside = cwdRepo || repoContaining(repos, cwd);
  if (inside) return repos.some((r) => r.root === inside) ? inside : "";
  const root = repos.find((r) => r.path === "");
  return (root ?? repos[0])?.root ?? "";
}

/** 分支 / 引用展示用的颜色（不用 i18n）。 */
export const TONE_TEXT: Record<GitTone, string> = {
  modified: "text-warn",
  added: "text-ok",
  deleted: "text-danger",
  untracked: "text-muted",
  renamed: "text-brand",
  copied: "text-brand",
  conflict: "text-danger",
};
