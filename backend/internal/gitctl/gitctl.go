// Package gitctl 是右侧栏的 Git 封装：调系统 git CLI（不引第三方库）。
// 禁止 shell 拼接：一律用 exec.Command 的参数数组。
//
// 安全边界：
//   - cwd 由网关校验必须落在授权目录内；
//   - path 只接受仓库内相对路径，拒绝绝对路径与 `..` 分量；
//   - 所有路径参数前加 --literal-pathspecs，防止 `a[1].txt` 被当通配符误伤；
//   - rev / hash / 分支前加 --end-of-options，防止以 `-` 开头的参数变成选项。
package gitctl

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"codexwebui/backend/internal/netproxy"
)

// 输出与行数上限：一个病态仓库不能把网关内存打爆。
const (
	maxOutputBytes = 8 << 20
	maxEntries     = 2000
	commandTimeout = 25 * time.Second
)

// LineCounts 是一侧的增删行数；Binary 为 true 时表示 git 报告 `-`/`-`。
type LineCounts struct {
	Additions int  `json:"additions"`
	Deletions int  `json:"deletions"`
	Binary    bool `json:"binary,omitempty"`
}

// StatusEntry 是 `git status --porcelain=v2` 的一条文件记录。
type StatusEntry struct {
	Path     string      `json:"path"`
	XY       string      `json:"xy"`
	Staged   *LineCounts `json:"staged,omitempty"`
	Unstaged *LineCounts `json:"unstaged,omitempty"`
}

// Snapshot 是 Git 面板快照。
type Snapshot struct {
	IsRepo    bool          `json:"is_repo"`
	Branch    string        `json:"branch,omitempty"`
	Upstream  string        `json:"upstream,omitempty"`
	Head      string        `json:"head,omitempty"`
	Ahead     int           `json:"ahead,omitempty"`
	Behind    int           `json:"behind,omitempty"`
	Detached  bool          `json:"detached,omitempty"`
	Entries   []StatusEntry `json:"entries"`
	Truncated bool          `json:"truncated,omitempty"`
	Root      string        `json:"root,omitempty"`
}

// LogEntry 是 `git log` 的一行。
type LogEntry struct {
	Hash     string   `json:"hash"`
	HashFull string   `json:"hash_full"`
	Parents  []string `json:"parents"`
	Subject  string   `json:"subject"`
	Author   string   `json:"author"`
	Date     string   `json:"date"`
	Refs     string   `json:"refs"`
}

// CommitDetail 是一次提交的详情：元数据 + 补丁。
type CommitDetail struct {
	Hash        string   `json:"hash"`
	HashFull    string   `json:"hash_full"`
	Subject     string   `json:"subject"`
	Message     string   `json:"message"`
	Author      string   `json:"author"`
	AuthorEmail string   `json:"author_email,omitempty"`
	Date        string   `json:"date"`
	Parents     []string `json:"parents"`
	Refs        string   `json:"refs"`
	Diff        string   `json:"diff"`
}

// BranchRef 是分支查看下拉里的一项。
type BranchRef struct {
	Ref    string `json:"ref"`
	Name   string `json:"name"`
	Remote bool   `json:"remote,omitempty"`
}

// BranchList 是分支清单。Names 只放本地分支（当前分支在最前）。
type BranchList struct {
	Current string      `json:"current"`
	Names   []string    `json:"names"`
	Refs    []BranchRef `json:"refs"`
}

// LogOptions 是历史页的一次查询：翻页 + 「只看某个分支」。
type LogOptions struct {
	Count  int
	Skip   int
	Branch string
}

// LogPage 是一页历史。
type LogPage struct {
	Entries []LogEntry `json:"entries"`
	HasMore bool       `json:"has_more,omitempty"`
}

// CommandError 是一次 git 失败；Message 优先取 stderr，便于前端直接展示。
type CommandError struct {
	Args    []string
	Message string
	Code    int
}

