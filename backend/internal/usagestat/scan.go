package usagestat

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// countingReader 统计底层 Reader 实际吐出的字节数（给续读 offset 记账用）。
type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// scanLines 逐行读取并回调 fn；fn 返回 false 时停止。
//
// 与 ccweb 的 usagestat.scanLines 同一套行为（单行超过 limit 只丢这一行、继续读
// 后面），**不要换成 bufio.Scanner**：rollout 里带 base64 图片的行可达数 MB，
// Scanner 会返回 ErrTooLong，整次扫描变 500。
func scanLines(r io.Reader, limit int, fn func(line []byte) bool) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var buf []byte
	dropping := false
	for {
		chunk, err := br.ReadSlice('\n')
		if len(chunk) > 0 {
			switch {
			case dropping:
			case len(buf)+len(chunk) > limit:
				buf = nil
				dropping = true
			default:
				buf = append(buf, chunk...)
			}
		}
		switch {
		case err == nil:
			line := bytes.TrimRight(buf, "\r\n")
			if !dropping && len(line) > 0 && !fn(line) {
				return nil
			}
			buf = nil
			dropping = false
		case errors.Is(err, bufio.ErrBufferFull):
		case errors.Is(err, io.EOF):
			if !dropping && len(buf) > 0 {
				_ = fn(bytes.TrimRight(buf, "\r\n"))
			}
			return nil
		default:
			return err
		}
	}
}

// tokenRecord 是扫描时关心的最小字段集（只解码需要的字段：整份 rollout 里
// 绝大多数行是 response_item / event_msg，先用子串粗筛挡掉）。
type tokenRecord struct {
	Timestamp string `json:"timestamp"`
	Type      string `json:"type"`
	Payload   struct {
		ResponseID string `json:"response_id"`
		Model      string `json:"model"`
		Usage      *struct {
			Input       int64 `json:"input_tokens"`
			CachedInput int64 `json:"cached_input_tokens"`
			CacheWrite  int64 `json:"cache_write_input_tokens"`
			Output      int64 `json:"output_tokens"`
			Reasoning   int64 `json:"reasoning_output_tokens"`
		} `json:"usage"`
	} `json:"payload"`
}

// ScanResult 是一次扫描的产出概览。
type ScanResult struct {
	// Files 本次检查过的 rollout 数（含因未变而跳过的）。
	Files int
	// Scanned 真正读过新内容的份数。
	Scanned int
	// Messages 本次新计入的请求数（去重后）。
	Messages int
	// Elapsed 耗时。
	Elapsed time.Duration
}

// Scan 扫描 rollout 目录，把新行计入账本。
//
// 目录形态（codex 0.180.0）：
//   - `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`（按日期分层）
//   - `$CODEX_HOME/archived_sessions/rollout-*.jsonl`（归档，平铺）
//
// 老对话照样计入：首次启用时全量扫一遍，之后按 offset 增量续读。只增不重算：
// 每份 rollout 按上次的 offset 续读；文件被截断或整份替换时整份重扫，但上一次
// 计入的量不撤（rollout 是 append-only 的事实来源，截断掉的请求确实发生过）。
func (s *Store) Scan(codexHome string) (ScanResult, error) {
	started := time.Now()
	var res ScanResult

	s.scanMu.Lock()
	defer s.scanMu.Unlock()

	if !s.Enabled() {
		return res, nil
	}

	files := rolloutFiles(codexHome)
	seen := make(map[string]bool, len(files))
	for _, path := range files {
		seen[path] = true
		res.Files++
		n, scanned, err := s.scanFile(path)
		if err != nil {
			// 单份读不动不影响其余：用户可能在扫的过程中删掉了一条对话。
			continue
		}
		if scanned {
			res.Scanned++
		}
		res.Messages += n
	}
	s.pruneProgress(seen)
	if err := s.Flush(true); err != nil {
		// 写账本失败只记错误，返回给调用方（定时扫描会下轮重试）。
		return res, err
	}
	res.Elapsed = time.Since(started)
	return res, nil
}

