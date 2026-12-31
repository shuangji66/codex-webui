package settings

import (
	"os"
	"path/filepath"
	"testing"
)

// 4 档预设表：key 唯一、三维互不重复、完全权限档不弹审批。
func TestPermissionPresetsTable(t *testing.T) {
	if len(PermissionPresets) != 4 {
		t.Fatalf("应有 4 档预设，实际 %d", len(PermissionPresets))
	}
	keys := map[string]bool{}
	combos := map[string]bool{}
	for _, p := range PermissionPresets {
		if keys[p.Key] {
			t.Fatalf("key 重复: %s", p.Key)
		}
		keys[p.Key] = true
		combo := p.Sandbox + "|" + p.ApprovalPolicy + "|" + p.ApprovalsReviewer
		if combos[combo] {
			t.Fatalf("三维组合重复（反推会歧义）: %s", combo)
		}
		combos[combo] = true
	}
	for _, k := range []string{PresetReadOnly, PresetWorkspaceWrite, PresetAuto, PresetDangerFullAccess} {
		if LookupPermissionPreset(k) == nil {
			t.Fatalf("缺档位 %s", k)
		}
	}
	full := LookupPermissionPreset(PresetDangerFullAccess)
	if full.ApprovalPolicy != "never" {
		t.Fatalf("完全权限档不该弹审批: %s", full.ApprovalPolicy)
	}
	auto := LookupPermissionPreset(PresetAuto)
	if auto.ApprovalsReviewer != "auto_review" || auto.Sandbox != "workspace-write" {
		t.Fatalf("自动档应是工作区可写 + 自动审查: %+v", auto)
	}
	if LookupPermissionPreset("nope") != nil {
		t.Fatal("未知 key 应返回 nil")
	}
}

// 三维反推：缺 approvalsReviewer 按 user 算（旧会话记录没这一维）；对不上回空串。
func TestPresetOfKnobs(t *testing.T) {
	cases := []struct {
		sandbox, approval, reviewer, want string
	}{
		{"read-only", "on-request", "user", PresetReadOnly},
		{"workspace-write", "on-request", "user", PresetWorkspaceWrite},
		{"workspace-write", "on-request", "auto_review", PresetAuto},
		{"danger-full-access", "never", "user", PresetDangerFullAccess},
		// 缺 reviewer → 按 user 算
		{"workspace-write", "on-request", "", PresetWorkspaceWrite},
		// 对不上任何预设（untrusted 已退役 / 空值）
		{"workspace-write", "untrusted", "user", ""},
		{"read-only", "never", "user", ""},
		{"", "on-request", "user", ""},
	}
	for _, c := range cases {
		if got := PresetOfKnobs(c.sandbox, c.approval, c.reviewer); got != c.want {
			t.Errorf("PresetOfKnobs(%q,%q,%q) = %q, want %q", c.sandbox, c.approval, c.reviewer, got, c.want)
		}
	}
}

// 默认档位是工作区内修改，三维镜像与之一致。
func TestDefaultPermissionPresetMirrors(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	cur := st.Get()
	if cur.DefaultPermissionPreset != PresetWorkspaceWrite {
		t.Fatalf("默认档 = %q, want %q", cur.DefaultPermissionPreset, PresetWorkspaceWrite)
	}
	if cur.DefaultSandbox != "workspace-write" || cur.DefaultApprovalPolicy != "on-request" {
		t.Fatalf("三维镜像没跟上: %q / %q", cur.DefaultSandbox, cur.DefaultApprovalPolicy)
	}
}

// 旧配置（只有 defaultSandbox/defaultApprovalPolicy，没有 defaultPermissionPreset）
// 读入时按两维反推出档位；反推不出（untrusted）回落默认档。
func TestLegacyTwoDimensionMigration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(path, []byte(`{"defaultSandbox":"read-only","defaultApprovalPolicy":"on-request"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := st.Get().DefaultPermissionPreset; got != PresetReadOnly {
		t.Fatalf("旧两维应迁成 read-only 档，实际 %q", got)
	}

	// untrusted 是已退役的审批策略，反推不出任何一档 → 回落默认档。
	path2 := filepath.Join(dir, "settings2.json")
	if err := os.WriteFile(path2, []byte(`{"defaultSandbox":"workspace-write","defaultApprovalPolicy":"untrusted"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	st2, err := Open(path2)
	if err != nil {
		t.Fatal(err)
	}
	if got := st2.Get().DefaultPermissionPreset; got != DefaultPermissionPreset {
		t.Fatalf("反推不出应回落默认档，实际 %q", got)
	}
}

// Apply 收 defaultPermissionPreset（权威）并同步三维镜像；未知档位报错不落盘。
func TestApplyPermissionPreset(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	pub, err := st.Apply(Patch{DefaultPermissionPreset: strPtr(PresetAuto)})
	if err != nil {
		t.Fatal(err)
	}
	if pub.DefaultPermissionPreset != PresetAuto {
		t.Fatalf("档位没保存: %q", pub.DefaultPermissionPreset)
	}
	if pub.DefaultSandbox != "workspace-write" || pub.DefaultApprovalPolicy != "on-request" {
		t.Fatalf("三维镜像没跟上: %+v", pub)
	}
	// 未知档位：400 错误、不落盘、原值不变。
	if _, err := st.Apply(Patch{DefaultPermissionPreset: strPtr("bogus")}); err == nil {
		t.Fatal("未知档位应报错")
	}
	if got := st.Get().DefaultPermissionPreset; got != PresetAuto {
		t.Fatalf("失败后不应改动原值，实际 %q", got)
	}
}

// Apply 仍接受旧的两维字段（老前端 / 脚本）：按两维反推档位，反推不出报错。
func TestApplyLegacyKnobs(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	pub, err := st.Apply(Patch{DefaultSandbox: strPtr("read-only"), DefaultApprovalPolicy: strPtr("on-request")})
	if err != nil {
		t.Fatal(err)
	}
	if pub.DefaultPermissionPreset != PresetReadOnly {
		t.Fatalf("两维应反推成 read-only，实际 %q", pub.DefaultPermissionPreset)
	}
	if _, err := st.Apply(Patch{DefaultSandbox: strPtr("read-only"), DefaultApprovalPolicy: strPtr("never")}); err == nil {
		t.Fatal("不构成预设的两维组合应报错")
	}
}
