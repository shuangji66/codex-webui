//go:build !linux

package usagestat

import "os"

// fileIdentity 在非 Linux 平台上退化成 0（只按 mtime+size 判）。
func fileIdentity(info os.FileInfo) (inode uint64, ctime int64) {
	return 0, 0
}
