//go:build !linux

package terminal

// Session 在非 Linux 平台上只是一个占位：所有操作都返回 ErrUnsupported。
type Session struct{}

func Start(shell, cwd string, cols, rows uint16) (*Session, error) {
	return nil, ErrUnsupported
}

func StartCommand(argv []string, env []string, cwd string, cols, rows uint16) (*Session, error) {
	return nil, ErrUnsupported
}

func (s *Session) Read(p []byte) (int, error)  { return 0, ErrUnsupported }
func (s *Session) Write(p []byte) (int, error) { return 0, ErrUnsupported }
func (s *Session) Resize(cols, rows uint16) error {
	return ErrUnsupported
}
func (s *Session) Wait() error         { return ErrUnsupported }
func (s *Session) ExitCode() int       { return -1 }
func (s *Session) Pid() int            { return -1 }
func (s *Session) Close() error        { return nil }
func sessionHasOtherProcesses(int, string, bool) (bool, error) {
	return false, ErrUnsupported
}
