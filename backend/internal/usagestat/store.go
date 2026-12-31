// Package usagestat 统计 codex 的 token 用量：把 rollout 里的 `token_usage_record`
// 折成「按 UTC 小时 × 模型」的桶，供「用量」页按区间求和（口径与界面口径对齐 ccweb）。
//
// # 为什么是「扫 rollout」而不是「记实时事件」
//
// 权威数据只有一份：codex 自己 append-only 落盘的 rollout JSONL
// （`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`，归档的另在 `archived_sessions/`）。
// 实时通知 `thread/tokenUsage/updated` 只有「当前会话累计」，换设备 / 重启 / 跨会话
// 汇总都拿不到；且它只有一份 `total`（线程累计），没有按时间归属的原始请求记录。
// rollout 里每行 `token_usage_record` 正好带齐：`usage`（本次请求）、`turn_id`、
// `model`、以及文件自带的 `timestamp`——这就是按小时归桶需要的全部。
//
// 0.180.0 实测的 rollout 行（一行一次模型请求）：
//
//	{"timestamp":"2026-12-31T18:12:55.165Z","ordinal":11,"type":"token_usage_record",
//	 "payload":{"thread_id":"...","turn_id":"...","response_id":"r1","model":"my-model",
//	   "usage":{"input_tokens":1000,"cached_input_tokens":800,"cache_write_input_tokens":0,
//	            "output_tokens":50,"reasoning_output_tokens":10,"total_tokens":1050},
//	   "turn_token_usage":{...},"thread_token_usage":{...}}}
//
// # 口径
//
//   - 只数 `token_usage_record` 行（不是 `event_msg.token_count`：那是同一个数的第二次
//     记录，两条都算会翻倍）；
//   - 按 `response_id` 去重（同一份 rollout 里若因重试/重放出现同一条，只计一次）；
//   - 输入侧 = `input_tokens`（它**已含** `cached_input_tokens` 与
//     `cache_write_input_tokens`，0.180.0 实测）——不要把它们再相加，否则翻倍；
//   - 输出侧 = `output_tokens`（含 `reasoning_output_tokens`，后者只作「思考占输出
//     多少」的附注，不加进总量）；
//   - 模型取 payload 的 `model`（缺失归 `unknown`）。
//
// # 增量扫描
//
// 每份 rollout 记字节 offset（`meta.json`），只续读追加的新行；文件被截断或整文件
// 替换（size 变小 / 同大小换 inode）时整份重扫（与 ccweb 的 usagestat 同一套判据）。
package usagestat

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/atomicfile"
)

// schemaVersion 是账本格式与统计口径的版本。口径变了就 +1，旧账本直接丢弃重建。
const schemaVersion = 1

// maxLineBytes 是单行上限。rollout 里有带 base64 图片的 response_item，单行可达
// 数 MB（实测 3.8MB），所以给到 8MB：超过的行整条丢弃但不中断扫描。
const maxLineBytes = 8 << 20

// TimeBucket 是账本的时间粒度：UTC 整点。
//
// 存小时而不是存天：日界要按看的人所在时区算，而后端不知道浏览器在哪个时区。
// 存 UTC 小时后，任意时区的日/周/月区间都只是「取一段小时桶求和」。
const TimeBucket = time.Hour

// bucketLayout 是账本里的 UTC 小时键：`20060102T15`（紧凑、可字典序排序）。
const bucketLayout = "20060102T15"

// BucketKey 把时刻折成 UTC 小时键。空串表示无效时刻（调用方跳过）。
func BucketKey(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(bucketLayout)
}

// ParseBucket 把小时键解析回时刻（UTC）。
func ParseBucket(key string) (time.Time, error) {
	return time.ParseInLocation(bucketLayout, key, time.UTC)
}

// Usage 是一组请求的 token 合计。
//
// 三个输入侧分开存：命中率（cached / 输入侧）是界面上要看的一个数，缓存写入也
// 不能合并掉。注意 codex 的 `input_tokens` 已含后两项，所以这里的 `In` 存的是
// 「未命中缓存的那部分」= input_tokens - cached - cacheWrite，保证 Input() 与
// codex 的 input_tokens 相等（不要拿 codex 的 input_tokens 直接填进 In）。
type Usage struct {
	In          int64 `json:"in"`
	CacheRead   int64 `json:"cr"`
	CacheCreate int64 `json:"cw"`
	Out         int64 `json:"out"`
	// Think 是输出里用于思考的部分（`reasoning_output_tokens`）。它是 Out 的子集，
	// 不是额外消耗——只用来回答「思考占输出多少」。
	Think int64 `json:"think,omitempty"`
	// Requests 是计入的请求条数（按 response_id 去重之后）。
	Requests int64 `json:"req"`
}

