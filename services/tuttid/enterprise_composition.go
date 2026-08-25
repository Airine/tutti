package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	agentdaemon "github.com/tutti-os/tutti/packages/agent/daemon"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
	agentstatusservice "github.com/tutti-os/tutti/services/tuttid/service/agentstatus"
	executionrunner "github.com/tutti-os/tutti/services/tuttid/service/executionrunner"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

var (
	errEnterpriseRunnerURLRequired         = errors.New("enterprise runner URL is required")
	errEnterpriseRunnerTokenRequired       = errors.New("enterprise runner token is required")
	errEnterpriseProviderManifestRequired  = errors.New("enterprise provider manifest is required")
	errEnterpriseProviderManifestInvalid   = errors.New("enterprise provider manifest is invalid")
	errEnterpriseRunnerTLSMaterialRequired = errors.New("enterprise runner mTLS material is required")
	errEnterpriseRunnerTLSMaterialInvalid  = errors.New("enterprise runner mTLS material is invalid")
)

// enterpriseDaemonCompositionFromEnv is the private-image composition entry.
// The ordinary public tuttid binary remains Local unless the image explicitly
// opts in with TUTTI_ENTERPRISE_SANDBOX=1. The runner URL must be HTTPS; an
// internal production image supplies an mTLS-configured HTTP client here.
func enterpriseDaemonCompositionFromEnv() (daemonComposition, error) {
	if strings.TrimSpace(os.Getenv("TUTTI_ENTERPRISE_SANDBOX")) != "1" {
		return daemonComposition{}, errors.New("enterprise sandbox composition is not enabled")
	}
	assignmentID := strings.TrimSpace(os.Getenv("TUTTI_ASSIGNMENT_ID"))
	assignmentName := strings.TrimSpace(os.Getenv("TUTTI_ASSIGNMENT_NAME"))
	physicalRoot := strings.TrimSpace(os.Getenv("TUTTI_ASSIGNMENT_PHYSICAL_ROOT"))
	if physicalRoot == "" {
		physicalRoot = "/workspace"
	}
	runnerURL := strings.TrimSpace(os.Getenv("TUTTI_RUNNER_URL"))
	if runnerURL == "" {
		return daemonComposition{}, errEnterpriseRunnerURLRequired
	}
	runnerToken := strings.TrimSpace(os.Getenv("TUTTI_RUNNER_TOKEN"))
	if runnerToken == "" {
		return daemonComposition{}, errEnterpriseRunnerTokenRequired
	}
	manifest, err := decodeEnterpriseProviderManifest(os.Getenv("TUTTI_ASSIGNMENT_PROVIDER_MANIFEST"))
	if err != nil {
		return daemonComposition{}, err
	}
	runnerHTTPClient, err := enterpriseRunnerHTTPClientFromEnv()
	if err != nil {
		return daemonComposition{}, err
	}
	runnerClient, err := executionrunner.New(executionrunner.Config{
		BaseURL:     runnerURL,
		BearerToken: runnerToken,
		HTTPClient:  runnerHTTPClient,
	})
	if err != nil {
		return daemonComposition{}, fmt.Errorf("create enterprise runner client: %w", err)
	}
	processTransport, err := agentdaemon.NewRunnerProcessTransportWithConfig(
		runnerClient,
		agentdaemon.RunnerProcessTransportConfig{AssignmentID: assignmentID, LogicalRoot: "/workspace"},
	)
	if err != nil {
		return daemonComposition{}, fmt.Errorf("create enterprise process transport: %w", err)
	}
	gitBackend, err := agentservice.NewRunnerGitExecutionBackend(runnerClient, assignmentID, "/workspace")
	if err != nil {
		return daemonComposition{}, fmt.Errorf("create enterprise Git backend: %w", err)
	}
	terminalBackend, err := workspaceservice.NewRunnerTerminalExecutionBackend(
		runnerClient,
		workspaceservice.RunnerTerminalExecutionBackendConfig{AssignmentID: assignmentID, LogicalRoot: "/workspace"},
	)
	if err != nil {
		return daemonComposition{}, fmt.Errorf("create enterprise terminal backend: %w", err)
	}
	providerProbe, err := agentstatusservice.NewRunnerProviderProbe(runnerClient, assignmentID)
	if err != nil {
		return daemonComposition{}, fmt.Errorf("create enterprise provider probe: %w", err)
	}
	composition, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: assignmentID,
			PhysicalRoot: physicalRoot,
			LogicalRoot:  "/workspace",
		},
		WorkspaceName:                assignmentName,
		ProcessTransport:             processTransport,
		GitBackend:                   gitBackend,
		TerminalBackend:              terminalBackend,
		ProviderRuntimes:             manifest,
		ProviderModelDiscoveryClient: runnerClient,
		ProviderProbe:                providerProbe,
	})
	if err != nil {
		return daemonComposition{}, fmt.Errorf("build enterprise fixed composition: %w", err)
	}
	return composition, nil
}