func (e *CommandError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("git %s 退出码 %d", strings.Join(e.Args, " "), e.Code)
}

// IsNotRepo 判断错误是否只是「不在仓库里」。
func IsNotRepo(err error) bool {
	if err == nil {
		return false
	}
	var ce *CommandError
	if errors.As(err, &ce) {
		return strings.Contains(strings.ToLower(ce.Message), "not a git repository")
	}
	return false
}

// RepoIssue 是「已知种类」的 git 故障，供界面直接给人话。
type RepoIssue struct {
	Kind   string `json:"kind"`
	Path   string `json:"path,omitempty"`
	Detail string `json:"detail,omitempty"`
}

// 已知的 RepoIssue.Kind。
const (
	IssueDubiousOwnership = "dubious"
	IssueNotRepo          = "not_repo"
	IssueIndexLock        = "index_lock"
)

// ClassifyError 把一次 git 失败归到已知种类；认不出时返回 nil。
func ClassifyError(err error) *RepoIssue {
	if err == nil {
		return nil
	}
	msg := err.Error()
	low := strings.ToLower(msg)
	switch {
	case strings.Contains(low, "detected dubious ownership"):
		return &RepoIssue{Kind: IssueDubiousOwnership, Path: dubiousPath(msg), Detail: msg}
	case IsNotRepo(err):
		return &RepoIssue{Kind: IssueNotRepo, Detail: msg}
	case strings.Contains(low, "index.lock") && strings.Contains(low, "file exists"):
		return &RepoIssue{Kind: IssueIndexLock, Detail: msg}
	}
	return nil
}

func dubiousPath(msg string) string {
	const marker = "repository at '"
	idx := strings.Index(msg, marker)
	if idx < 0 {
		return ""
	}
	rest := msg[idx+len(marker):]
	end := strings.IndexByte(rest, '\'')
	if end < 0 {
		return ""
	}
	return rest[:end]
}

// ErrNotRepo 表示 cwd 不在任何 Git 仓库里（或仓库无法解析）。
var ErrNotRepo = errors.New("git: 不是 Git 仓库")

// ReadStatus 读取仓库快照；cwd 不在仓库内时返回 IsRepo=false 而不是错误。
func ReadStatus(ctx context.Context, cwd string) (Snapshot, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		if IsNotRepo(err) {
			return Snapshot{IsRepo: false, Entries: []StatusEntry{}}, nil
		}
		return Snapshot{}, err
	}
	raw, err := run(ctx, root,
		"status", "--porcelain=v2", "--branch", "--ahead-behind", "-z", "--untracked-files=all")
	if err != nil {
		return Snapshot{}, err
	}
	status := parseStatus(raw)
	status.Root = root
	if len(status.Entries) > maxEntries {
		status.Truncated = true
		status.Entries = status.Entries[:maxEntries]
	}
	if len(status.Entries) == 0 {
		return status, nil
	}
	// numstat 只是 UI 的行数徽标，失败时降级为「没有统计」。
	if staged, err := run(ctx, root, "diff", "--cached", "--numstat", "-z"); err == nil {
		applyCounts(status.Entries, parseNumstat(staged), true)
	}
	if unstaged, err := run(ctx, root, "diff", "--numstat", "-z"); err == nil {
		applyCounts(status.Entries, parseNumstat(unstaged), false)
	}
	return status, nil
}

// Diff 返回工作区（staged=false）或索引（staged=true）相对 HEAD 的补丁。
func Diff(ctx context.Context, cwd, path string, staged bool) (string, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return "", err
	}
	path, err = cleanPath(path)
	if err != nil {
		return "", err
	}
	args := []string{"--literal-pathspecs", "diff", "--no-ext-diff", "--no-color", "-U3"}
	if staged {
		args = append(args, "--cached")
	}
	if path != "" {
		args = append(args, "--", path)
	}
	return run(ctx, root, args...)
}