// Add 累加另一份。
func (u *Usage) Add(v Usage) {
	u.In += v.In
	u.CacheRead += v.CacheRead
	u.CacheCreate += v.CacheCreate
	u.Out += v.Out
	u.Think += v.Think
	u.Requests += v.Requests
}

// Input 是输入侧合计（含缓存读写）——「消耗了多少」的口径。
func (u Usage) Input() int64 { return u.In + u.CacheRead + u.CacheCreate }

// Total 是输入侧 + 输出。
func (u Usage) Total() int64 { return u.Input() + u.Out }

// Empty 表示这条桶没有任何计数。
func (u Usage) Empty() bool {
	return u.In == 0 && u.CacheRead == 0 && u.CacheCreate == 0 && u.Out == 0 && u.Requests == 0
}

// sessionFile 是一份 rollout 的扫描进度。
type sessionFile struct {
	// Offset 是已经消费到的字节偏移（一定是行边界）。
	Offset int64 `json:"offset"`
	// Size / ModTime / Inode / Ctime 是读取时的文件身份，用于判断是否需要重扫。
	Size    int64  `json:"size"`
	ModTime int64  `json:"mtime"`
	Inode   uint64 `json:"inode"`
	Ctime   int64  `json:"ctime"`
	// LastResponseID 是偏移处最后一条 token_usage_record 的 response_id（跨批去重）。
	LastResponseID string `json:"last_response_id,omitempty"`
	// Kind 区分主 rollout（`""`）与归档（`"archived"`），只用于诊断。
	Kind string `json:"kind,omitempty"`
}

// DayFile 是一份落盘的日账本：`usage/day-YYYYMMDD.json`。
//
// 按天分文件（而不是一份大 JSON）：一次 flush 只碰当天那一两份，历史文件写完
// 就不再读。单份超过 dayFileMaxBytes 时另起 `-pN` 分片。
type DayFile struct {
	Schema int `json:"schema"`
	// Day 是 UTC 日期（`20060102`），也是文件名的来源。
	Day string `json:"day"`
	// Buckets 是「UTC 小时键 → 模型 → 用量」。
	Buckets map[string]map[string]Usage `json:"buckets"`
	// Seq 是这份日账本的序号（part 文件用；主文件为 0）。
	Seq int `json:"seq,omitempty"`
}

// DayKey 返回时刻对应的 UTC 日期键（`20060102`）。
func DayKey(t time.Time) string { return t.UTC().Format("20060102") }

// dayFileMaxBytes 是单份日账本的上限估计：超过就另起一份 `-pN` 分片。
const dayFileMaxBytes = 256 << 10

// bucketEntrySize 是单个「小时 × 模型」条目在 JSON 里的保守字节数。
const bucketEntrySize = 160

// maxParts 是单日分片数上限。
const maxParts = 64

// flushMinInterval 是两次写盘之间的最小间隔。
const flushMinInterval = 5 * time.Second

type metaState struct {
	Schema int `json:"schema"`
	// TrackingSince 是最早一次启用的时刻（UTC），只用于展示「从什么时候开始统计」。
	TrackingSince time.Time `json:"tracking_since"`
	// Sessions 是每份 rollout 的进度，键是绝对路径。
	Sessions map[string]sessionFile `json:"sessions"`
}

// Store 是账本：扫描进度（meta.json）+ 按 UTC 天分片的用量（day-*.json）。
type Store struct {
	dir string

	mu sync.RWMutex
	// meta 是扫描进度与开关。
	meta metaState
	// enabled 是否统计。关掉时不扫描、也不清已有账本。
	enabled bool
	// dirty 是还没落盘的桶：`day -> hour -> model -> Usage`。
	dirty map[string]map[string]map[string]Usage

	// writeMu 串行化 flush（合并 → 写盘 → 清 dirty）。
	writeMu   sync.Mutex
	lastFlush time.Time
	// dayFileMax 是单份日账本的分片阈值（字节）；测试会把它调小验证分片。
	dayFileMax int

	// scanMu 保证同一时刻只有一次扫描在跑。
	scanMu sync.Mutex
}

