package agentruntime

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"
)

func (c *acpClient) resetStdoutProtocolErrors() {
	c.mu.Lock()
	c.stdoutProtocolErrs = 0
	c.mu.Unlock()
}

func (c *acpClient) recordStdoutProtocolError(kind string, line []byte, cause error) {
	c.mu.Lock()
	c.stdoutProtocolErrs++
	count := c.stdoutProtocolErrs
	stdoutTail := strings.TrimSpace(string(c.stdoutTail))
	stderrTail := strings.TrimSpace(string(c.stderrTail))
	c.mu.Unlock()
	if c.suppressRawDiagnostics {
		if count < acpClientStdoutProtocolErrorLimit {
			slog.Warn("agent session ACP stdout ignored malformed runner protocol line",
				"event", "agent_session.acp.stdout.protocol_line_ignored",
				"kind", kind,
				"consecutive_count", count,
				"limit", acpClientStdoutProtocolErrorLimit,
			)
			return
		}
		c.finish(fmt.Errorf(
			"invalid runner acp stdout protocol after %d consecutive malformed lines: %s",
			count,
			kind,
		))
		return
	}

	message := truncateACPLogValue(string(line), 1200)
	if count < acpClientStdoutProtocolErrorLimit {
		slog.Warn("agent session ACP stdout ignored malformed protocol line",
			"event", "agent_session.acp.stdout.protocol_line_ignored",
			"kind", kind,
			"consecutive_count", count,
			"limit", acpClientStdoutProtocolErrorLimit,
			"message", message,
			"error", acpProtocolErrorMessage(cause),
		)
		return
	}

	errText := fmt.Sprintf("invalid acp stdout protocol after %d consecutive malformed lines: %s", count, kind)
	if cause != nil {
		errText += ": " + cause.Error()
	}
	errText += ": " + message
	if stdoutTail != "" {
		errText += "; stdout tail: " + truncateACPLogValue(stdoutTail, 1200)
	}
	if stderrTail != "" {
		errText += "; stderr tail: " + truncateACPLogValue(stderrTail, 1200)
	}
	c.finish(errors.New(errText))
}

func processConnectionSuppressesRawDiagnostics(conn ProcessConnection) bool {
	_, ok := conn.(runnerSafeProcessDiagnostics)
	return ok
}

func acpProtocolErrorMessage(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func benignACPStdoutLine(line []byte) bool {
	text := strings.TrimSpace(string(line))
	if text == "" {
		return true
	}
	lower := strings.ToLower(text)
	prefixes := []string{
		"warn ",
		"warn:",
		"warning ",
		"warning:",
		"[warn]",
		"[warning]",
		"npm warn",
		"info ",
		"info:",
		"[info]",
		"debug ",
		"debug:",
		"[debug]",
		"trace ",
		"trace:",
		"[trace]",
		"(node:",
		"experimentalwarning:",
		"codex ",
		"codex-",
		"claude ",
	}
	for _, prefix := range prefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return strings.Contains(lower, "deprecated")
}
