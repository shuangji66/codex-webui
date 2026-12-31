package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
)

// /api/skills 给输入框「+ → 技能」菜单与技能中心提供候选列表。
//
// 走 codex 的 skills/list（不扫盘，与技能中心同一口径）：传 cwds 时只返回该目录可见的技能
// （含 .system 内置与 $CODEX_HOME/skills 用户技能、仓库里的 repo 技能）。返回扁平化的
// 技能数组（name / description / path / scope / enabled），前端按 enabled 过滤。
//
// 为什么单独开接口而不是让前端走 /api/rpc：rpc 是「方法名 + 参数」的通用白名单转发，
// 前端要自己拼 cwds；输入框只关心「当前工作区下能用的技能」，把这层收敛在后端一处。

type skillView struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Path        string `json:"path"`
	Scope       string `json:"scope,omitempty"`
	Enabled     bool   `json:"enabled"`
}

func (s *Server) handleSkills(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	cwd := strings.TrimSpace(r.URL.Query().Get("cwd"))
	if cwd == "" && s.deps.Workspaces != nil {
		cwd = s.deps.Workspaces.Current()
	}
	params := map[string]any{}
	if cwd != "" {
		params["cwds"] = []string{cwd}
	}
	res, err := s.callClient("skills/list", params)
	if err != nil {
		writeClientErr(w, err)
		return
	}
	var out struct {
		Data []struct {
			Skills []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
				Path        string `json:"path"`
				Scope       string `json:"scope"`
				Enabled     *bool  `json:"enabled"`
			} `json:"skills"`
		} `json:"data"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "解析 skills/list 响应失败: " + err.Error()})
		return
	}
	skills := make([]skillView, 0, 16)
	for _, group := range out.Data {
		for _, sk := range group.Skills {
			if sk.Name == "" {
				continue
			}
			enabled := true
			if sk.Enabled != nil {
				enabled = *sk.Enabled
			}
			skills = append(skills, skillView{
				Name:        sk.Name,
				Description: sk.Description,
				Path:        sk.Path,
				Scope:       sk.Scope,
				Enabled:     enabled,
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": skills})
}
