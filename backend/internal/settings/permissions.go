package settings

import "strings"

// 权限预设：把 sandbox × approvalPolicy × approvalsReviewer 三维打包成 4 档。
//
// 与前端 `lib/permissionPresets.ts` 同一张表（两侧必须同步改）：设置页的默认档位与
// 会话记录里存的默认值都用这里的 key，后端在读取/落盘时按 key 展开成三维。
//
// 为什么存 key 而不是存三维：三维的组合空间是 3×3×2，但用户只能选这 4 档；
// 存 key 才能区分「用户选了工作区内修改」与「用户选了自动」（两者 sandbox 与
// approvalPolicy 相同、只差 approvalsReviewer），也能让「换默认档」在 UI 上
// 一眼读回原选择。
//
// 不含「自定义」档：那是三维对不上任何预设时的派生态（旧数据 / 手改配置），
// 不是一个可选值。

// PermissionPreset 是一档权限预设（三维的打包）。
type PermissionPreset struct {
	Key               string `json:"key"`
	Sandbox           string `json:"sandbox"`
	ApprovalPolicy    string `json:"approvalPolicy"`
	ApprovalsReviewer string `json:"approvalsReviewer"`
}

// 权限预设的 key（与前端 PermissionPresetKey 逐字相同）。
const (
	PresetReadOnly         = "read-only"
	PresetWorkspaceWrite   = "workspace-write"
	PresetAuto             = "auto"
	PresetDangerFullAccess = "danger-full-access"
)

// DefaultPermissionPreset 是新会话的默认档位（设置里没设时用它）。
const DefaultPermissionPreset = PresetWorkspaceWrite

// PermissionPresets 是 4 档预设表（顺序即 UI 菜单顺序）。
//
// 注意：完全权限档的 approvalPolicy 是 never —— codex 的 danger-full-access
// 配 on-request 会出现「无沙箱但仍弹审批」的怪组合；官方预设也是 never。
var PermissionPresets = []PermissionPreset{
	{Key: PresetReadOnly, Sandbox: "read-only", ApprovalPolicy: "on-request", ApprovalsReviewer: "user"},
	{Key: PresetWorkspaceWrite, Sandbox: "workspace-write", ApprovalPolicy: "on-request", ApprovalsReviewer: "user"},
	{Key: PresetAuto, Sandbox: "workspace-write", ApprovalPolicy: "on-request", ApprovalsReviewer: "auto_review"},
	{Key: PresetDangerFullAccess, Sandbox: "danger-full-access", ApprovalPolicy: "never", ApprovalsReviewer: "user"},
}

// LookupPermissionPreset 按 key 找预设；认不出返回 nil（调用方回落默认档）。
func LookupPermissionPreset(key string) *PermissionPreset {
	k := strings.TrimSpace(key)
	for i := range PermissionPresets {
		if PermissionPresets[i].Key == k {
			return &PermissionPresets[i]
		}
	}
	return nil
}

// PresetOfKnobs 按三维值反推预设 key；对不上任何一档返回空串（派生态「自定义」）。
//
// 空字段按默认值补齐：旧会话记录里没有 approvalsReviewer（界面曾经没暴露这一维），
// 这时按 user 算，否则「工作区内修改」永远匹配不上。
func PresetOfKnobs(sandbox, approvalPolicy, approvalsReviewer string) string {
	s := strings.TrimSpace(sandbox)
	a := strings.TrimSpace(approvalPolicy)
	r := strings.TrimSpace(approvalsReviewer)
	if r == "" {
		r = "user"
	}
	if s == "" || a == "" {
		return ""
	}
	for _, p := range PermissionPresets {
		if p.Sandbox == s && p.ApprovalPolicy == a && p.ApprovalsReviewer == r {
			return p.Key
		}
	}
	return ""
}