func enterpriseRunnerHTTPClientFromEnv() (*http.Client, error) {
	caPath := strings.TrimSpace(os.Getenv("TUTTI_RUNNER_CA_FILE"))
	certificatePath := strings.TrimSpace(os.Getenv("TUTTI_RUNNER_CLIENT_CERT_FILE"))
	keyPath := strings.TrimSpace(os.Getenv("TUTTI_RUNNER_CLIENT_KEY_FILE"))
	if caPath == "" || certificatePath == "" || keyPath == "" {
		return nil, errEnterpriseRunnerTLSMaterialRequired
	}
	caPEM, err := readEnterpriseTLSFile(caPath)
	if err != nil {
		return nil, err
	}
	certificatePEM, err := readEnterpriseTLSFile(certificatePath)
	if err != nil {
		return nil, err
	}
	keyPEM, err := readEnterpriseTLSFile(keyPath)
	if err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	certificate, err := tls.X509KeyPair(certificatePEM, keyPEM)
	if err != nil {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	transport := &http.Transport{
		Proxy:              nil,
		DisableCompression: true,
		// The runner exposes an HTTP/1.1 WebSocket upgrade on the same mTLS
		// listener. Keep this transport on HTTP/1.1 so the process stream uses
		// the standard Upgrade handshake instead of attempting RFC 8441.
		ForceAttemptHTTP2:     false,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		TLSClientConfig: &tls.Config{
			MinVersion:   tls.VersionTLS13,
			RootCAs:      roots,
			Certificates: []tls.Certificate{certificate},
		},
	}
	return &http.Client{ // proxy-funnel-exempt: internal assignment runner uses pinned mTLS without host proxy routing.
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}, nil
}

func readEnterpriseTLSFile(path string) ([]byte, error) {
	if !filepath.IsAbs(path) {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	cleanPath := filepath.Clean(path)
	info, err := os.Stat(cleanPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 1<<20 {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	// Kubernetes projected Secret volumes expose each key through a symlink
	// under the same mount (for example `ca.pem -> ..data/ca.pem`). Follow that
	// supported form, but reject a symlink whose canonical target escapes the
	// configured mount directory.
	canonicalPath, err := filepath.EvalSymlinks(cleanPath)
	if err != nil {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	canonicalMountDir, err := filepath.EvalSymlinks(filepath.Dir(cleanPath))
	if err != nil {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	relative, err := filepath.Rel(canonicalMountDir, canonicalPath)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	file, err := os.Open(canonicalPath)
	if err != nil {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	defer file.Close()
	contents, err := io.ReadAll(io.LimitReader(file, 1<<20+1))
	if err != nil || len(contents) == 0 || len(contents) > 1<<20 {
		return nil, errEnterpriseRunnerTLSMaterialInvalid
	}
	return contents, nil
}

func decodeEnterpriseProviderManifest(raw string) (agentservice.FixedProviderRuntimeCatalogConfig, error) {
	if strings.TrimSpace(raw) == "" {
		return agentservice.FixedProviderRuntimeCatalogConfig{}, errEnterpriseProviderManifestRequired
	}
	var manifest agentservice.FixedProviderRuntimeCatalogConfig
	if err := json.Unmarshal([]byte(raw), &manifest); err != nil || len(manifest.Providers) == 0 {
		return agentservice.FixedProviderRuntimeCatalogConfig{}, errEnterpriseProviderManifestInvalid
	}
	return manifest, nil
}
