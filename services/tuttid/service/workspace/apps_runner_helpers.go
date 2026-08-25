package workspace

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	tuttitypes "github.com/tutti-os/tutti/services/tuttid/types"
)

func uniqueRuntimeKeys(keys []string) []string {
	if len(keys) < 2 {
		return keys
	}
	seen := make(map[string]struct{}, len(keys))
	result := keys[:0]
	for _, key := range keys {
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		result = append(result, key)
	}
	return result
}

func reserveLoopbackPort() (net.Listener, int, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, 0, err
	}

	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		_ = listener.Close()
		return nil, 0, fmt.Errorf("unexpected listener address %q", listener.Addr().String())
	}
	return listener, tcpAddr.Port, nil
}

func tuttiCLIShimPath() string {
	return tuttiCLIShimPathForPlatform(runtime.GOOS)
}

func tuttiAppToolchainRoot() string {
	return filepath.Join(tuttitypes.DefaultStateDir(), "app-toolchains")
}

func appRuntimePathWithCLIShim(appRuntime ResolvedAppRuntime, cliShimPath string) string {
	pathKey := pathEnvKey(appRuntime.EnvOverrides)
	pathValue := envValue(appRuntime.EnvOverrides, pathKey)
	if strings.TrimSpace(pathValue) == "" {
		pathValue = os.Getenv(pathKey)
	}
	pathDirs := filepath.SplitList(pathValue)
	pathDirs = mergeAppPathDirs(append([]string{filepath.Dir(cliShimPath)}, pathDirs...))
	return pathKey + "=" + strings.Join(pathDirs, string(os.PathListSeparator))
}

func tuttiCLIShimPathForPlatform(platform string) string {
	commandName := "tutti"
	if tuttitypes.IsDevelopmentEnv() {
		commandName = "tutti-dev"
	}
	if platform == "windows" {
		commandName += ".cmd"
	}
	return filepath.Join(tuttitypes.DefaultStateDir(), "bin", commandName)
}

func withRuntimeUpdated(state workspacebiz.AppRuntimeState) workspacebiz.AppRuntimeState {
	now := unixMsNow()
	state.UpdatedAtUnixMs = &now
	return state
}

func unixMsNow() int64 {
	return time.Now().UTC().UnixNano() / int64(time.Millisecond)
}

func stringPtr(value string) *string {
	return &value
}

func appRuntimeKey(workspaceID string, appID string) string {
	return workspaceID + "\x00" + appID
}

func appRuntimeWorkspaceIDFromKey(key string) string {
	for index, value := range key {
		if value == 0 {
			return key[:index]
		}
	}
	return key
}

func appRuntimeAppIDFromKey(key string) string {
	for index, value := range key {
		if value == 0 {
			return key[index+1:]
		}
	}
	return ""
}
