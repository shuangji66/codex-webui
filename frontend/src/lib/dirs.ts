// 飞牛「已授权目录」页纯函数：判断一个路径是否属于应用自身目录（不能撤销）。
//
// 规则必须与后端 gateway.protectedConflict 一致：
// 命中「等于 / 是它的祖先 / 在它里面」都算冲突，撤销父目录同样会让应用目录失去 ACL。

function trimSlash(p: string): string {
  return p.replace(/\/+$/, "");
}

export function isProtectedDir(path: string, protectedDirs: readonly string[]): boolean {
  const raw = path.trim();
  if (!raw) return false;
  const isRoot = raw.replace(/\/+$/, "") === "";
  const target = isRoot ? "/" : trimSlash(raw);
  return protectedDirs.some((entry) => {
    const g = entry.trim();
    if (!g) return false;
    if (isRoot || g.replace(/\/+$/, "") === "") return true;
    const guard = trimSlash(g);
    return target === guard || target.startsWith(`${guard}/`) || guard.startsWith(`${target}/`);
  });
}
