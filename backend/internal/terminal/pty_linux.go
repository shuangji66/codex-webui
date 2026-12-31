//go:build linux

package terminal

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

// Linux ioctl 常量（asm-generic/ioctls.h）。
const (
	ioctlTIOCGPTN   = 0x80045430
	ioctlTIOCSPTLCK = 0x40045431
	ioctlTIOCSWINSZ = 0x5414
)

// openPTY 打开一对主从伪终端设备，返回 master 文件描述符与从设备路径。
func openPTY() (*os.File, string, error) {
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, "", fmt.Errorf("terminal: 打开 /dev/ptmx: %w", err)
	}
	// 解锁从设备（必须做，否则 open slave 会 EPERM）。
	unlock := 0
	if err := ioctl(master.Fd(), ioctlTIOCSPTLCK, unsafe.Pointer(&unlock)); err != nil {
		_ = master.Close()
		return nil, "", fmt.Errorf("terminal: TIOCSPTLCK: %w", err)
	}
	ptyNo := 0
	if err := ioctl(master.Fd(), ioctlTIOCGPTN, unsafe.Pointer(&ptyNo)); err != nil {
		_ = master.Close()
		return nil, "", fmt.Errorf("terminal: TIOCGPTN: %w", err)
	}
	return master, fmt.Sprintf("/dev/pts/%d", ptyNo), nil
}

// ioctl 调一次 ioctl。
func ioctl(fd uintptr, req uintptr, arg unsafe.Pointer) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, req, uintptr(arg))
	if errno != 0 {
		return errno
	}
	return nil
}

// ptySession 是一个运行中的 PTY 会话。
type ptySession struct {
	master *os.File
	cmd    *exec.Cmd
}

// startSession 启动一个 shell（默认 /bin/bash，fallback /bin/sh）在 PTY 上运行。
func startSession(cwd string, cols, rows uint16) (*ptySession, error) {
	master, slavePath, err := openPTY()
	if err != nil {
		return nil, err
	}
	slave, err := os.OpenFile(slavePath, os.O_RDWR, 0)
	if err != nil {
		_ = master.Close()
		return nil, fmt.Errorf("terminal: 打开从设备: %w", err)
	}
	defer slave.Close()

	shell := "/bin/bash"
	if _, err := os.Stat(shell); err != nil {
		shell = "/bin/sh"
	}
	cmd := exec.Command(shell)
	cmd.Dir = cwd
	cmd.Env = append(cmd.Environ(), "TERM=xterm-256color")
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	// 新会话 + 把 PTY 设为控制终端。
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}

	if err := cmd.Start(); err != nil {
		_ = master.Close()
		return nil, fmt.Errorf("terminal: 启动 shell 失败: %w", err)
	}
	s := &ptySession{master: master, cmd: cmd}
	s.Resize(cols, rows)
	return s, nil
}

// Resize 调整窗口大小。
func (s *ptySession) Resize(cols, rows uint16) error {
	if cols == 0 {
		cols = 80
	}
	if rows == 0 {
		rows = 24
	}
	var ws struct{ Row, Col, Xpixel, Ypixel uint16 }
	ws.Row, ws.Col = rows, cols
	return ioctl(s.master.Fd(), ioctlTIOCSWINSZ, unsafe.Pointer(&ws))
}

// Close 结束会话。
func (s *ptySession) Close() error {
	_ = s.master.Close()
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
		_ = s.cmd.Wait()
	}
	return nil
}

var errClosed = errors.New("terminal: 会话已关闭")
