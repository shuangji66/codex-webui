// 服务端目录浏览的 API 封装 + 路径纯函数（「选择工作目录」弹窗用）。
//
// 与右侧栏文件树（/api/fs?op=list）的区别：只列子目录、带 parent、带 hidden 开关，
// 是给「把某个目录加为工作区」这条流程准备的（见 gateway.handleFSBrowse）。
import { apiGet, apiPost } from "./api";

export interface BrowseEntry {
  name: string;
  path: string;
}

export interface BrowseResult {
  path: string;
  parent: string;
  entries: BrowseEntry[];
}

/** 列出服务器上一个目录下的子目录。path 为空时由后端选起点（当前工作区）。 */
export function browseDirs(path: string, hidden: boolean): Promise<BrowseResult> {
  const q = new URLSearchParams();
  if (path.trim()) q.set("path", path.trim());
  if (hidden) q.set("hidden", "1");
  return apiGet<BrowseResult>(`/api/fs/browse?${q.toString()}`);
}

/** 在 parent 下新建一层子目录，返回新目录绝对路径。 */
export async function mkdirUnder(parent: string, name: string): Promise<string> {
  const r = await apiPost<{ path?: string }>("/api/fs/mkdir", { parent, name });
  if (!r.path) throw new Error("创建目录失败");
  return r.path;
}

/** 路径最后一段（显示名用）；根目录回 "/"。 */
export function baseName(p: string): string {
  const clean = p.replace(/\/+$/, "");
  if (!clean) return "/";
  const i = clean.lastIndexOf("/");
  return i >= 0 ? clean.slice(i + 1) : clean;
}

/**
 * 从候选里挑第一个可用的默认 cwd。
 *
 * **根目录 `/` 永远跳过**：旧版本把 `/` 存进过 localStorage / 工作区文件，
 * 沿用下去等于把整个文件系统当默认工作区（与后端 workspace.Open 的种子规则一致）。
 */
export function pickUsableCwd(...candidates: (string | null | undefined)[]): string {
  for (const raw of candidates) {
    const p = (raw ?? "").trim();
    if (!p) continue;
    if (p.replace(/\/+$/, "") === "") continue; // "/" 或 "///"
    return p;
  }
  return "";
}

/** 父目录；已在根目录时回空串（界面据此不显示「上一级」）。 */
export function parentDir(p: string): string {
  const clean = p.replace(/\/+$/, "");
  if (!clean) return "";
  const i = clean.lastIndexOf("/");
  if (i <= 0) return "";
  return clean.slice(0, i);
}
