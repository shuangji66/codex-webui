// 文件路径的显示与打开口径（对齐 ccweb 的 lib/filePath）。

function trimRoot(dir: string): string {
  return dir.replace(/\/+$/, "");
}

/** 把工作区内的绝对路径折成相对路径（显示用）。 */
export function relativeToWorkspace(path: string, cwd: string): string {
  const raw = path.trim();
  if (!raw || !cwd) return raw;
  const root = trimRoot(cwd.trim());
  if (!root) return raw;
  if (!raw.startsWith("/")) return raw;
  if (raw === root) return ".";
  if (!raw.startsWith(`${root}/`)) return raw;
  return raw.slice(root.length + 1);
}

/** 路径是否落在工作区内。 */
export function withinWorkspace(path: string, cwd: string): boolean {
  const raw = path.trim();
  if (!raw || !cwd) return false;
  const root = trimRoot(cwd.trim());
  if (!root) return false;
  if (!raw.startsWith("/")) return true;
  if (raw === root) return true;
  return raw.startsWith(`${root}/`);
}

/** 绝对路径归一：相对写法按 cwd 拼成绝对路径，并消掉 `.` / `..`。 */
export function absolutePath(path: string, cwd: string): string {
  const raw = path.trim();
  if (!raw) return "";
  const base = trimRoot(cwd.trim());
  const joined = raw.startsWith("/") ? raw : base ? `${base}/${raw}` : "";
  if (!joined) return "";
  const out: string[] = [];
  for (const seg of joined.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return `/${out.join("/")}`;
}

/** 文件名（含扩展名）；没有斜杠时原样返回。 */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** 所在目录（相对路径）；根目录的文件返回空串。 */
export function dirName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : "";
}
