package gateway

import (
	"context"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/settings"
	"codexwebui/backend/internal/usagestat"
)

// 「用量」页的接口：只读查询 + 开关。**没有实时记账**——权威数据来自定时扫描
// codex 的 rollout（见 internal/usagestat 的文件头），所以这里没有「上报一条
// 用量」的入口。
//
// 区间一律由前端给绝对时刻（from / to，RFC3339 或 unix 秒）。后端**不做时区
// 推断**：用户要的「今日」是浏览器所在时区的自然日，只有前端知道那是哪两个时刻。

// usageScanInterval 是定时扫描的周期。
//
// 不做实时记账（对齐 ccweb）：用量是「事后统计」，15 分钟一次足够——界面上还有
// 「刷新」按钮（会先扫一轮再查），用户等不及可以自己点。
const usageScanInterval = 15 * time.Minute

// usageScanState 是扫描状态（给界面的「上次统计」一行用）。
type usageScanState struct {
	mu      sync.Mutex
	running bool
	status  usageScanStatus
}

type usageScanStatus struct {
	// At 是最近一次扫描完成的时刻（零值 = 还没扫过）。
	At time.Time `json:"at,omitzero"`
	// Files / Messages 是那次扫描的规模。
	Files    int `json:"files"`
	Messages int `json:"messages"`
	// Running 表示此刻正在扫（首次全扫要几秒）。
	Running bool `json:"running"`
	// Error 是那次扫描的失败原因（成功时为空）。
	Error string `json:"error,omitempty"`
}

// StartUsageScanLoop 起一个后台循环，定期扫描 rollout 计入账本。
//
// 启动时立刻扫一轮（首次是全扫，之后都是增量），但不等它跑完就返回：装配层接着
// 去监听端口，不能因为统计把启动卡住。
func (s *Server) StartUsageScanLoop(ctx context.Context) {
	if s.deps.Usage == nil {
		return
	}
	t := time.NewTicker(usageScanInterval)
	defer t.Stop()
	s.ScanUsageAsync()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.ScanUsageAsync()
		}
	}
}

// ScanUsageAsync 在后台扫一轮；已有一轮在跑时直接返回。
//
// 去重是必需的：定时器、页面上的「刷新」、刚打开开关这三条路径都会调用它，
// 而首次全扫要几秒——叠两遍只是把同样的文件读两遍。
func (s *Server) ScanUsageAsync() {
	if s.deps.Usage == nil {
		return
	}
	s.usage.mu.Lock()
	if s.usage.running {
		s.usage.mu.Unlock()
		return
	}
	s.usage.running = true
	s.usage.status.Running = true
	s.usage.mu.Unlock()

	go func() {
		home := s.usageCodexHome()
		res, err := s.deps.Usage.Scan(home)
		s.usage.mu.Lock()
		s.usage.running = false
		s.usage.status.Running = false
		s.usage.status.At = time.Now()
		s.usage.status.Files = res.Files
		s.usage.status.Messages = res.Messages
		s.usage.status.Error = ""
		if err != nil {
			s.usage.status.Error = err.Error()
			log.Printf("usagestat: 扫描失败: %v", err)
		}
		s.usage.mu.Unlock()
	}()
}

// ScanUsageNow 同步扫一轮（测试用：断言扫完立刻能查到）。
func (s *Server) ScanUsageNow() (usagestat.ScanResult, error) {
	if s.deps.Usage == nil {
		return usagestat.ScanResult{}, nil
	}
	res, err := s.deps.Usage.Scan(s.usageCodexHome())
	s.usage.mu.Lock()
	s.usage.status.At = time.Now()
	s.usage.status.Files = res.Files
	s.usage.status.Messages = res.Messages
	s.usage.status.Error = ""
	if err != nil {
		s.usage.status.Error = err.Error()
	}
	s.usage.mu.Unlock()
	return res, err
}

// usageCodexHome 返回当前生效的 CODEX_HOME（扫描 rollout 用）。
func (s *Server) usageCodexHome() string {
	if s.deps.CodexHome != nil {
		return s.deps.CodexHome()
	}
	return ""
}

func (s *Server) usageScannedAt() usageScanStatus {
	s.usage.mu.Lock()
	defer s.usage.mu.Unlock()
	return s.usage.status
}