// CommitDetails 返回一次提交的元数据与补丁（合并提交取第一父）。
func CommitDetails(ctx context.Context, cwd, hash string) (CommitDetail, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return CommitDetail{}, err
	}
	hash, err = cleanHash(hash)
	if err != nil {
		return CommitDetail{}, err
	}
	meta, err := run(ctx, root, "show", "-s",
		"--format=%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%ai%x1f%D%x1f%P%x1f%B",
		"--end-of-options", hash)
	if err != nil {
		return CommitDetail{}, err
	}
	fields := strings.SplitN(strings.TrimSuffix(meta, "\n"), "\x1f", 9)
	if len(fields) < 9 {
		return CommitDetail{}, errors.New("git: 无法解析提交信息")
	}
	diff, err := run(ctx, root, "show", "--no-ext-diff", "--no-color", "--format=", "-m", "--first-parent", "--end-of-options", hash)
	if err != nil {
		return CommitDetail{}, err
	}
	parents := []string{}
	if strings.TrimSpace(fields[7]) != "" {
		parents = strings.Fields(fields[7])
	}
	return CommitDetail{
		Hash:        fields[1],
		HashFull:    fields[0],
		Subject:     fields[2],
		Author:      fields[3],
		AuthorEmail: fields[4],
		Date:        fields[5],
		Refs:        fields[6],
		Parents:     parents,
		Message:     strings.TrimRight(fields[8], "\n"),
		Diff:        diff,
	}, nil
}

// 历史页的取数边界。
const (
	defaultLogPage = 60
	maxLogPage     = 200
	maxLogSkip     = 10000
)

// Log 返回一页提交（默认 60 条，最多 200）。
func Log(ctx context.Context, cwd string, opts LogOptions) (LogPage, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return LogPage{}, err
	}
	count := opts.Count
	if count <= 0 {
		count = defaultLogPage
	}
	if count > maxLogPage {
		count = maxLogPage
	}
	skip := opts.Skip
	if skip < 0 {
		skip = 0
	}
	if skip > maxLogSkip {
		return LogPage{}, errors.New("git: 历史已翻到 10000 条上限")
	}
	args := []string{"log", "--topo-order",
		"-n", strconv.Itoa(count + 1), "--skip", strconv.Itoa(skip), "--decorate=short",
		"--pretty=format:%h%x1f%s%x1f%an%x1f%ai%x1f%H%x1f%D%x1f%P"}
	if opts.Branch == "" {
		args = append(args, "--all")
	} else {
		ref, err := knownBranchRef(ctx, root, opts.Branch)
		if err != nil {
			return LogPage{}, err
		}
		args = append(args, "--end-of-options", ref)
	}
	raw, err := run(ctx, root, args...)
	if err != nil {
		if IsNotRepo(err) || strings.Contains(strings.ToLower(err.Error()), "does not have any commits") {
			return LogPage{Entries: []LogEntry{}}, nil
		}
		return LogPage{}, err
	}
	entries := parseLog(raw)
	hasMore := len(entries) > count
	if hasMore {
		entries = entries[:count]
	}
	return LogPage{Entries: entries, HasMore: hasMore}, nil
}