// Open 打开账本目录并读入 meta。目录不存在时创建。
func Open(dir string) (*Store, error) {
	if dir == "" {
		return nil, errors.New("usagestat: 目录为空")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("usagestat: 建目录 %s: %w", dir, err)
	}
	s := &Store{
		dir:        dir,
		dirty:      map[string]map[string]map[string]Usage{},
		meta:       metaState{Sessions: map[string]sessionFile{}},
		dayFileMax: dayFileMaxBytes,
	}
	if err := s.loadMeta(); err != nil {
		return nil, err
	}
	return s, nil
}

// Dir 返回账本目录（测试与诊断用）。
func (s *Store) Dir() string { return s.dir }

func (s *Store) metaPath() string { return filepath.Join(s.dir, "meta.json") }

// dayPath 返回某天账本的文件名；seq>0 时是分片。
func (s *Store) dayPath(day string, seq int) string {
	if seq == 0 {
		return filepath.Join(s.dir, "day-"+day+".json")
	}
	return filepath.Join(s.dir, "day-"+day+"-p"+strconv.Itoa(seq)+".json")
}

// loadMeta 读 meta.json。不存在 = 全新账本。
func (s *Store) loadMeta() error {
	data, err := os.ReadFile(s.metaPath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("usagestat: 读 %s: %w", s.metaPath(), err)
	}
	var m metaState
	if err := json.Unmarshal(data, &m); err != nil || m.Schema != schemaVersion {
		return nil
	}
	if m.Sessions == nil {
		m.Sessions = map[string]sessionFile{}
	}
	s.mu.Lock()
	s.meta = m
	s.mu.Unlock()
	return nil
}

// Enabled 报告统计是否开启。
func (s *Store) Enabled() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.enabled
}

// SetEnabled 开关统计（关掉不清账本）。
func (s *Store) SetEnabled(on bool) error {
	s.mu.Lock()
	s.enabled = on
	if on && s.meta.TrackingSince.IsZero() {
		s.meta.TrackingSince = time.Now().UTC()
	}
	s.mu.Unlock()
	return s.saveMeta()
}

// TrackingSince 返回统计起点（零值表示还没启用过）。
func (s *Store) TrackingSince() time.Time {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.meta.TrackingSince
}

// saveMeta 原子写 meta.json（加速缓存，BestEffort 跳过 fsync）。
func (s *Store) saveMeta() error {
	s.mu.RLock()
	data, err := json.Marshal(metaState{
		Schema:        schemaVersion,
		TrackingSince: s.meta.TrackingSince,
		Sessions:      s.meta.Sessions,
	})
	s.mu.RUnlock()
	if err != nil {
		return fmt.Errorf("usagestat: 序列化 meta: %w", err)
	}
	if err := atomicfile.Write(s.metaPath(), data, atomicfile.Options{BestEffort: true, Prefix: ".usage-meta-"}); err != nil {
		return fmt.Errorf("usagestat: 写 meta: %w", err)
	}
	return nil
}

// addUsage 把一条请求计进「小时 × 模型」桶。
func (s *Store) addUsage(at time.Time, model string, v Usage) {
	day := DayKey(at)
	hour := BucketKey(at)
	if hour == "" {
		return
	}
	if model == "" {
		model = "unknown"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	byHour := s.dirty[day]
	if byHour == nil {
		byHour = map[string]map[string]Usage{}
		s.dirty[day] = byHour
	}
	byModel := byHour[hour]
	if byModel == nil {
		byModel = map[string]Usage{}
		byHour[hour] = byModel
	}
	cur := byModel[model]
	cur.Add(v)
	byModel[model] = cur
}

// updateProgress 记录一份 rollout 的扫描进度。
func (s *Store) updateProgress(path string, st sessionFile) {
	s.mu.Lock()
	s.meta.Sessions[path] = st
	s.mu.Unlock()
}

// progress 读一份 rollout 的进度。
func (s *Store) progress(path string) (sessionFile, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st, ok := s.meta.Sessions[path]
	return st, ok
}

// pruneProgress 清掉磁盘上已经不存在的 rollout 的进度条目。
func (s *Store) pruneProgress(seen map[string]bool) {
	s.mu.Lock()
	removed := false
	for p := range s.meta.Sessions {
		if !seen[p] {
			delete(s.meta.Sessions, p)
			removed = true
		}
	}
	s.mu.Unlock()
	if removed {
		_ = s.saveMeta()
	}
}

// Flush 把内存里的桶落盘（force=false 时按 flushMinInterval 合并写）。
func (s *Store) Flush(force bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	s.mu.RLock()
	if len(s.dirty) == 0 {
		s.mu.RUnlock()
		return nil
	}
	if !force && !s.lastFlush.IsZero() && time.Since(s.lastFlush) < flushMinInterval {
		s.mu.RUnlock()
		return nil
	}
	snapshot := s.dirty
	s.dirty = map[string]map[string]map[string]Usage{}
	s.mu.RUnlock()

	var firstErr error
	for day, byHour := range snapshot {
		if err := s.writeDay(day, byHour); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			// 写失败的桶放回去：下次 flush 再试，别静默丢账。
			s.mu.Lock()
			back, ok := s.dirty[day]
			if !ok {
				back = map[string]map[string]Usage{}
				s.dirty[day] = back
			}
			for hour, byModel := range byHour {
				dst := back[hour]
				if dst == nil {
					dst = map[string]Usage{}
					back[hour] = dst
				}
				for model, v := range byModel {
					cur := dst[model]
					cur.Add(v)
					dst[model] = cur
				}
			}
			s.mu.Unlock()
		}
	}
	if firstErr == nil {
		s.mu.Lock()
		s.lastFlush = time.Now()
		s.mu.Unlock()
	}
	_ = s.saveMeta()
	return firstErr
}

