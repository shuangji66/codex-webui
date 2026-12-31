// 右侧栏（文件 / Git）用到的协议类型。

export interface FsEntry {
  name: string;
  /** 相对工作区根的 POSIX 路径。 */
  path: string;
  type: "dir" | "file" | "other";
  size?: number;
}

export interface FsListing {
  root: string;
  path: string;
  entries: FsEntry[];
  truncated?: boolean;
}

export interface FsFile {
  path: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string;
  mtime_ms?: number;
}

export interface FsStat {
  path: string;
  dir: boolean;
  size: number;
  mtime: number;
  mtime_ms?: number;
}

export interface GitRepo {
  path: string;
  name: string;
  root: string;
  nested?: boolean;
}

export interface GitStatusEntry {
  path: string;
  xy: string;
  staged?: { additions: number; deletions: number; binary?: boolean };
  unstaged?: { additions: number; deletions: number; binary?: boolean };
}

export interface GitStatus {
  is_repo: boolean;
  branch?: string;
  upstream?: string;
  head?: string;
  ahead?: number;
  behind?: number;
  detached?: boolean;
  entries: GitStatusEntry[];
  truncated?: boolean;
  root?: string;
}

export interface GitLogEntry {
  hash: string;
  hash_full: string;
  parents: string[];
  subject: string;
  author: string;
  date: string;
  refs: string;
}

export interface GitLogPage {
  entries: GitLogEntry[];
  has_more?: boolean;
}

export interface GitCommit {
  hash: string;
  hash_full: string;
  subject: string;
  message: string;
  author: string;
  author_email?: string;
  date: string;
  parents: string[];
  refs: string;
  diff: string;
}

export interface GitBranchRef {
  ref: string;
  name: string;
  remote?: boolean;
}

export interface GitBranches {
  current: string;
  names: string[];
  refs: GitBranchRef[];
}