// knownBranchRef 校验「查看某个分支」传进来的 ref，并原样返回。
func knownBranchRef(ctx context.Context, root, ref string) (string, error) {
	if !strings.HasPrefix(ref, "refs/heads/") && !strings.HasPrefix(ref, "refs/remotes/") {
		return "", errors.New("git: 未知分支")
	}
	if len(ref) > 1024 || strings.ContainsRune(ref, 0) ||
		strings.ContainsAny(ref, " \t\r\n") || strings.Contains(ref, "..") || strings.Contains(ref, "@{") {
		return "", errors.New("git: 未知分支")
	}
	raw, err := run(ctx, root, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(raw, "\n") {
		if line == ref {
			return ref, nil
		}
	}
	return "", errors.New("git: 未知分支")
}

// ListBranches 返回分支清单：Names 是本地分支（当前分支最前），Refs 含远程分支。
func ListBranches(ctx context.Context, cwd string) (BranchList, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return BranchList{}, err
	}
	current := ""
	if raw, err := run(ctx, root, "symbolic-ref", "--short", "-q", "HEAD"); err == nil {
		current = strings.TrimSpace(raw)
	}
	raw, err := run(ctx, root, "for-each-ref", "--format=%(refname)%1f%(symref)", "refs/heads", "refs/remotes")
	if err != nil {
		return BranchList{}, err
	}
	names := make([]string, 0, 8)
	refs := make([]BranchRef, 0, 8)
	seen := make(map[string]bool)
	if current != "" {
		names = append(names, current)
		seen[current] = true
	}
	for _, line := range strings.Split(raw, "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\x1f", 2)
		if len(parts) < 2 || parts[1] != "" {
			continue
		}
		ref := parts[0]
		remote := strings.HasPrefix(ref, "refs/remotes/")
		short := strings.TrimPrefix(ref, "refs/heads/")
		if remote {
			short = strings.TrimPrefix(ref, "refs/remotes/")
		}
		if ref == "" || short == "" {
			continue
		}
		refs = append(refs, BranchRef{Ref: ref, Name: short, Remote: remote})
		if remote {
			continue
		}
		if seen[short] {
			continue
		}
		names = append(names, short)
		seen[short] = true
	}
	return BranchList{Current: current, Names: names, Refs: refs}, nil
}

// Checkout 切换到已有本地分支。
//
// 分支名必须真的在 `refs/heads` 白名单里：不能把任意 rev / pathspec 交给
// `git checkout`。
func Checkout(ctx context.Context, cwd, branch string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	branch = strings.TrimSpace(branch)
	if branch == "" || len(branch) > 255 || strings.ContainsRune(branch, 0) {
		return errors.New("git: 非法的分支名")
	}
	raw, err := run(ctx, root, "for-each-ref", "--format=%(refname:short)", "refs/heads")
	if err != nil {
		return err
	}
	found := false
	for _, line := range strings.Split(raw, "\n") {
		if strings.TrimSpace(line) == branch {
			found = true
			break
		}
	}
	if !found {
		return fmt.Errorf("git: 没有名为 %q 的本地分支", branch)
	}
	_, err = run(ctx, root, "checkout", "--end-of-options", branch)
	return err
}

// Stage 暂存一个路径；path 为空表示全部。
func Stage(ctx context.Context, cwd, path string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	path, err = cleanPath(path)
	if err != nil {
		return err
	}
	args := []string{"--literal-pathspecs", "add", "-A"}
	if path != "" {
		args = append(args, "--", path)
	}
	_, err = run(ctx, root, args...)
	return err
}

// Unstage 取消暂存一个路径；path 为空表示全部。
func Unstage(ctx context.Context, cwd, path string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	path, err = cleanPath(path)
	if err != nil {
		return err
	}
	args := []string{"--literal-pathspecs", "reset", "-q"}
	if path != "" {
		args = append(args, "--", path)
	}
	_, err = run(ctx, root, args...)
	return err
}

// Discard 丢弃一个已跟踪文件的工作区改动（索引不动）。
func Discard(ctx context.Context, cwd, path string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	path, err = cleanPath(path)
	if err != nil {
		return err
	}
	if path == "" {
		return errors.New("git: 丢弃改动必须指定文件")
	}
	_, err = run(ctx, root, "--literal-pathspecs", "checkout", "--", path)
	return err
}

// Commit 用给定消息提交已暂存内容。作者身份完全沿用用户 git 配置。
func Commit(ctx context.Context, cwd, message string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	message = strings.TrimSpace(message)
	if message == "" {
		return errors.New("git: 提交信息不能为空")
	}
	if len(message) > 100<<10 {
		return errors.New("git: 提交信息过长")
	}
	_, err = run(ctx, root, "commit", "-m", message)
	return err
}