// writeDay 把一天的桶合并进那一天的账本文件（必要时另起分片）。
func (s *Store) writeDay(day string, byHour map[string]map[string]Usage) error {
	seq, cur, err := s.loadLastPart(day)
	if err != nil {
		return err
	}
	if cur.Buckets == nil {
		cur.Buckets = map[string]map[string]Usage{}
	}
	if estimateWith(cur.Buckets, byHour) > s.dayFileMax {
		if seq < maxParts {
			next := DayFile{Schema: schemaVersion, Day: day, Seq: seq + 1, Buckets: copyBuckets(byHour)}
			return s.writeDayFile(next)
		}
		log.Printf("usagestat: %s 的分片数已达上限 %d，继续并入最后一片", day, maxParts)
	}
	for hour, byModel := range byHour {
		dst := cur.Buckets[hour]
		if dst == nil {
			dst = map[string]Usage{}
			cur.Buckets[hour] = dst
		}
		for model, v := range byModel {
			u := dst[model]
			u.Add(v)
			dst[model] = u
		}
	}
	return s.writeDayFile(cur)
}

// loadLastPart 找某天最后一个分片并读出来（不存在则返回空账本，seq=0）。
func (s *Store) loadLastPart(day string) (int, DayFile, error) {
	seq := 0
	for {
		if _, err := os.Stat(s.dayPath(day, seq+1)); err != nil {
			break
		}
		seq++
	}
	path := s.dayPath(day, seq)
	cur := DayFile{Schema: schemaVersion, Day: day, Seq: seq, Buckets: map[string]map[string]Usage{}}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return seq, cur, nil
		}
		return seq, cur, fmt.Errorf("usagestat: 读 %s: %w", path, err)
	}
	var f DayFile
	if err := json.Unmarshal(data, &f); err != nil || f.Schema != schemaVersion {
		log.Printf("usagestat: %s 无法解析，按空账本重建这一片: %v", path, err)
		return seq, cur, nil
	}
	if f.Buckets != nil {
		cur.Buckets = f.Buckets
	}
	return seq, cur, nil
}

func (s *Store) writeDayFile(f DayFile) error {
	data, err := json.Marshal(f)
	if err != nil {
		return fmt.Errorf("usagestat: 序列化 %s: %w", f.Day, err)
	}
	if err := atomicfile.Write(s.dayPath(f.Day, f.Seq), data, atomicfile.Options{BestEffort: true, Prefix: ".usage-day-"}); err != nil {
		return fmt.Errorf("usagestat: 写 %s 第 %d 片: %w", f.Day, f.Seq, err)
	}
	return nil
}

// estimateWith 估算「把 add 并进 base 之后」的条目数。
func estimateWith(base, add map[string]map[string]Usage) int {
	models := map[string]struct{}{}
	for hour, byModel := range base {
		for model := range byModel {
			models[hour+"\x00"+model] = struct{}{}
		}
	}
	for hour, byModel := range add {
		for model := range byModel {
			models[hour+"\x00"+model] = struct{}{}
		}
	}
	return len(models) * bucketEntrySize
}

func copyBuckets(src map[string]map[string]Usage) map[string]map[string]Usage {
	out := make(map[string]map[string]Usage, len(src))
	for hour, byModel := range src {
		dst := make(map[string]Usage, len(byModel))
		for model, v := range byModel {
			dst[model] = v
		}
		out[hour] = dst
	}
	return out
}

