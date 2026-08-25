package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReadDatabaseURLFileRequiresBoundedAbsoluteSecretFile(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "database-url")
	if err := os.WriteFile(path, []byte("postgresql://role:password@database.example/newapi\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	value, err := readDatabaseURLFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if value != "postgresql://role:password@database.example/newapi" {
		t.Fatalf("unexpected database URL value: %q", value)
	}
	if _, err := readDatabaseURLFile("relative"); err == nil {
		t.Fatal("expected relative database URL file rejection")
	}
	oversized := filepath.Join(directory, "oversized")
	if err := os.WriteFile(oversized, []byte(strings.Repeat("x", maxDatabaseURLBytes+1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readDatabaseURLFile(oversized); err == nil {
		t.Fatal("expected oversized database URL file rejection")
	}
}

func TestParseAssignmentSPIFFE(t *testing.T) {
	identity, err := url.Parse("spiffe://tutti.singularity-x.ai/assignment/assignment-a/runtime/runtime-1/llm-proxy")
	if err != nil {
		t.Fatal(err)
	}
	actual, err := parseAssignmentSPIFFE(identity)
	if err != nil {
		t.Fatal(err)
	}
	if actual.assignmentID != "assignment-a" || actual.runtimeSessionID != "runtime-1" {
		t.Fatalf("unexpected identity: %#v", actual)
	}
}

func TestParseAssignmentSPIFFERejectsPathNormalization(t *testing.T) {
	identity, err := url.Parse("spiffe://tutti.singularity-x.ai/assignment/assignment-a//runtime-1/llm-proxy")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parseAssignmentSPIFFE(identity); err == nil {
		t.Fatal("expected malformed identity rejection")
	}
}

func TestParseAssignmentSPIFFERejectsNonCanonicalWorkloadIdentifiers(t *testing.T) {
	for _, raw := range []string{
		"spiffe://tutti.singularity-x.ai/assignment/Assignment-a/runtime/runtime-1/llm-proxy",
		"spiffe://tutti.singularity-x.ai/assignment/assignment.a/runtime/runtime-1/llm-proxy",
		"spiffe://tutti.singularity-x.ai/assignment/-assignment/runtime/runtime-1/llm-proxy",
		"spiffe://tutti.singularity-x.ai/assignment/assignment/runtime/runtime-/llm-proxy",
	} {
		identity, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := parseAssignmentSPIFFE(identity); err == nil {
			t.Fatalf("expected non-canonical identity rejection: %s", raw)
		}
	}
}

func TestDecodeExchangeRequestRejectsCallerSuppliedAssignment(t *testing.T) {
	_, err := decodeExchangeRequest(strings.NewReader(`{
    "schemaVersion": 1,
    "audience": "new-api",
    "correlationId": "corr-1",
    "requestedProtocols": ["openai-responses"],
    "assignmentId": "attacker-controlled"
  }`))
	if err == nil {
		t.Fatal("expected unknown assignment field rejection")
	}
}

func TestDecodeRevocationRequestAcceptsOnlyFixedLifecycleReasons(t *testing.T) {
	valid := `{"schemaVersion":1,"correlationId":"corr-1","reason":"runtime-stopped"}`
	if _, err := decodeRevocationRequest(strings.NewReader(valid)); err != nil {
		t.Fatal(err)
	}
	invalid := `{"schemaVersion":1,"correlationId":"corr-1","reason":"operator supplied detail"}`
	if _, err := decodeRevocationRequest(strings.NewReader(invalid)); err == nil {
		t.Fatal("expected unbounded revocation reason rejection")
	}
}

func TestGenerateToken(t *testing.T) {
	token, err := generateToken()
	if err != nil {
		t.Fatal(err)
	}
	if len(token) != 48 || strings.IndexFunc(token, func(character rune) bool {
		return !strings.ContainsRune(string(tokenAlphabet), character)
	}) != -1 {
		t.Fatalf("unexpected token format: %q", token)
	}
}

func TestExchangeErrorsAreBoundedAndCorrelated(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "/internal/v1/assignment-token-exchange", strings.NewReader(`{"schemaVersion":1}`))
	certificate := &x509.Certificate{
		URIs: []*url.URL{mustParseURL(t, "spiffe://tutti.singularity-x.ai/assignment/assignment-a/runtime/runtime-1/llm-proxy")},
	}
	request.TLS = &tls.ConnectionState{
		PeerCertificates: []*x509.Certificate{certificate},
		VerifiedChains:   [][]*x509.Certificate{{certificate}},
	}
	response := httptest.NewRecorder()
	application := &application{logger: slog.Default()}
	application.exchangeHandler().ServeHTTP(response, request)

	if response.Code != http.StatusBadRequest {
		t.Fatalf("unexpected status: %d", response.Code)
	}
	var body privateErrorResponse
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	var exact map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &exact); err != nil {
		t.Fatal(err)
	}
	if len(exact) != 2 || exact["error"] == nil || exact["requestId"] == nil {
		t.Fatalf("private error fields are not exact: %#v", exact)
	}
	if body.Error != "policy_denied" || !strings.HasPrefix(body.RequestID, "req_") || body.RequestID != response.Header().Get(requestIDHeader) {
		t.Fatalf("unexpected private error: %#v headers=%#v", body, response.Header())
	}
}

func TestIdentityFromRequestRequiresVerifiedChain(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "/internal/v1/assignment-token-exchange", nil)
	request.TLS = &tls.ConnectionState{PeerCertificates: []*x509.Certificate{{
		URIs: []*url.URL{mustParseURL(t, "spiffe://tutti.singularity-x.ai/assignment/assignment-a/runtime/runtime-1/llm-proxy")},
	}}}
	if _, err := identityFromRequest(request); err == nil {
		t.Fatal("expected an unverified peer certificate to be rejected")
	}
}

