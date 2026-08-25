//go:build windows

package workspace

import "context"

func (*localTerminalPTY) ForegroundProcess(context.Context) (TerminalPTYForeground, bool, error) {
	return TerminalPTYForeground{}, false, nil
}

var _ TerminalPTYForegroundInspector = (*localTerminalPTY)(nil)