func repoRoot(ctx context.Context, cwd string) (string, error) {
	raw, err := runAt(ctx, cwd, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", err
	}
	root := strings.TrimSpace(raw)
	if root == "" {
		return "", errors.New("git: 无法确定仓库根目录")
	}
	return root, nil
}

// RepoScope 返回 git 实际会使用的工作树根、git 目录与公共 git 目录（绝对路径）。
func RepoScope(ctx context.Context, cwd string) (root, gitDir, commonDir string, err error) {
	raw, err := runAt(ctx, cwd, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir")
	if err != nil {
		var ce *CommandError
		if errors.As(err, &ce) {
			return "", "", "", fmt.Errorf("%w: %s", ErrNotRepo, ce.Message)
		}
		return "", "", "", err
	}
	lines := strings.Split(strings.TrimRight(raw, "\r\n"), "\n")
	if len(lines) < 3 {
		return "", "", "", ErrNotRepo
	}
	root = filepath.Clean(strings.TrimRight(lines[0], "\r"))
	gitDir = filepath.Clean(strings.TrimRight(lines[1], "\r"))
	commonDir = strings.TrimRight(lines[2], "\r")
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(cwd, commonDir)
	}
	commonDir = filepath.Clean(commonDir)
	if root == "" || root == "." || gitDir == "" || commonDir == "" {
		return "", "", "", ErrNotRepo
	}
	return root, gitDir, commonDir, nil
}

func run(ctx context.Context, cwd string, args ...string) (string, error) {
	return runAt(ctx, cwd, args...)
}

func runAt(ctx context.Context, cwd string, args ...string) (string, error) {
	if strings.TrimSpace(cwd) == "" {
		return "", errors.New("git: 缺少工作目录")
	}
	cctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	return runWithEnv(cctx, cwd, args...)
}

func runWithEnv(ctx context.Context, cwd string, args ...string) (string, error) {
	if strings.TrimSpace(cwd) == "" {
		return "", errors.New("git: 缺少工作目录")
	}
	base := []string{"-C", cwd, "--no-pager", "-c", "color.ui=false", "-c", "core.quotePath=false",
		"-c", "core.fsmonitor=false"}
	full := append(base, args...)
	cmd := exec.CommandContext(ctx, "git", full...)
	cmd.Env = gitEnv(cmd.Environ())
	cmd.WaitDelay = 2 * time.Second
	out, err := finishGitCmd(cmd, args)
	return out, err
}

func finishGitCmd(cmd *exec.Cmd, args []string) (string, error) {
	var stdout, stderr limitedBuffer
	stdout.max = maxOutputBytes
	stderr.max = 32 << 10
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		if stdout.truncated {
			return "", &CommandError{Args: args, Message: "git 输出超过 8MB，已中止"}
		}
		return stdout.String(), nil
	}
	var exitErr *exec.ExitError
	code := -1
	if errors.As(err, &exitErr) {
		code = exitErr.ExitCode()
	}
	msg := strings.TrimSpace(stderr.String())
	if msg == "" {
		msg = err.Error()
	}
	return "", &CommandError{Args: args, Message: msg, Code: code}
}

// proxySource 返回设置里的代理地址（空 = 直连）。
// 装配层启动时注册一次；nil 时按直连处理（单测默认）。
var proxySource func() string

// SetProxySource 注册代理来源（装配层在启动时调用一次）。
func SetProxySource(fn func() string) { proxySource = fn }