func TestDecodeExchangeRequestRejectsOversizedWhitespace(t *testing.T) {
	prefix := `{"schemaVersion":1,"audience":"new-api","correlationId":"corr-1","requestedProtocols":["openai-responses"]}`
	_, err := decodeExchangeRequest(strings.NewReader(prefix + strings.Repeat(" ", maxRequestBytes)))
	if err == nil {
		t.Fatal("expected an oversized request body to be rejected")
	}
}

func TestValidIssueDatabaseResultEnforcesBoundedExactScope(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	valid := issueDatabaseResult{
		AllowedModels:    []string{"gpt-contract", "claude-contract"},
		AllowedProtocols: []string{"openai-responses"},
		AuditRecordID:    "audit-1",
		ExchangeID:       "exchange-1",
		ExpiresAtUnix:    now.Add(60 * time.Second).Unix(),
		OIDCSubject:      "subject-1",
		PolicyVersion:    1,
	}
	if !validIssueDatabaseResult(valid, now) {
		t.Fatal("expected a bounded database result to be accepted")
	}
	for _, mutate := range []func(*issueDatabaseResult){
		func(value *issueDatabaseResult) { value.AllowedModels = []string{"duplicate", "duplicate"} },
		func(value *issueDatabaseResult) { value.ExpiresAtUnix = now.Unix() },
		func(value *issueDatabaseResult) { value.ExpiresAtUnix = now.Add(5*time.Minute + time.Second).Unix() },
		func(value *issueDatabaseResult) { value.PolicyVersion = 0 },
	} {
		candidate := valid
		candidate.AllowedModels = append([]string(nil), valid.AllowedModels...)
		mutate(&candidate)
		if validIssueDatabaseResult(candidate, now) {
			t.Fatalf("expected invalid database result rejection: %#v", candidate)
		}
	}
}

func TestUnauthenticatedExchangeErrorDoesNotDiscloseRuntimeState(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "/internal/v1/assignment-token-exchange", strings.NewReader(`{}`))
	response := httptest.NewRecorder()
	application := &application{logger: slog.Default()}
	application.exchangeHandler().ServeHTTP(response, request)

	if response.Code != http.StatusUnauthorized || strings.Contains(response.Body.String(), "assignment") || strings.Contains(response.Body.String(), "runtime") {
		t.Fatalf("unexpected unauthenticated response: status=%d body=%s", response.Code, response.Body.String())
	}
}

func mustParseURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	value, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return value
}