// dayFiles 列出某天要读的全部文件（主片 + 分片），按 seq 升序。
func (s *Store) dayFiles(day string) []string {
	var out []string
	for seq := 0; seq <= maxParts; seq++ {
		p := s.dayPath(day, seq)
		if _, err := os.Stat(p); err != nil {
			if seq == 0 {
				continue
			}
			break
		}
		out = append(out, p)
	}
	return out
}

// readDay 汇总某天的全部桶（跨分片合并）。
func (s *Store) readDay(day string) map[string]map[string]Usage {
	out := map[string]map[string]Usage{}
	for _, p := range s.dayFiles(day) {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var f DayFile
		if json.Unmarshal(data, &f) != nil || f.Schema != schemaVersion {
			continue
		}
		for hour, byModel := range f.Buckets {
			dst := out[hour]
			if dst == nil {
				dst = map[string]Usage{}
				out[hour] = dst
			}
			for model, v := range byModel {
				u := dst[model]
				u.Add(v)
				dst[model] = u
			}
		}
	}
	return out
}

// dayRange 返回 from..to 覆盖到的 UTC 日期列表（含两端）。
func dayRange(from, to time.Time) []string {
	start := from.UTC().Truncate(24 * time.Hour)
	end := to.UTC().Truncate(24 * time.Hour)
	var out []string
	for d := start; !d.After(end); d = d.AddDate(0, 0, 1) {
		out = append(out, DayKey(d))
	}
	return out
}

// HourBucket 是查询结果里的一个小时桶。
type HourBucket struct {
	Hour  string `json:"hour"`
	Model string `json:"model,omitempty"`
	Usage Usage  `json:"usage"`
}

// RangeOptions 是一次查询的区间（from/to 是绝对时刻）。
type RangeOptions struct {
	From time.Time
	To   time.Time
}

// Query 汇总区间内的桶（按小时升序；model 维度已展开）。
//
// 区间裁剪是小时粒度的、且两端都含（右端用 `<=`：写成 `<` 会把「当前这个小时」
// 整桶丢掉，用户看「今日」时最近一小时永远不出现）。
func (s *Store) Query(opts RangeOptions) []HourBucket {
	if !opts.To.After(opts.From) {
		return nil
	}
	fromKey := BucketKey(opts.From)
	toKey := BucketKey(opts.To)
	var out []HourBucket
	for _, day := range dayRange(opts.From, opts.To) {
		s.mu.RLock()
		pending := copyBuckets(s.dirty[day])
		s.mu.RUnlock()
		merged := s.readDay(day)
		for hour, byModel := range pending {
			dst := merged[hour]
			if dst == nil {
				dst = map[string]Usage{}
				merged[hour] = dst
			}
			for model, v := range byModel {
				u := dst[model]
				u.Add(v)
				dst[model] = u
			}
		}
		for hour, byModel := range merged {
			if hour < fromKey || hour > toKey {
				continue
			}
			for model, v := range byModel {
				if v.Empty() {
					continue
				}
				out = append(out, HourBucket{Hour: hour, Model: model, Usage: v})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Hour != out[j].Hour {
			return out[i].Hour < out[j].Hour
		}
		return out[i].Model < out[j].Model
	})
	return out
}

// ModelTotals 返回区间内按模型的合计（降序）。
type ModelTotals struct {
	Model string `json:"model"`
	Usage Usage  `json:"usage"`
}

// SumByModel 把区间内的桶按模型合并，按总消耗降序。
func (s *Store) SumByModel(opts RangeOptions) []ModelTotals {
	agg := map[string]Usage{}
	for _, b := range s.Query(opts) {
		u := agg[b.Model]
		u.Add(b.Usage)
		agg[b.Model] = u
	}
	if len(agg) == 0 {
		return nil
	}
	out := make([]ModelTotals, 0, len(agg))
	for model, u := range agg {
		out = append(out, ModelTotals{Model: model, Usage: u})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Usage.Total() != out[j].Usage.Total() {
			return out[i].Usage.Total() > out[j].Usage.Total()
		}
		return out[i].Model < out[j].Model
	})
	return out
}

// EarliestDay 返回账本里最早的一天（没有数据时返回空串）。
func (s *Store) EarliestDay() string {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return ""
	}
	best := ""
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, "day-") || !strings.HasSuffix(name, ".json") {
			continue
		}
		day := strings.TrimSuffix(strings.TrimPrefix(name, "day-"), ".json")
		if i := strings.IndexByte(day, '-'); i > 0 {
			day = day[:i]
		}
		if len(day) != 8 {
			continue
		}
		if best == "" || day < best {
			best = day
		}
	}
	return best
}
