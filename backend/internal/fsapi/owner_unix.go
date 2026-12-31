//go:build unix

package fsapi

import (
	"os"
	"syscall"
)

// preserveOwner 尽力把临时文件的属主改成原文件属主（共享目录里不换属主）。
func preserveOwner(path string, st os.FileInfo) {
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return
	}
	if int(sys.Uid) == os.Geteuid() && int(sys.Gid) == os.Getegid() {
		return
	}
	_ = os.Chown(path, int(sys.Uid), int(sys.Gid))
}
