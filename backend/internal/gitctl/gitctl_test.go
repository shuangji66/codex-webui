package gitctl

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func initRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init", "-q", "-b", "main")
	runGit(t, dir, "config", "user.email", "t@example.com")
	runGit(t, dir, "config", "user.name", "Tester")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "commit", "-q", "-m", "initial")
	return dir
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_DATE=2026-01-01T00:00:00Z", "GIT_COMMITTER_DATE=2026-01-01T00:00:00Z")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v 失败: %v\n%s", args, err, out)
	}
	return string(out)
}

func TestStatusDiffStageCommitLog(t *testing.T) {
	dir := initRepo(t)
	ctx := t.Context()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "b.txt"), []byte("new\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := ReadStatus(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if !st.IsRepo || st.Branch != "main" || len(st.Entries) != 2 {
		t.Fatalf("状态不对: %+v", st)
	}
	diff, err := Diff(ctx, dir, "a.txt", false)
	if err != nil {
		t.Fatal(err)
	}
	if diff == "" {
		t.Fatal("应有 diff")
	}
	if err := Stage(ctx, dir, "a.txt"); err != nil {
		t.Fatal(err)
	}
	st2, err := ReadStatus(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if st2.Entries[0].Staged == nil {
		t.Fatalf("应已暂存: %+v", st2.Entries)
	}
	if err := Commit(ctx, dir, "second"); err != nil {
		t.Fatal(err)
	}
	page, err := Log(ctx, dir, LogOptions{Count: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Entries) != 2 || page.Entries[0].Subject != "second" {
		t.Fatalf("提交历史不对: %+v", page.Entries)
	}
	branches, err := ListBranches(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if branches.Current != "main" || len(branches.Names) == 0 {
		t.Fatalf("分支不对: %+v", branches)
	}
	detail, err := CommitDetails(ctx, dir, page.Entries[0].Hash)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Subject != "second" || detail.Diff == "" {
		t.Fatalf("提交详情不对: %+v", detail)
	}
	// 路径越界拒绝。
	if err := Stage(ctx, dir, "../x"); err == nil {
		t.Fatal("越界路径应被拒")
	}
	// 分支名白名单：不存在的分支不能 checkout。
	if err := Checkout(ctx, dir, "nope"); err == nil {
		t.Fatal("不存在的分支应报错")
	}
}

func TestFindReposAndScope(t *testing.T) {
	dir := t.TempDir()
	repo := filepath.Join(dir, "svc")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "init", "-q")
	repos, err := FindRepos(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(repos) != 1 || repos[0].Name != "svc" || repos[0].Path != "svc" {
		t.Fatalf("仓库扫描不对: %+v", repos)
	}
	if got := EnclosingRepo(repo); got != repo {
		t.Fatalf("EnclosingRepo = %q", got)
	}
	root, gitDir, commonDir, err := RepoScope(t.Context(), repo)
	if err != nil {
		t.Fatal(err)
	}
	if root == "" || gitDir == "" || commonDir == "" {
		t.Fatalf("RepoScope 不完整: %q %q %q", root, gitDir, commonDir)
	}
}