// usagePayload 是 `GET /api/usage` 的响应。
type usagePayload struct {
	From    string `json:"from"`
	To      string `json:"to"`
	Enabled bool   `json:"enabled"`
	// Total 是区间合计（不分模型）。
	Total usagestat.Usage `json:"total"`
	// Models 是按模型的合计，降序。
	Models []usagestat.ModelTotals `json:"models"`
	// Hours 只在 group=hour 时给出（前端画柱状图/折线用）。
	Hours []usagestat.HourBucket `json:"hours,omitempty"`
	// Earliest 是账本里最早的一天（`20060102`），空表示还没有数据。
	Earliest string `json:"earliest,omitempty"`
	// ScannedAt 是最近一次扫描的状态。
	ScannedAt usageScanStatus `json:"scan"`
}

// handleUsage 返回区间内的用量聚合。
//
// 查询参数：
//   - from / to：RFC3339 或 unix 秒。缺省是最近 24 小时。
//   - group：hour（默认）只看总量，或 model 按模型分组。
func (s *Server) handleUsage(w http.ResponseWriter, r *http.Request) {
	store := s.deps.Usage
	if store == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "用量统计未启用"})
		return
	}
	q := r.URL.Query()
	now := time.Now()
	from, okFrom := parseUsageTime(q.Get("from"))
	to, okTo := parseUsageTime(q.Get("to"))
	if !okFrom {
		from = now.Add(-24 * time.Hour)
	}
	if !okTo {
		to = now
	}
	if !to.After(from) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "时间区间无效：to 必须晚于 from"})
		return
	}
	// 区间上限 400 天：账本按小时存，一天最多 24 桶，再长就是无意义的昂贵请求。
	if to.Sub(from) > 400*24*time.Hour {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "时间区间过长（最多 400 天）"})
		return
	}

	opts := usagestat.RangeOptions{From: from, To: to}
	models := store.SumByModel(opts)
	buckets := store.Query(opts)

	// 总量由桶直接求和（桶是事实，models 是它的一次投影）。
	var total usagestat.Usage
	for _, b := range buckets {
		total.Add(b.Usage)
	}

	payload := usagePayload{
		From:      from.UTC().Format(time.RFC3339),
		To:        to.UTC().Format(time.RFC3339),
		Enabled:   store.Enabled(),
		Total:     total,
		Models:    models,
		Earliest:  store.EarliestDay(),
		ScannedAt: s.usageScannedAt(),
	}
	if strings.TrimSpace(q.Get("group")) == "hour" {
		payload.Hours = buckets
	}
	writeJSON(w, http.StatusOK, payload)
}

type usageSettingsPayload struct {
	Enabled bool `json:"enabled"`
	// TrackingSince 是第一次启用统计的时刻（空串 = 还没启用过）。
	TrackingSince string          `json:"tracking_since,omitempty"`
	Scan          usageScanStatus `json:"scan"`
}

// handleUsageSettings 读/写「启用统计」。
//
// 独立接口（而不是塞进 /api/settings）：它是 usagestat 自己的运行期开关，
// 但**必须同时写 settings.json**——开关是服务端持久化、所有设备共享的配置，
// 只改 store 的话重启之后又变回关闭。
func (s *Server) handleUsageSettings(w http.ResponseWriter, r *http.Request) {
	store := s.deps.Usage
	if store == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "用量统计未启用"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, usageSettingsPayload{
			Enabled:       store.Enabled(),
			TrackingSince: formatOptionalTime(store.TrackingSince()),
			Scan:          s.usageScannedAt(),
		})
	case http.MethodPost:
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败: " + err.Error()})
			return
		}
		if body.Enabled == nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 enabled"})
			return
		}
		if _, err := s.deps.Settings.Apply(settings.Patch{UsageStatsEnabled: body.Enabled}); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if err := store.SetEnabled(*body.Enabled); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		// 刚打开就立刻扫一轮（后台）：否则用户要等下一个定时周期才看到数。
		if *body.Enabled {
			s.ScanUsageAsync()
		}
		writeJSON(w, http.StatusOK, usageSettingsPayload{
			Enabled:       store.Enabled(),
			TrackingSince: formatOptionalTime(store.TrackingSince()),
			Scan:          s.usageScannedAt(),
		})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "方法不允许"})
	}
}

// handleUsageRescan 立刻扫一轮（页面上的「刷新」先扫再查）。
func (s *Server) handleUsageRescan(w http.ResponseWriter, r *http.Request) {
	if s.deps.Usage == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "用量统计未启用"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	s.ScanUsageAsync()
	writeJSON(w, http.StatusOK, s.usageScannedAt())
}

func formatOptionalTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// parseUsageTime 接受 RFC3339 或 unix 秒；空串返回 (零值, false)。
func parseUsageTime(raw string) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t, true
	}
	if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
		// 13 位当毫秒（JS 的 Date.now()），10 位当秒。
		if n > 1e12 {
			return time.UnixMilli(n), true
		}
		return time.Unix(n, 0), true
	}
	return time.Time{}, false
}
