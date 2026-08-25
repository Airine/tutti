package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestDecodeEnterpriseProviderManifestRequiresValidatedJSONShape(t *testing.T) {
	if _, err := decodeEnterpriseProviderManifest(""); !errors.Is(err, errEnterpriseProviderManifestRequired) {
		t.Fatalf("empty manifest error = %v", err)
	}
	if _, err := decodeEnterpriseProviderManifest("not-json"); !errors.Is(err, errEnterpriseProviderManifestInvalid) {
		t.Fatalf("invalid manifest error = %v", err)
	}
	manifest, err := decodeEnterpriseProviderManifest(`{"providers":[{"provider":"codex","command":["/opt/codex"],"models":[{"id":"gpt-fixed","isDefault":true}]}]}`)
	if err != nil {
		t.Fatalf("valid manifest error = %v", err)
	}
	if len(manifest.Providers) != 1 || manifest.Providers[0].Provider != "codex" {
		t.Fatalf("manifest = %#v", manifest)
	}
}

func TestEnterpriseCompositionOptInIsFailClosed(t *testing.T) {
	t.Setenv("TUTTI_ENTERPRISE_SANDBOX", "")
	if _, err := enterpriseDaemonCompositionFromEnv(); err == nil {
		t.Fatal("enterprise composition unexpectedly enabled")
	}
}

func TestEnterpriseRunnerHTTPClientRequiresRegularMTLSFiles(t *testing.T) {
	t.Setenv("TUTTI_RUNNER_CA_FILE", "")
	t.Setenv("TUTTI_RUNNER_CLIENT_CERT_FILE", "")
	t.Setenv("TUTTI_RUNNER_CLIENT_KEY_FILE", "")
	if _, err := enterpriseRunnerHTTPClientFromEnv(); !errors.Is(err, errEnterpriseRunnerTLSMaterialRequired) {
		t.Fatalf("missing mTLS files error = %v", err)
	}
	t.Setenv("TUTTI_RUNNER_CA_FILE", "/missing/ca.pem")
	t.Setenv("TUTTI_RUNNER_CLIENT_CERT_FILE", "/missing/client.pem")
	t.Setenv("TUTTI_RUNNER_CLIENT_KEY_FILE", "/missing/client-key.pem")
	if _, err := enterpriseRunnerHTTPClientFromEnv(); !errors.Is(err, errEnterpriseRunnerTLSMaterialInvalid) {
		t.Fatalf("invalid mTLS files error = %v", err)
	}
}

func TestReadEnterpriseTLSFileAllowsProjectedSecretSymlinkInsideMount(t *testing.T) {
	mount := t.TempDir()
	target := filepath.Join(mount, "..data-ca.pem")
	link := filepath.Join(mount, "ca.pem")
	if err := os.WriteFile(target, []byte("projected-secret"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Base(target), link); err != nil {
		t.Fatal(err)
	}
	contents, err := readEnterpriseTLSFile(link)
	if err != nil {
		t.Fatalf("readEnterpriseTLSFile(projected symlink) error = %v", err)
	}
	if string(contents) != "projected-secret" {
		t.Fatalf("contents = %q", contents)
	}
}

func TestReadEnterpriseTLSFileRejectsSymlinkEscapingMount(t *testing.T) {
	mount := t.TempDir()
	target := filepath.Join(t.TempDir(), "outside.pem")
	link := filepath.Join(mount, "ca.pem")
	if err := os.WriteFile(target, []byte("outside"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := readEnterpriseTLSFile(link); !errors.Is(err, errEnterpriseRunnerTLSMaterialInvalid) {
		t.Fatalf("readEnterpriseTLSFile(escaping symlink) error = %v", err)
	}
}
