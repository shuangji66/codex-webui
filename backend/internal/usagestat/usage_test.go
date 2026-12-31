package usagestat

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 写一份 rollout：按 codex 的目录布局 `sessions/YYYY/MM/DD/rollout-*.jsonl`。
func writeRollout(t *testing.T, home, day, name, content string) string {
	t.Helper()
	dir := filepath.Join(home, "sessions", day[:4], day[4:6], day[6:8])
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// 一行 token_usage_record（0.180.0 实测形状）。
func tokenLine(ts, respID, model string, input, cached, cacheWrite, output, reasoning int) string {
	return `{"timestamp":"` + ts + `","ordinal":1,"type":"token_usage_record","payload":{` +
		`"thread_id":"t1","turn_id":"turn1","response_id":"` + respID + `","model":"` + model + `",` +
		`"usage":{"input_tokens":` + itoa(input) + `,"cached_input_tokens":` + itoa(cached) +
		`,"cache_write_input_tokens":` + itoa(cacheWrite) + `,"output_tokens":` + itoa(output) +
		`,"reasoning_output_tokens":` + itoa(reasoning) + `,"total_tokens":` + itoa(input+output) + `}}}` + "\n"
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	if neg {
		b = append([]byte{'-'}, b...)
	}
	return string(b)
}

func newEnabledStore(t *testing.T) *Store {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "usage"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	return st
}

// 口径：input_tokens 已含 cached / cacheWrite，所以 Input()（In+cr+cw）必须等于
// codex 的 input_tokens，而不是被翻倍。
func TestScanCodexUsageAccounting(t *testing.T) {
	st := newEnabledStore(t)
	home := t.TempDir()
	writeRollout(t, home, "20260101", "rollout-a.jsonl",
		tokenLine("2026-01-01T10:00:00.000Z", "r1", "m1", 1000, 800, 100, 50, 10))

	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)
	buckets := st.Query(RangeOptions{From: from, To: to})
	if len(buckets) != 1 {
		t.Fatalf("应有 1 个小时桶，got %d", len(buckets))
	}
	u := buckets[0].Usage
	if u.Input() != 1000 {
		t.Fatalf("Input() = %d, want 1000（input_tokens 已含 cached+cacheWrite）", u.Input())
	}
	if u.In != 100 || u.CacheRead != 800 || u.CacheCreate != 100 {
		t.Fatalf("明细不对: %+v", u)
	}
	if u.Out != 50 || u.Think != 10 {
		t.Fatalf("输出/思考不对: %+v", u)
	}
	if u.Requests != 1 {
		t.Fatalf("requests = %d, want 1", u.Requests)
	}
	if buckets[0].Hour != "20260101T10" || buckets[0].Model != "m1" {
		t.Fatalf("桶键不对: %+v", buckets[0])
	}
}

// 按 response_id 去重：同一条请求重复出现在 rollout 里只计一次。
func TestScanDeduplicatesByResponseID(t *testing.T) {
	st := newEnabledStore(t)
	home := t.TempDir()
	line := tokenLine("2026-01-01T10:00:00.000Z", "r1", "m1", 1000, 0, 0, 50, 0)
	writeRollout(t, home, "20260101", "rollout-a.jsonl", line+line)

	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)
	buckets := st.Query(RangeOptions{From: from, To: to})
	if len(buckets) != 1 || buckets[0].Usage.Requests != 1 {
		t.Fatalf("重复的 response_id 应只计一次: %+v", buckets)
	}
}

