package fsapi

import (
	"archive/zip"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// 下载与打包的上限：一次点击不该把整块盘打进一个响应里。
const (
	// MaxArchiveEntries 是打包目录时最多写入的条目数。
	MaxArchiveEntries = 20000
	// MaxArchiveBytes 是打包目录时最多写入的原始字节数。
	MaxArchiveBytes = 2 << 30
)

var (
	// ErrNotDirectory 表示打包目标不是目录。
	ErrNotDirectory = errors.New("fs: 不是目录")
	// ErrArchiveTooLarge 表示目录超过打包预算。
	ErrArchiveTooLarge = errors.New("fs: 目录太大，无法打包下载")
)

// ArchiveName 给出打包 rel 时的 zip 文件名（目录名 + .zip，工作区根用目录名）。
func (r *Root) ArchiveName(relPath string) string {
	base := filepath.Base(relPath)
	if relPath == "" || base == "." || base == string(filepath.Separator) {
		base = filepath.Base(r.Dir)
	}
	if base == "" || base == "." || base == string(filepath.Separator) {
		base = "workspace"
	}
	return base + ".zip"
}

// ArchivePlan 是目录打包前扫描出的清单。
type ArchivePlan struct {
	// Name 是建议的下载文件名（目录名 + .zip）。
	Name string
	// TotalEntries 是清单里的条目数（不含最前面的根目录条目）。
	TotalEntries int
	// TotalBytes 是清单里所有普通文件的原始字节数之和。
	TotalBytes int64

	rootName string
	rootInfo fs.FileInfo
	entries  []archiveEntry
}

type archiveEntry struct {
	abs  string
	name string
	info fs.FileInfo
}

// PlanArchive 扫描 rel 目录并生成打包清单。
//
// 不跟随符号链接、跳过嵌套的 `.git`、读不了的子树跳过；条目/字节预算超限返回
// ErrArchiveTooLarge，此时一个字节都没写出去。
func (r *Root) PlanArchive(ctx context.Context, rel string, onScan func(entries int, bytes int64)) (*ArchivePlan, error) {
	_, real, relPath, err := r.Resolve(rel)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(real)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, ErrNotDirectory
	}
	name := r.ArchiveName(relPath)
	root := strings.TrimSuffix(name, ".zip")
	plan := &ArchivePlan{
		Name:     name,
		rootName: root,
		rootInfo: info,
		entries:  make([]archiveEntry, 0, 64),
	}
	var total int64
	walkErr := filepath.WalkDir(real, func(current string, entry fs.DirEntry, dirErr error) error {
		if dirErr != nil {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.Name() == ".git" && current != real {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		relInRoot, relErr := filepath.Rel(real, current)
		if relErr != nil || relInRoot == "." {
			return nil
		}
		fileInfo, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		if !fileInfo.IsDir() && !fileInfo.Mode().IsRegular() {
			return nil
		}
		if len(plan.entries)+1 > MaxArchiveEntries {
			return ErrArchiveTooLarge
		}
		if !fileInfo.IsDir() {
			total += fileInfo.Size()
			if total > MaxArchiveBytes {
				return ErrArchiveTooLarge
			}
		}
		entryName := path.Join(root, filepath.ToSlash(relInRoot))
		if fileInfo.IsDir() {
			entryName += "/"
		}
		plan.entries = append(plan.entries, archiveEntry{abs: current, name: entryName, info: fileInfo})
		if onScan != nil {
			onScan(len(plan.entries), total)
		}
		return nil
	})
	if walkErr != nil {
		return nil, walkErr
	}
	plan.TotalEntries = len(plan.entries)
	plan.TotalBytes = total
	return plan, nil
}

// WriteTo 把清单流式写成 zip。
func (p *ArchivePlan) WriteTo(ctx context.Context, w io.Writer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	zw := zip.NewWriter(w)
	if header, headerErr := zip.FileInfoHeader(p.rootInfo); headerErr == nil {
		header.Name = p.rootName + "/"
		header.Method = zip.Store
		if _, err := zw.CreateHeader(header); err != nil {
			_ = zw.Close()
			return err
		}
	}
	var written int64
	for _, item := range p.entries {
		if err := ctx.Err(); err != nil {
			_ = zw.Close()
			return err
		}
		header, headerErr := zip.FileInfoHeader(item.info)
		if headerErr != nil {
			continue
		}
		header.Name = item.name
		if item.info.IsDir() {
			header.Method = zip.Store
			if _, err := zw.CreateHeader(header); err != nil {
				_ = zw.Close()
				return err
			}
			continue
		}
		header.Method = zip.Deflate
		dst, createErr := zw.CreateHeader(header)
		if createErr != nil {
			_ = zw.Close()
			return createErr
		}
		src, openErr := os.Open(item.abs)
		if openErr != nil {
			continue
		}
		remaining := MaxArchiveBytes - written
		if remaining < 0 {
			remaining = 0
		}
		n, copyErr := io.Copy(dst, io.LimitReader(src, remaining+1))
		_ = src.Close()
		written += n
		if written > MaxArchiveBytes {
			_ = zw.Close()
			return ErrArchiveTooLarge
		}
		if copyErr != nil && !errors.Is(copyErr, io.EOF) {
			_ = zw.Close()
			return copyErr
		}
	}
	return zw.Close()
}

// Zip 把目录打包成 zip 写到 w，返回建议的下载文件名。
func (r *Root) Zip(ctx context.Context, rel string, w io.Writer) (string, error) {
	plan, err := r.PlanArchive(ctx, rel, nil)
	if err != nil {
		return "", err
	}
	if err := plan.WriteTo(ctx, w); err != nil {
		return "", err
	}
	return plan.Name, nil
}