// gitEnv 把「设置 → 加速」的代理落到 git 子进程上。
//
// 继承来的代理变量先剔掉（空 = 直连），再按当前设置注入。
// 同时剔除会把 -C 重定向到别处的仓库变量（GIT_DIR 等）。
func gitEnv(inherited []string) []string {
	out := netproxy.StripEnv(inherited)
	filtered := out[:0]
	for _, kv := range out {
		skip := false
		for _, key := range []string{"GIT_DIR=", "GIT_WORK_TREE=", "GIT_INDEX_FILE=", "GIT_OBJECT_DIRECTORY=", "GIT_ALTERNATE_OBJECT_DIRECTORIES="} {
			if strings.HasPrefix(kv, key) {
				skip = true
				break
			}
		}
		if !skip {
			filtered = append(filtered, kv)
		}
	}
	out = filtered
	if proxySource != nil {
		out = append(out, netproxy.Env(proxySource())...)
	}
	out = append(out, "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1")
	return ensurePath(out)
}

// ensurePath 保证子进程环境里有非空 PATH（启动器可能没给 PATH）。
func ensurePath(env []string) []string {
	for _, kv := range env {
		if strings.HasPrefix(kv, "PATH=") && strings.TrimSpace(kv[len("PATH="):]) != "" {
			return env
		}
	}
	return append(env, "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
}

// limitedBuffer 是带上限的 stdout/stderr 收集器。
type limitedBuffer struct {
	buf       bytes.Buffer
	max       int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.max <= 0 {
		return b.buf.Write(p)
	}
	room := b.max - b.buf.Len()
	if room <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > room {
		_, _ = b.buf.Write(p[:room])
		b.truncated = true
		return len(p), nil
	}
	return b.buf.Write(p)
}

func (b *limitedBuffer) String() string { return b.buf.String() }

// --- porcelain / numstat / log 解析（纯函数，单测覆盖） ---

func parseStatus(raw string) Snapshot {
	out := Snapshot{IsRepo: true, Entries: make([]StatusEntry, 0, 16)}
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); i++ {
		field := tokens[i]
		if field == "" {
			continue
		}
		if strings.HasPrefix(field, "# ") {
			parseHeader(&out, field[2:])
			continue
		}
		switch {
		case strings.HasPrefix(field, "? "):
			out.Entries = append(out.Entries, StatusEntry{Path: field[2:], XY: "??"})
		case strings.HasPrefix(field, "1 "):
			path, ok := fieldsAfter(field, 8)
			if !ok {
				continue
			}
			out.Entries = append(out.Entries, StatusEntry{Path: path, XY: normalizeXY(field[2:4])})
		case strings.HasPrefix(field, "2 "):
			path, ok := fieldsAfter(field, 9)
			if !ok {
				continue
			}
			out.Entries = append(out.Entries, StatusEntry{Path: path, XY: normalizeXY(field[2:4])})
			if i+1 < len(tokens) {
				i++
			}
		case strings.HasPrefix(field, "u "):
			path, ok := fieldsAfter(field, 10)
			if !ok {
				continue
			}
			out.Entries = append(out.Entries, StatusEntry{Path: path, XY: normalizeXY(field[2:4])})
		}
	}
	return out
}

func parseHeader(s *Snapshot, line string) {
	switch {
	case strings.HasPrefix(line, "branch.oid "):
		oid := strings.TrimSpace(line[len("branch.oid "):])
		if oid == "(initial)" {
			s.Branch = ""
			return
		}
		s.Head = oid
	case strings.HasPrefix(line, "branch.head "):
		head := strings.TrimSpace(line[len("branch.head "):])
		if head == "(detached)" {
			s.Detached = true
			s.Branch = ""
			return
		}
		s.Branch = head
	case strings.HasPrefix(line, "branch.upstream "):
		s.Upstream = strings.TrimSpace(line[len("branch.upstream "):])
	case strings.HasPrefix(line, "branch.ab "):
		fields := strings.Fields(line[len("branch.ab "):])
		for _, f := range fields {
			if strings.HasPrefix(f, "+") {
				s.Ahead, _ = strconv.Atoi(f[1:])
			} else if strings.HasPrefix(f, "-") {
				s.Behind, _ = strconv.Atoi(f[1:])
			}
		}
	}
}

