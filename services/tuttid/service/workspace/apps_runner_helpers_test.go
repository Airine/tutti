package workspace

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestReserveLoopbackPortHoldsPortUntilRelease(t *testing.T) {
	reservation, port, err := reserveLoopbackPort()
	if err != nil {
		t.Fatalf("reserveLoopbackPort() error = %v", err)
	}
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))

	if competing, listenErr := net.Listen("tcp", address); listenErr == nil {
		_ = competing.Close()
		_ = reservation.Close()
		t.Fatalf("net.Listen(%q) succeeded while port reservation was active", address)
	}
	if err := reservation.Close(); err != nil {
		t.Fatalf("reservation.Close() error = %v", err)
	}

	reused, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatalf("net.Listen(%q) after release error = %v", address, err)
	}
	_ = reused.Close()
}

func resolvePythonTestExecutable(t *testing.T) string {
	t.Helper()

	command := exec.Command("python3", "-c", "import os, sys; print(os.path.realpath(sys.executable))")
	output, err := command.Output()
	if err != nil {
		t.Skipf("python3 is required for managed app runtime fixture: %v", err)
	}
	pythonPath := strings.TrimSpace(string(output))
	if !filepath.IsAbs(pythonPath) {
		t.Fatalf("resolved python executable is not absolute: %q", pythonPath)
	}
	info, err := os.Stat(pythonPath)
	if err != nil || info.IsDir() || info.Mode()&0o111 == 0 {
		t.Fatalf("resolved python executable is unavailable: path=%q error=%v", pythonPath, err)
	}
	return pythonPath
}
