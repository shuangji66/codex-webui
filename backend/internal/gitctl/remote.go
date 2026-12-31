package gitctl

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// remoteNameValid 校验 remote 名真实存在于 `git remote` 列表。
func remoteNameValid(ctx context.Context, root, remote string) (string, error) {
	remote = strings.TrimSpace(remote)
	if remote == "" || strings.HasPrefix(remote, "-") || strings.ContainsAny(remote, " \t\r\n:/") {
		return "", errors.New("git: 非法的远程名")
	}
	raw, err := run(ctx, root, "remote")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(raw, "\n") {
		if strings.TrimSpace(line) == remote {
			return remote, nil
		}
	}
	return "", errors.New("git: 远程不存在: " + remote)
}

// UpstreamRemote 返回当前分支上游配置的 remote 名（没有上游时返回 origin 或第一个 remote）。
func UpstreamRemote(ctx context.Context, cwd string) string {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return "origin"
	}
	if out, err := run(ctx, root, "config", "--get", "branch."+currentBranchSafe(ctx, root)+".remote"); err == nil {
		if r := strings.TrimSpace(out); r != "" {
			return r
		}
	}
	if raw, err := run(ctx, root, "remote"); err == nil {
		lines := strings.Split(strings.TrimSpace(raw), "\n")
		for _, l := range lines {
			if strings.TrimSpace(l) == "origin" {
				return "origin"
			}
		}
		if len(lines) > 0 && strings.TrimSpace(lines[0]) != "" {
			return strings.TrimSpace(lines[0])
		}
	}
	return "origin"
}

func currentBranchSafe(ctx context.Context, root string) string {
	out, _ := run(ctx, root, "symbolic-ref", "--short", "-q", "HEAD")
	return strings.TrimSpace(out)
}

// PushOptions 描述一次 git push。
type PushOptions struct {
	// Remote 为空时推上游（未设上游且分支非空时默认 origin）；非空必须在 `git remote` 列表内。
	Remote string
	// Branch 为空时：有上游且无 Force 走默认 `git push`，否则推当前分支到 Remote。
	Branch string
	// SetUpstream 为真时带 `-u` 建立跟踪。
	SetUpstream bool
	// ForceWithLease 为真时带 `--force-with-lease`（绝不使用裸 `--force`）。
	ForceWithLease bool
}

// Push 执行 git push（普通非快进会被远端拒绝，由用户先 pull 或显式确认 force-with-lease）。
func Push(ctx context.Context, cwd string, opts PushOptions) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	remote := strings.TrimSpace(opts.Remote)
	if remote != "" {
		if _, err := remoteNameValid(ctx, root, remote); err != nil {
			return err
		}
	}
	branch := strings.TrimSpace(opts.Branch)
	if branch != "" {
		if err := validateBranchName(ctx, root, branch); err != nil {
			return err
		}
	}

	args := []string{"push"}
	if opts.ForceWithLease {
		args = append(args, "--force-with-lease")
	}
	curBranch := currentBranchSafe(ctx, root)
	if branch == "" {
		branch = curBranch
	}
	// 未显式指定远端与 -u 时：若当前分支有上游，解析上游配置的精确目标分支 ref
	//（branch.<name>.remote + branch.<name>.merge），既避免默认 push.default=simple 在
	// 上游分支名不同时拒绝，也不会把本地 foo 误推到 origin/main。
	if remote == "" && !opts.SetUpstream && branch != "" && branch == curBranch {
		mergeRef := mustGitConfigGet(ctx, root, "branch."+branch+".merge")
		upRemote := mustGitConfigGet(ctx, root, "branch."+branch+".remote")
		if strings.HasPrefix(mergeRef, "refs/heads/") && len(mergeRef) > len("refs/heads/") && upRemote != "" {
			if targetBranch := strings.TrimPrefix(mergeRef, "refs/heads/"); validateBranchName(ctx, root, targetBranch) == nil {
				args = append(args, "--end-of-options", upRemote, "refs/heads/"+branch+":"+mergeRef)
				_, err := runNet(ctx, root, args...)
				return err
			}
		}
	}
	if remote == "" {
		remote = UpstreamRemote(ctx, root)
	}
	if opts.SetUpstream {
		args = append(args, "-u")
	}
	args = append(args, "--end-of-options", remote, "refs/heads/"+branch+":refs/heads/"+branch)
	_, err = runNet(ctx, root, args...)
	return err
}

// Sync 参考 DSH 的同步：先 `pull --ff-only` 再 `push`，任一步失败给出明确阶段说明。
func Sync(ctx context.Context, cwd string) error {
	if err := Pull(ctx, cwd); err != nil {
		return fmt.Errorf("git 同步（拉取阶段）失败: %w", err)
	}
	if err := Push(ctx, cwd, PushOptions{}); err != nil {
		return fmt.Errorf("git 同步（推送阶段）失败: %w", err)
	}
	return nil
}

// validateBranchName 用 git 自己的规则校验分支名（`check-ref-format`）。
func validateBranchName(ctx context.Context, root, name string) error {
	name = strings.TrimSpace(name)
	if name == "" || strings.HasPrefix(name, "-") || len(name) > 255 || strings.ContainsRune(name, 0) {
		return errors.New("git: 非法的分支名")
	}
	if _, err := run(ctx, root, "check-ref-format", "--branch", name); err != nil {
		return fmt.Errorf("git: 非法的分支名 %q", name)
	}
	return nil
}

func mustGitConfigGet(ctx context.Context, root, key string) string {
	out, err := run(ctx, root, "config", "--get", "--end-of-options", key)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}