func fieldsAfter(s string, n int) (string, bool) {
	idx := 0
	for i := 0; i < n; i++ {
		j := strings.IndexByte(s[idx:], ' ')
		if j < 0 {
			return "", false
		}
		idx += j + 1
	}
	if idx >= len(s) {
		return "", false
	}
	return s[idx:], true
}

func normalizeXY(xy string) string {
	if len(xy) != 2 {
		return xy
	}
	return strings.ReplaceAll(xy, ".", " ")
}

func parseNumstat(raw string) map[string]*LineCounts {
	out := make(map[string]*LineCounts)
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); i++ {
		token := tokens[i]
		if token == "" {
			continue
		}
		parts := strings.SplitN(token, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		add, del, path := parts[0], parts[1], parts[2]
		if path == "" {
			if i+2 < len(tokens) {
				path = tokens[i+2]
				i += 2
			} else {
				continue
			}
		}
		counts := &LineCounts{}
		if add == "-" || del == "-" {
			counts.Binary = true
		} else {
			counts.Additions, _ = strconv.Atoi(add)
			counts.Deletions, _ = strconv.Atoi(del)
		}
		out[path] = counts
	}
	return out
}

func applyCounts(entries []StatusEntry, counts map[string]*LineCounts, staged bool) {
	for i := range entries {
		if c, ok := counts[entries[i].Path]; ok {
			if staged {
				entries[i].Staged = c
			} else {
				entries[i].Unstaged = c
			}
		}
	}
}

func parseLog(raw string) []LogEntry {
	lines := strings.Split(raw, "\n")
	out := make([]LogEntry, 0, len(lines))
	for _, line := range lines {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\x1f")
		if len(parts) < 7 {
			continue
		}
		parents := []string{}
		if strings.TrimSpace(parts[6]) != "" {
			parents = strings.Fields(parts[6])
		}
		out = append(out, LogEntry{
			Hash:     parts[0],
			Subject:  parts[1],
			Author:   parts[2],
			Date:     parts[3],
			HashFull: parts[4],
			Refs:     parts[5],
			Parents:  parents,
		})
	}
	return out
}

func cleanHash(hash string) (string, error) {
	hash = strings.TrimSpace(hash)
	if !validHash(hash) {
		return "", errors.New("git: 非法的提交 ID")
	}
	return hash, nil
}

func cleanPath(path string) (string, error) {
	if path == "" {
		return "", nil
	}
	if strings.ContainsRune(path, 0) {
		return "", errors.New("git: 路径包含非法字符")
	}
	path = filepath.ToSlash(path)
	if strings.HasPrefix(path, "/") || strings.HasPrefix(path, "../") || path == ".." {
		return "", errors.New("git: 路径必须在仓库内")
	}
	for _, part := range strings.Split(path, "/") {
		if part == ".." {
			return "", errors.New("git: 路径必须在仓库内")
		}
	}
	return path, nil
}

func validHash(hash string) bool {
	if len(hash) < 7 || len(hash) > 64 {
		return false
	}
	for _, r := range hash {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') && (r < 'A' || r > 'F') {
			return false
		}
	}
	return true
}

// Fetch 只更新远程追踪引用，不动工作区、不动当前分支。
func Fetch(ctx context.Context, cwd string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	_, err = runNet(ctx, root, "fetch", "--no-tags")
	return err
}

// Pull 拉取上游（仅 fast-forward）。分叉时明确失败，不在无头面板里制造 merge commit。
func Pull(ctx context.Context, cwd string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	_, err = runNet(ctx, root, "pull", "--ff-only")
	return err
}

// runNet 是带网络超时的 git 调用。
func runNet(ctx context.Context, root string, args ...string) (string, error) {
	nctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	return runAt(nctx, root, args...)
}
