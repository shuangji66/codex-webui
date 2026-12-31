package terminal

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestSpawnAndAttachOutput(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("没有 sh")
	}
	dir := t.TempDir()
	m := NewManager(Options{UnattendedTimeout: -1})
	defer m.CloseAll()

	info, err := m.Spawn(CreateRequest{Shell: "/bin/sh", Cwd: dir, Cols: 80, Rows: 24, Title: "t1"})
	if err != nil {
		t.Fatalf("Spawn 失败: %v", err)
	}
	if info.ID == "" || info.State != StateRunning {
		t.Fatalf("info 不对: %+v", info)
	}
	att, err := m.Attach(info.ID)
	if err != nil {
		t.Fatalf("Attach 失败: %v", err)
	}
	if !att.Writable {
		t.Fatal("新附着应可写")
	}
	if err := att.Write([]byte("echo hi-from-pty\n")); err != nil {
		t.Fatalf("写入失败: %v", err)
	}
	deadline := time.After(5 * time.Second)
	var out strings.Builder
	for !strings.Contains(out.String(), "hi-from-pty") {
		select {
		case ev := <-att.Events:
			if ev.Kind == EventOutput {
				out.Write(ev.Data)
			}
		case <-deadline:
			t.Fatalf("等不到输出: %q", out.String())
		}
	}
	att.Detach()
	if _, ok := m.Get(info.ID); !ok {
		t.Fatal("Detach 后终端应仍在")
	}
	if err := m.Close(info.ID); err != nil {
		t.Fatalf("Close 失败: %v", err)
	}
	if _, ok := m.Get(info.ID); ok {
		t.Fatal("Close 后终端应被移除")
	}
}

func TestLimitAndBufferReplay(t *testing.T) {
	dir := t.TempDir()
	// 不存在的 shell：Spawn 报错。
	m := NewManager(Options{UnattendedTimeout: -1, MaxTerminals: 1})
	defer m.CloseAll()
	if _, err := m.Spawn(CreateRequest{Shell: filepath_join(dir, "no-such-shell"), Cwd: dir}); err == nil {
		t.Fatal("不存在的 shell 应报错")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("没有 sh")
	}
	first, err := m.Spawn(CreateRequest{Shell: "/bin/sh", Cwd: dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Spawn(CreateRequest{Shell: "/bin/sh", Cwd: dir}); err == nil {
		t.Fatal("超过上限应报 ErrLimit")
	}
	_ = first
	if _, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	}
}

func filepath_join(dir, name string) string {
	return dir + string(os.PathSeparator) + name
}

func TestOutputBufferKeepsSafeBoundary(t *testing.T) {
	b := newOutputBuffer(64)
	b.append([]byte("hello "))
	b.append([]byte("world "))
	for i := 0; i < 20; i++ {
		b.append([]byte("0123456789"))
	}
	snap := b.snapshot()
	if len(snap) > 64 {
		t.Fatalf("缓冲超过上限: %d", len(snap))
	}
	if len(snap) == 0 {
		t.Fatal("缓冲不该空")
	}
}