// rolloutFiles 列出某个 CODEX_HOME 下的全部 rollout 文件（sessions 分层 + archived）。
func rolloutFiles(codexHome string) []string {
	if strings.TrimSpace(codexHome) == "" {
		return nil
	}
	var out []string
	// sessions/YYYY/MM/DD/rollout-*.jsonl：三层目录。
	sessions := filepath.Join(codexHome, "sessions")
	if years, err := os.ReadDir(sessions); err == nil {
		for _, y := range years {
			if !y.IsDir() {
				continue
			}
			months, err := os.ReadDir(filepath.Join(sessions, y.Name()))
			if err != nil {
				continue
			}
			for _, m := range months {
				if !m.IsDir() {
					continue
				}
				days, err := os.ReadDir(filepath.Join(sessions, y.Name(), m.Name()))
				if err != nil {
					continue
				}
				for _, d := range days {
					if !d.IsDir() {
						continue
					}
					dir := filepath.Join(sessions, y.Name(), m.Name(), d.Name())
					entries, err := os.ReadDir(dir)
					if err != nil {
						continue
					}
					for _, e := range entries {
						if !e.IsDir() && strings.HasSuffix(e.Name(), ".jsonl") {
							out = append(out, filepath.Join(dir, e.Name()))
						}
					}
				}
			}
		}
	}
	// archived_sessions/rollout-*.jsonl（平铺）。
	if entries, err := os.ReadDir(filepath.Join(codexHome, "archived_sessions")); err == nil {
		for _, e := range entries {
			if !e.IsDir() && strings.HasSuffix(e.Name(), ".jsonl") {
				out = append(out, filepath.Join(codexHome, "archived_sessions", e.Name()))
			}
		}
	}
	return out
}

// scanFile 扫一份 rollout 的新内容，返回新计入的请求数与「这次真的读了没有」。
func (s *Store) scanFile(path string) (int, bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		return 0, false, err
	}
	inode, ctime := fileIdentity(info)

	prog, known := s.progress(path)
	// 「续读还是重扫」的判据：大小变小 = 截断；大小不变但 inode 变了 = 整文件替换。
	// 追加写入会改 ctime，**不能**拿 ctime 变了当重扫依据（那样每次追加都全量重扫）。
	offset := prog.Offset
	truncated := known && info.Size() < offset
	replaced := known && info.Size() == offset && prog.Inode != inode && prog.Inode != 0
	if !known || truncated || replaced {
		offset = 0
		prog = sessionFile{Kind: kindOf(path)}
	}
	if known && info.Size() == offset && !replaced {
		// 完全没变：不读文件、不写进度（日常路径，绝大多数文件走这里）。
		return 0, false, nil
	}

	f, err := os.Open(path)
	if err != nil {
		return 0, false, err
	}
	defer f.Close()
	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return 0, false, err
		}
	}

	lastID := prog.LastResponseID
	count := 0
	// offset 按**实际消费的字节**记账（countingReader）：超长被丢弃的行不回调、
	// CRLF 被 TrimRight 多剥一字节——任何一处偏差都会让下次续读从行中间开始。
	consumed := &countingReader{r: io.LimitReader(f, info.Size()-offset)}
	_ = scanLines(consumed, maxLineBytes, func(line []byte) bool {
		// 粗筛：绝大多数行是 response_item / event_msg，整行解码不便宜。
		if !bytes.Contains(line, []byte(`"token_usage_record"`)) {
			return true
		}
		var rec tokenRecord
		if json.Unmarshal(line, &rec) != nil || rec.Type != "token_usage_record" || rec.Payload.Usage == nil {
			return true
		}
		// 同一条请求若在 rollout 里重复出现（重试/重放），按 response_id 去重。
		// response_id 缺失时不做去重（宁可多计也不漏计，实测都有值）。
		id := rec.Payload.ResponseID
		if id != "" && id == lastID {
			return true
		}
		if id != "" {
			lastID = id
		}
		at, err := time.Parse(time.RFC3339Nano, rec.Timestamp)
		if err != nil {
			// 没有时间戳就没法按小时归属，跳过——算进「今天」是错的。
			return true
		}
		u := rec.Payload.Usage
		// 口径：input_tokens 已含 cached / cache_write（0.180.0 实测），所以
		// In 存「未命中」的那部分 = input - cached - cacheWrite，保证
		// Usage.Input()（In + CacheRead + CacheCreate）等于 codex 的 input_tokens。
		uncached := u.Input - u.CachedInput - u.CacheWrite
		if uncached < 0 {
			// 个别中转把 cached 报得比 input 大：夹到 0，不让「未命中」变负数。
			uncached = 0
		}
		v := Usage{
			In:          uncached,
			CacheRead:   u.CachedInput,
			CacheCreate: u.CacheWrite,
			Out:         u.Output,
			Think:       u.Reasoning,
		}
		if v.Empty() {
			// 全零的 usage 不是一次真实请求（压缩标记等），跳过。
			return true
		}
		v.Requests = 1
		s.addUsage(at, rec.Payload.Model, v)
		count++
		return true
	})

	prog.Offset = offset + consumed.n
	prog.Size = info.Size()
	prog.ModTime = info.ModTime().UnixNano()
	prog.Inode = inode
	prog.Ctime = ctime
	prog.LastResponseID = lastID
	if prog.Kind == "" {
		prog.Kind = kindOf(path)
	}
	s.updateProgress(path, prog)
	return count, true, nil
}

// kindOf 标记归档 rollout（只用于诊断）。
func kindOf(path string) string {
	if strings.Contains(filepath.ToSlash(path), "/archived_sessions/") {
		return "archived"
	}
	return ""
}
