package manager

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// writeFakeCodex 写一个最小的 codex app-server 替身脚本（支持 initialize / initialized / exit）。
func writeFakeCodex(t *testing.T, scriptBody string) string {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "codex")
	if err := os.WriteFile(p, []byte(scriptBody), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

const fakeCodexOK = `#!/usr/bin/env python3
import sys, json
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        m = json.loads(line)
    except Exception:
        continue
    if m.get("method") == "initialize":
        sys.stdout.write(json.dumps({"id": m["id"], "result": {"userAgent": "fake/1.0"}}) + "\n")
        sys.stdout.flush()
`

func TestRestartSwapsToNewBinaryWhenHealthy(t *testing.T) {
	oldBin := writeFakeCodex(t, fakeCodexOK)
	m := New(Options{
		Binary:          oldBin,
		Env:             os.Environ(),
		ExperimentalApi: true,
	})
	if err := m.Start(); err != nil {
		t.Fatalf("旧实例启动失败: %v", err)
	}
	defer m.Close()
	if m.BinaryInUse() != oldBin {
		t.Fatalf("当前二进制应为 oldBin，实际 %s", m.BinaryInUse())
	}

	newBin := writeFakeCodex(t, fakeCodexOK)
	m.opts.BinaryProvider = func() string { return newBin }
	if err := m.Restart(); err != nil {
		t.Fatalf("Restart 应成功: %v", err)
	}
	if m.BinaryInUse() != newBin {
		t.Fatalf("Restart 后 BinaryInUse 应变成 newBin，实际 %s", m.BinaryInUse())
	}
}

func TestRestartKeepsOldProcessWhenNewBinaryFails(t *testing.T) {
	oldBin := writeFakeCodex(t, fakeCodexOK)
	m := New(Options{
		Binary:          oldBin,
		Env:             os.Environ(),
		ExperimentalApi: true,
	})
	if err := m.Start(); err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	// 新二进制启动后立即退出（模拟 CODEX_HOME 权限不足导致崩溃）。
	badBin := writeFakeCodex(t, "#!/bin/sh\necho 'Error: failed to initialize sqlite' >&2\nexit 1\n")
	m.opts.BinaryProvider = func() string { return badBin }

	err := m.Restart()
	if err == nil {
		t.Fatal("新二进制起不来时 Restart 应报错")
	}
	// 关键：旧实例仍然活着、可用，不能把用户晾在离线状态！
	if !m.Alive() {
		t.Fatal("Restart 失败后旧实例必须仍然存活（Alive() 应为 true）")
	}
	if m.BinaryInUse() != oldBin {
		t.Fatalf("失败回退后 BinaryInUse 应仍是 oldBin，实际 %s", m.BinaryInUse())
	}
	// 旧实例还能正常响应 RPC。
	res, callErr := m.Client().Call("initialize", map[string]any{"clientInfo": map[string]any{"name": "t", "version": "1"}}, 3*time.Second)
	_ = res
	_ = callErr // fake server 会正常回包
	if callErr != nil {
		t.Fatalf("旧实例在失败重启后应仍能响应 RPC: %v", callErr)
	}
	_ = json.RawMessage{}
}