// 增量：追加新行后只计入新增的那条，不重复计旧行。
func TestScanIncrementalAppend(t *testing.T) {
	st := newEnabledStore(t)
	home := t.TempDir()
	line1 := tokenLine("2026-01-01T10:00:00.000Z", "r1", "m1", 1000, 0, 0, 50, 0)
	path := writeRollout(t, home, "20260101", "rollout-a.jsonl", line1)
	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(tokenLine("2026-01-01T10:05:00.000Z", "r2", "m1", 2000, 0, 0, 100, 0)); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)
	buckets := st.Query(RangeOptions{From: from, To: to})
	var total Usage
	for _, b := range buckets {
		total.Add(b.Usage)
	}
	if total.Requests != 2 || total.Input() != 3000 {
		t.Fatalf("增量后应只有 2 条请求 / 3000 输入: %+v", total)
	}
}

// 归档目录（archived_sessions）也要扫。
func TestScanIncludesArchivedSessions(t *testing.T) {
	st := newEnabledStore(t)
	home := t.TempDir()
	dir := filepath.Join(home, "archived_sessions")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "rollout-arch.jsonl"),
		[]byte(tokenLine("2026-01-01T10:00:00.000Z", "r1", "m1", 1000, 0, 0, 50, 0)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)
	if got := st.Query(RangeOptions{From: from, To: to}); len(got) != 1 {
		t.Fatalf("归档 rollout 应被扫到: %+v", got)
	}
}

// 统计没开时不扫（Enabled=false）。
func TestScanDisabledDoesNothing(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "usage"))
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	writeRollout(t, home, "20260101", "rollout-a.jsonl",
		tokenLine("2026-01-01T10:00:00.000Z", "r1", "m1", 1000, 0, 0, 50, 0))
	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)
	if got := st.Query(RangeOptions{From: from, To: to}); len(got) != 0 {
		t.Fatalf("未启用时不应计入: %+v", got)
	}
}

// Query 右端含当前小时（用 <=，不是 <）：to = 现在时当前小时的桶不能丢。
func TestQueryIncludesCurrentHour(t *testing.T) {
	st := newEnabledStore(t)
	home := t.TempDir()
	writeRollout(t, home, "20260101", "rollout-a.jsonl",
		tokenLine("2026-01-01T10:30:00.000Z", "r1", "m1", 1000, 0, 0, 50, 0))
	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 1, 10, 45, 0, 0, time.UTC)
	if got := st.Query(RangeOptions{From: from, To: to}); len(got) != 1 {
		t.Fatalf("当前小时桶不应被丢掉: %+v", got)
	}
}

// 账本落盘后重开仍能查到（重启不丢数据）。
func TestStorePersistsAcrossReopen(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "usage")
	st, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	writeRollout(t, home, "20260101", "rollout-a.jsonl",
		tokenLine("2026-01-01T10:00:00.000Z", "r1", "m1", 1000, 0, 0, 50, 0))
	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	st2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)
	if got := st2.Query(RangeOptions{From: from, To: to}); len(got) != 1 {
		t.Fatalf("重开后应能查到: %+v", got)
	}
	if st2.Enabled() {
		// enabled 是运行期开关，Open 不读盘（由装配层按 settings 设）；这里只确认账本在。
	}
}

// SumByModel / EarliestDay。
func TestSumByModelAndEarliestDay(t *testing.T) {
	st := newEnabledStore(t)
	home := t.TempDir()
	writeRollout(t, home, "20260101", "rollout-a.jsonl",
		tokenLine("2026-01-01T10:00:00.000Z", "r1", "m1", 1000, 0, 0, 50, 0)+
			tokenLine("2026-01-01T11:00:00.000Z", "r2", "m2", 500, 0, 0, 10, 0))
	if _, err := st.Scan(home); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	to := time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)
	models := st.SumByModel(RangeOptions{From: from, To: to})
	if len(models) != 2 {
		t.Fatalf("应有 2 个模型: %+v", models)
	}
	if models[0].Model != "m1" || models[0].Usage.Total() != 1050 {
		t.Fatalf("按总量降序 m1 应排第一: %+v", models)
	}
	if got := st.EarliestDay(); got != "20260101" {
		t.Fatalf("earliest = %q, want 20260101", got)
	}
}
