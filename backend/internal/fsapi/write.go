package fsapi

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// WriteError 是写入被拒的类别，网关据此挑状态码。
type WriteError struct {
	Kind error
	Msg  string
}

func (e *WriteError) Error() string { return e.Msg }
func (e *WriteError) Unwrap() error { return e.Kind }

var (
	// ErrConflict 表示磁盘上的文件在读完到写回之间被改过（expectedMtimeMs 对不上）。
	ErrConflict = errors.New("fs: 文件已被改动")
	// ErrTooBig 表示写入内容超过上限。
	ErrTooBig = errors.New("fs: 内容过大")
	// ErrNotText 表示目标不是文本文件，不允许经这条写回。
	ErrNotText = errors.New("fs: 只允许写回文本文件")
	// ErrMtimeRequired 表示调用方没有给出正整数毫秒 mtime。
	ErrMtimeRequired = errors.New("fs: 缺少 expected_mtime_ms")
)

// MaxWriteBytes 是一次写回的上限（与预览一致：能编辑的就只有读到的那一段）。
const MaxWriteBytes = MaxPreviewBytes

// Write 把 content 写回工作区内的一个已存在的普通文本文件。
//
// 边界：
//   - expectedMtimeMs 必须 > 0 且与磁盘现状相同（毫秒）；不同即 ErrConflict；
//   - 目标必须是已有的普通文本文件：不改后缀、不新建、不写二进制；
//   - 内容上限 MaxWriteBytes；
//   - 原子写：同目录临时文件 + Rename，权限位与属主沿用原文件；新 mtime 严格递增。
func (r *Root) Write(rel string, content []byte, expectedMtimeMs int64) (File, error) {
	if expectedMtimeMs <= 0 {
		return File{}, &WriteError{Kind: ErrMtimeRequired, Msg: "缺少有效的 expected_mtime_ms"}
	}
	if len(content) > MaxWriteBytes {
		return File{}, &WriteError{Kind: ErrTooBig, Msg: "内容超过 1 MiB，无法写回"}
	}
	_, real, relPath, err := r.Resolve(rel)
	if err != nil {
		return File{}, err
	}
	unlock := writeLock(real)
	defer unlock()

	st, err := os.Stat(real)
	if err != nil {
		return File{}, err
	}
	if !st.Mode().IsRegular() {
		return File{}, ErrNotRegular
	}
	oldMtime := st.ModTime().UnixMilli()
	if oldMtime != expectedMtimeMs {
		return File{}, &WriteError{Kind: ErrConflict, Msg: "文件已被改动，请先刷新"}
	}
	sample, err := readSample(real, MaxWriteBytes)
	if err != nil {
		return File{}, err
	}
	if looksBinary(sample) || looksBinary(content) {
		return File{}, &WriteError{Kind: ErrNotText, Msg: "只允许写回文本文件"}
	}
	dir := filepath.Dir(real)
	tmp, err := os.CreateTemp(dir, ".codexwebui-write-*")
	if err != nil {
		return File{}, err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(content); err != nil {
		cleanup()
		return File{}, err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return File{}, err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	if err := os.Chmod(tmpName, st.Mode().Perm()); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	preserveOwner(tmpName, st)
	// 保证新版本的毫秒 mtime 严格大于旧值：同一毫秒内的第二次写不能「看起来一样」。
	writeTime := time.Now()
	if writeTime.UnixMilli() <= oldMtime {
		writeTime = time.UnixMilli(oldMtime + 1)
	}
	if err := os.Chtimes(tmpName, writeTime, writeTime); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	// 落盘前再核一次：外部进程（codex 自己、另一个编辑器）可能刚改过文件。
	if cur, serr := os.Stat(real); serr != nil {
		_ = os.Remove(tmpName)
		return File{}, serr
	} else if cur.ModTime().UnixMilli() != expectedMtimeMs {
		_ = os.Remove(tmpName)
		return File{}, &WriteError{Kind: ErrConflict, Msg: "文件已被改动，请先刷新"}
	}
	if err := os.Rename(tmpName, real); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	syncDir(dir)
	after, err := os.Stat(real)
	if err != nil {
		return File{}, err
	}
	return File{Path: relPath, Size: after.Size(), MtimeMs: after.ModTime().UnixMilli()}, nil
}

// writeLocks 是按真实路径索引的写锁表。
var writeLocks sync.Map // map[string]*sync.Mutex

func writeLock(real string) func() {
	v, _ := writeLocks.LoadOrStore(real, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func readSample(real string, n int) ([]byte, error) {
	f, err := os.Open(real)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, n)
	got, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, err
	}
	return buf[:got], nil
}

// syncDir 尽力把目录项落盘（失败不影响已成功的 Rename）。
func syncDir(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	defer d.Close()
	_ = d.Sync()
}
