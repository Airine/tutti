//go:build !windows

package workspace

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

func (p *localTerminalPTY) ForegroundProcess(ctx context.Context) (TerminalPTYForeground, bool, error) {
	if err := ctx.Err(); err != nil {
		return TerminalPTYForeground{}, false, err
	}
	p.mu.Lock()
	file := p.file
	process := p.command.Process
	shell := p.shell
	p.mu.Unlock()

	if file == nil || process == nil {
		return TerminalPTYForeground{}, false, nil
	}

	for attempt := 0; attempt < 5; attempt++ {
		foregroundPgrp, err := unix.IoctlGetInt(int(file.Fd()), unix.TIOCGPGRP)
		if err != nil || foregroundPgrp <= 0 {
			return TerminalPTYForeground{}, false, nil
		}
		shellPgrp, err := unix.Getpgid(process.Pid)
		if err != nil || shellPgrp <= 0 {
			return TerminalPTYForeground{}, false, nil
		}
		if foregroundPgrp == shellPgrp {
			return TerminalPTYForeground{HasForegroundProcess: false}, true, nil
		}
		// TIOCGPGRP can briefly retain the process group of a command that just
		// exited before the interactive shell reclaims the terminal. Do not turn
		// that stale kernel value into a spurious close confirmation.
		if err := unix.Kill(-foregroundPgrp, 0); errors.Is(err, unix.ESRCH) {
			return TerminalPTYForeground{HasForegroundProcess: false}, true, nil
		}
		leader := foregroundProcessGroupLeaderCommand(ctx, foregroundPgrp, shell)
		if leader != nil || attempt == 4 {
			return TerminalPTYForeground{
				HasForegroundProcess: true,
				LeaderCommand:        leader,
			}, true, nil
		}
		select {
		case <-ctx.Done():
			return TerminalPTYForeground{}, false, ctx.Err()
		case <-time.After(5 * time.Millisecond):
		}
	}
	return TerminalPTYForeground{}, false, nil
}

func foregroundProcessGroupLeaderCommand(ctx context.Context, pgrp int, fallback string) *string {
	output, err := exec.CommandContext(ctx, "ps", "-o", "comm=", "-p", strconv.Itoa(pgrp)).Output()
	if err != nil {
		return nil
	}
	command := strings.TrimSpace(string(output))
	if command == "" || command == fallback {
		return nil
	}
	base := command
	if slash := strings.LastIndex(base, "/"); slash >= 0 {
		base = base[slash+1:]
	}
	if base == "" {
		return nil
	}
	label := fmt.Sprintf("%s (pid %d)", base, pgrp)
	return &label
}

var _ TerminalPTYForegroundInspector = (*localTerminalPTY)(nil)
