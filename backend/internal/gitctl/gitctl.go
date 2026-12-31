// Package gitctl 是右侧栏的 Git 封装：调系统 git CLI（不引第三方库）。
// 禁止 shell 拼接：一律用 exec.Command 的参数数组。
package gitctl

import (
	"bytes"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// gitTimeout 是单条 git 命令的超时（避免卡死的仓库阻塞 HTTP）。
const gitTimeout = 15 * time.Second

// run 执行 git -C dir <args...>，返回 stdout（stderr 合并进错误信息）。
func run(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	// 关分页器，避免 git 起 less 卡住。
	cmd.Env = append(cmd.Environ(), "GIT_PAGER=cat", "GIT_TERMINAL_PROMPT=0")
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Start(); err != nil {
		return "", err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			msg := strings.TrimSpace(errBuf.String())
			if msg == "" {
				msg = err.Error()
			}
			return out.String(), fmt.Errorf("%s", msg)
		}
		return out.String(), nil
	case <-time.After(gitTimeout):
		_ = cmd.Process.Kill()
		<-done
		return "", fmt.Errorf("git 超时（%s）", strings.Join(args, " "))
	}
}

// IsRepo 报告目录是否在 git 仓库内。
func IsRepo(dir string) bool {
	_, err := run(dir, "rev-parse", "--is-inside-work-tree")
	return err == nil
}

// Status 是仓库状态摘要。
type Status struct {
	Branch   string       `json:"branch"`
	Upstream string       `json:"upstream,omitempty"`
	Clean    bool         `json:"clean"`
	Files    []FileStatus `json:"files"`
}

// FileStatus 是一个改动文件。
type FileStatus struct {
	// Status 是 porcelain 的两字符状态（如 "M "、" M"、"??"）。
	Status string `json:"status"`
	Path   string `json:"path"`
}

// StatusOf 返回 git status --porcelain 的结果。
func StatusOf(dir string) (Status, error) {
	if !IsRepo(dir) {
		return Status{}, fmt.Errorf("不是 git 仓库: %s", dir)
	}
	branch, _ := run(dir, "rev-parse", "--abbrev-ref", "HEAD")
	out, err := run(dir, "status", "--porcelain=v1", "--untracked-files=normal")
	if err != nil {
		return Status{}, err
	}
	st := Status{Branch: strings.TrimSpace(branch), Clean: strings.TrimSpace(out) == ""}
	for _, line := range strings.Split(out, "\n") {
		if len(line) < 4 {
			continue
		}
		st.Files = append(st.Files, FileStatus{Status: line[:2], Path: line[3:]})
	}
	if st.Files == nil {
		st.Files = []FileStatus{}
	}
	return st, nil
}

// Diff 返回未暂存（或 --staged）的 diff。file 为空时返回全部。
func Diff(dir, file string, staged bool) (string, error) {
	args := []string{"diff", "--no-color"}
	if staged {
		args = append(args, "--cached")
	}
	if file != "" {
		args = append(args, "--", file)
	}
	return run(dir, args...)
}

// LogEntry 是一条提交记录。
type LogEntry struct {
	Hash    string `json:"hash"`
	Author  string `json:"author"`
	Date    string `json:"date"`
	Subject string `json:"subject"`
}

// Log 返回最近 limit 条提交。
func Log(dir string, limit int) ([]LogEntry, error) {
	if limit <= 0 {
		limit = 30
	}
	out, err := run(dir, "log", "-n", fmt.Sprint(limit), "--pretty=format:%h%x1f%an%x1f%ad%x1f%s", "--date=iso")
	if err != nil {
		return nil, err
	}
	var entries []LogEntry
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		parts := strings.Split(line, "\x1f")
		if len(parts) != 4 {
			continue
		}
		entries = append(entries, LogEntry{Hash: parts[0], Author: parts[1], Date: parts[2], Subject: parts[3]})
	}
	if entries == nil {
		entries = []LogEntry{}
	}
	return entries, nil
}
