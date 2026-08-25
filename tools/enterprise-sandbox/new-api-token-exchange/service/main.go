package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

const (
	maxRequestBytes        = 4 * 1024
	maxDatabaseURLBytes    = 16 * 1024
	assignmentSPIFFEHost   = "tutti.singularity-x.ai"
	assignmentSPIFFEScheme = "spiffe"
	requestIDHeader        = "X-Tutti-Request-ID"
)

var tokenAlphabet = []byte("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")

var errAssignmentPolicyDenied = errors.New("assignment policy denied")

type config struct {
	databaseURL       string
	databaseRootCert  string
	healthListen      string
	listen            string
	serverCertificate string
	serverKey         string
	trustedClientCA   string
}

type application struct {
	databaseEnvironment []string
	logger              *slog.Logger
}

type exchangeRequest struct {
	Audience           string   `json:"audience"`
	CorrelationID      string   `json:"correlationId"`
	RequestedProtocols []string `json:"requestedProtocols"`
	SchemaVersion      int      `json:"schemaVersion"`
}

type exchangeResponse struct {
	AccessToken      string   `json:"accessToken"`
	AllowedModels    []string `json:"allowedModels"`
	AllowedProtocols []string `json:"allowedProtocols"`
	AssignmentID     string   `json:"assignmentId"`
	Audience         string   `json:"audience"`
	AuditRecordID    string   `json:"auditRecordId"`
	ExchangeID       string   `json:"exchangeId"`
	ExpiresAt        string   `json:"expiresAt"`
	OIDCSubject      string   `json:"oidcSubject"`
	PolicyVersion    int64    `json:"policyVersion"`
	RuntimeSessionID string   `json:"runtimeSessionId"`
	SchemaVersion    int      `json:"schemaVersion"`
	TokenType        string   `json:"tokenType"`
}

type revocationRequest struct {
	CorrelationID string `json:"correlationId"`
	Reason        string `json:"reason"`
	SchemaVersion int    `json:"schemaVersion"`
}

type revocationResponse struct {
	AssignmentID     string `json:"assignmentId"`
	AuditRecordID    string `json:"auditRecordId"`
	CorrelationID    string `json:"correlationId"`
	RevokedTokens    int64  `json:"revokedTokens"`
	RuntimeSessionID string `json:"runtimeSessionId"`
	SchemaVersion    int    `json:"schemaVersion"`
}

type assignmentIdentity struct {
	assignmentID     string
	runtimeSessionID string
}

type issueDatabaseResult struct {
	AllowedModels    []string `json:"allowedModels"`
	AllowedProtocols []string `json:"allowedProtocols"`
	AuditRecordID    string   `json:"auditRecordId"`
	ExchangeID       string   `json:"exchangeId"`
	ExpiresAtUnix    int64    `json:"expiresAtUnix"`
	OIDCSubject      string   `json:"oidcSubject"`
	PolicyVersion    int64    `json:"policyVersion"`
}

type revokeDatabaseResult struct {
	AuditRecordID string `json:"auditRecordId"`
	RevokedTokens int64  `json:"revokedTokens"`
}

type privateErrorResponse struct {
	Error     string `json:"error"`
	RequestID string `json:"requestId"`
}

type requestIDContextKey struct{}

func main() {
	configuration, err := loadConfig()
	if err != nil {
		slog.Error("invalid token exchange configuration", "error", err)
		os.Exit(1)
	}

	runtimeContext, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	databaseEnvironment, err := databaseEnvironment(configuration.databaseURL, configuration.databaseRootCert)
	if err != nil {
		slog.Error("invalid database configuration", "error", err)
		os.Exit(1)
	}

	application := &application{databaseEnvironment: databaseEnvironment, logger: slog.Default()}
	serverTLS, err := loadServerTLSConfig(configuration)
	if err != nil {
		slog.Error("invalid exchange mTLS configuration", "error", err)
		os.Exit(1)
	}

	healthServer := &http.Server{
		Addr:              configuration.healthListen,
		Handler:           application.healthHandler(),
		ReadHeaderTimeout: 3 * time.Second,
	}
	exchangeServer := &http.Server{
		Addr:              configuration.listen,
		Handler:           application.exchangeHandler(),
		ReadHeaderTimeout: 3 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		TLSConfig:         serverTLS,
	}

	errCh := make(chan error, 2)
	go serve(errCh, "health", healthServer.ListenAndServe)
	go serve(errCh, "exchange", func() error {
		return exchangeServer.ListenAndServeTLS("", "")
	})

	select {
	case <-runtimeContext.Done():
	case err := <-errCh:
		application.logger.Error("token exchange server stopped", "error", err)
	}

	shutdownContext, shutdownCancel := contextWithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()
	_ = exchangeServer.Shutdown(shutdownContext)
	_ = healthServer.Shutdown(shutdownContext)
}

func serve(errCh chan<- error, name string, listen func() error) {
	if err := listen(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		errCh <- fmt.Errorf("%s server: %w", name, err)
	}
}

func contextWithTimeout(parent context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(parent, timeout)
}

func loadConfig() (config, error) {
	databaseURLFile := strings.TrimSpace(os.Getenv("DATABASE_URL_FILE"))
	databaseURL, err := readDatabaseURLFile(databaseURLFile)
	if err != nil {
		return config{}, err
	}
	configuration := config{
		databaseURL:       databaseURL,
		databaseRootCert:  strings.TrimSpace(os.Getenv("DATABASE_SSL_ROOT_CERT")),
		healthListen:      valueOrDefault("HEALTH_LISTEN_ADDRESS", ":8080"),
		listen:            valueOrDefault("EXCHANGE_LISTEN_ADDRESS", ":8443"),
		serverCertificate: strings.TrimSpace(os.Getenv("TLS_CERT_FILE")),
		serverKey:         strings.TrimSpace(os.Getenv("TLS_KEY_FILE")),
		trustedClientCA:   strings.TrimSpace(os.Getenv("TLS_CLIENT_CA_FILE")),
	}
	if configuration.databaseRootCert == "" ||
		configuration.serverCertificate == "" || configuration.serverKey == "" ||
		configuration.trustedClientCA == "" {
		return config{}, errors.New("DATABASE_URL_FILE, DATABASE_SSL_ROOT_CERT, TLS_CERT_FILE, TLS_KEY_FILE, and TLS_CLIENT_CA_FILE are required")
	}
	if !strings.HasPrefix(configuration.listen, ":") || !strings.HasPrefix(configuration.healthListen, ":") {
		return config{}, errors.New("listen addresses must bind all interfaces on explicit ports")
	}
	return configuration, nil
}

func readDatabaseURLFile(path string) (string, error) {
	if path == "" || !strings.HasPrefix(path, "/") || strings.ContainsRune(path, 0) {
		return "", errors.New("DATABASE_URL_FILE must be an absolute file path")
	}
	contents, err := os.ReadFile(path)
	if err != nil || len(contents) == 0 || len(contents) > maxDatabaseURLBytes {
		return "", errors.New("DATABASE_URL_FILE must name a bounded non-empty file")
	}
	value := strings.TrimSpace(string(contents))
	if value == "" {
		return "", errors.New("DATABASE_URL_FILE must name a bounded non-empty file")
	}
	return value, nil
}

func valueOrDefault(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func databaseEnvironment(databaseURL, rootCertPath string) ([]string, error) {
	parsed, err := url.Parse(databaseURL)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.Hostname() == "" || parsed.User == nil || parsed.User.Username() == "" || parsed.Path == "" {
		return nil, errors.New("DATABASE_URL must be a PostgreSQL URL with host, user, and database")
	}
	password, hasPassword := parsed.User.Password()
	if !hasPassword || password == "" {
		return nil, errors.New("DATABASE_URL must contain a password")
	}
	if contents, err := os.ReadFile(rootCertPath); err != nil || len(contents) == 0 {
		return nil, errors.New("DATABASE_SSL_ROOT_CERT must name a non-empty CA file")
	}
	port := parsed.Port()
	if port == "" {
		port = "5432"
	}
	return append(os.Environ(),
		"PGCONNECT_TIMEOUT=3",
		"PGDATABASE="+strings.TrimPrefix(parsed.EscapedPath(), "/"),
		"PGHOST="+parsed.Hostname(),
		"PGPASSWORD="+password,
		"PGPORT="+port,
		"PGSSLMODE=verify-full",
		"PGSSLROOTCERT="+rootCertPath,
		"PGUSER="+parsed.User.Username(),
	), nil
}

func loadServerTLSConfig(configuration config) (*tls.Config, error) {
	certificate, err := tls.LoadX509KeyPair(configuration.serverCertificate, configuration.serverKey)
	if err != nil {
		return nil, fmt.Errorf("load server certificate: %w", err)
	}
	clientCA, err := os.ReadFile(configuration.trustedClientCA)
	if err != nil {
		return nil, fmt.Errorf("read client CA: %w", err)
	}
	clientPool := x509.NewCertPool()
	if !clientPool.AppendCertsFromPEM(clientCA) {
		return nil, errors.New("client CA contains no certificates")
	}
	return &tls.Config{
		Certificates: []tls.Certificate{certificate},
		ClientAuth:   tls.RequireAndVerifyClientCert,
		ClientCAs:    clientPool,
		MinVersion:   tls.VersionTLS13,
	}, nil
}

func (application *application) healthHandler() http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet || request.URL.Path != "/healthz" {
			http.NotFound(response, request)
			return
		}
		context, cancel := contextWithTimeout(request.Context(), time.Second)
		defer cancel()
		if _, err := application.query(context, "SELECT 1"); err != nil {
			writeError(response, http.StatusServiceUnavailable, "database_unavailable")
			return
		}
		writeJSON(response, http.StatusOK, map[string]string{"status": "ok"})
	})
}

func (application *application) exchangeHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/v1/assignment-token-exchange", application.handleExchange)
	mux.HandleFunc("POST /internal/v1/assignment-token-revocations", application.handleRevocation)
	return withOpaqueRequestID(mux)
}

func (application *application) handleExchange(response http.ResponseWriter, request *http.Request) {
	identity, err := identityFromRequest(request)
	if err != nil {
		writePrivateError(response, request, http.StatusUnauthorized, "caller_not_authenticated")
		return
	}
	input, err := decodeExchangeRequest(request.Body)
	if err != nil {
		writePrivateError(response, request, http.StatusBadRequest, "policy_denied")
		return
	}

	accessToken, err := generateToken()
	if err != nil {
		application.logger.Error("generate assignment token", "assignment", identity.assignmentID, "error", err)
		writePrivateError(response, request, http.StatusServiceUnavailable, "upstream_unavailable")
		return
	}
	result, err := application.issue(request.Context(), identity, input, accessToken)
	if err != nil {
		application.logDatabaseFailure("issue", identity, input.CorrelationID, err)
		writeDatabaseError(response, request, err)
		return
	}
	writeJSON(response, http.StatusCreated, result)
}

func (application *application) handleRevocation(response http.ResponseWriter, request *http.Request) {
	identity, err := identityFromRequest(request)
	if err != nil {
		writePrivateError(response, request, http.StatusUnauthorized, "caller_not_authenticated")
		return
	}
	input, err := decodeRevocationRequest(request.Body)
	if err != nil {
		writePrivateError(response, request, http.StatusBadRequest, "policy_denied")
		return
	}

	result, err := application.revoke(request.Context(), identity, input)
	if err != nil {
		application.logDatabaseFailure("revoke", identity, input.CorrelationID, err)
		writeDatabaseError(response, request, err)
		return
	}
	writeJSON(response, http.StatusOK, revocationResponse{
		AssignmentID:     identity.assignmentID,
		AuditRecordID:    result.AuditRecordID,
		CorrelationID:    input.CorrelationID,
		RevokedTokens:    result.RevokedTokens,
		RuntimeSessionID: identity.runtimeSessionID,
		SchemaVersion:    1,
	})
}

func (application *application) issue(context context.Context, identity assignmentIdentity, input exchangeRequest, accessToken string) (exchangeResponse, error) {
	query := `SELECT json_build_object(
  'exchangeId', exchange_id,
  'auditRecordId', audit_record_id,
  'expiresAtUnix', expires_at_unix,
  'oidcSubject', oidc_subject,
  'allowedModels', allowed_models,
  'allowedProtocols', allowed_protocols,
  'policyVersion', policy_version
)::text
FROM public.tutti_sandbox_issue_assignment_token(` + strings.Join([]string{
		sqlText(identity.assignmentID),
		sqlText(identity.runtimeSessionID),
		sqlText(input.CorrelationID),
		sqlTextArray(input.RequestedProtocols),
		sqlText(accessToken),
	}, ", ") + `);`
	encoded, err := application.query(context, query)
	if err != nil {
		return exchangeResponse{}, err
	}
	var result issueDatabaseResult
	if err := json.Unmarshal([]byte(encoded), &result); err != nil {
		return exchangeResponse{}, fmt.Errorf("decode issue response: %w", err)
	}
	if !validIssueDatabaseResult(result, time.Now()) {
		return exchangeResponse{}, errors.New("database returned invalid token exchange response")
	}
	output := exchangeResponse{
		AccessToken:      accessToken,
		AllowedModels:    result.AllowedModels,
		AllowedProtocols: result.AllowedProtocols,
		AssignmentID:     identity.assignmentID,
		Audience:         input.Audience,
		AuditRecordID:    result.AuditRecordID,
		ExchangeID:       result.ExchangeID,
		ExpiresAt:        time.Unix(result.ExpiresAtUnix, 0).UTC().Format(time.RFC3339),
		OIDCSubject:      result.OIDCSubject,
		PolicyVersion:    result.PolicyVersion,
		RuntimeSessionID: identity.runtimeSessionID,
		SchemaVersion:    1,
		TokenType:        "Bearer",
	}
	return output, nil
}

func (application *application) revoke(context context.Context, identity assignmentIdentity, input revocationRequest) (revokeDatabaseResult, error) {
	query := `SELECT json_build_object(
  'auditRecordId', audit_record_id,
  'revokedTokens', revoked_tokens
)::text
FROM public.tutti_sandbox_revoke_assignment_tokens(` + strings.Join([]string{
		sqlText(identity.assignmentID),
		sqlText(identity.runtimeSessionID),
		sqlText(input.CorrelationID),
		sqlText(input.Reason),
	}, ", ") + `);`
	encoded, err := application.query(context, query)
	if err != nil {
		return revokeDatabaseResult{}, err
	}
	var result revokeDatabaseResult
	if err := json.Unmarshal([]byte(encoded), &result); err != nil {
		return revokeDatabaseResult{}, fmt.Errorf("decode revoke response: %w", err)
	}
	if !validIdentifier(result.AuditRecordID) || result.RevokedTokens < 0 {
		return revokeDatabaseResult{}, errors.New("database returned invalid revocation response")
	}
	return result, nil
}

func (application *application) query(context context.Context, query string) (string, error) {
	command := exec.CommandContext(context, "psql", "--no-psqlrc", "--quiet", "--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1", "--file", "-")
	command.Env = application.databaseEnvironment
	command.Stdin = strings.NewReader(query)
	output, err := command.CombinedOutput()
	if err != nil {
		if strings.Contains(string(output), "assignment_policy_denied") {
			return "", fmt.Errorf("database query rejected: %w", errAssignmentPolicyDenied)
		}
		return "", fmt.Errorf("database query failed: %w", err)
	}
	result := strings.TrimSpace(string(output))
	if result == "" || strings.Contains(result, "\n") {
		return "", errors.New("database returned an invalid result")
	}
	return result, nil
}

func sqlText(value string) string {
	return "convert_from(decode('" + hex.EncodeToString([]byte(value)) + "', 'hex'), 'UTF8')"
}

func sqlTextArray(values []string) string {
	encoded := make([]string, 0, len(values))
	for _, value := range values {
		encoded = append(encoded, sqlText(value))
	}
	return "ARRAY[" + strings.Join(encoded, ", ") + "]::text[]"
}

func (application *application) logDatabaseFailure(operation string, identity assignmentIdentity, correlationID string, err error) {
	application.logger.Warn("assignment token exchange rejected", "operation", operation, "assignment", identity.assignmentID, "runtime_session", identity.runtimeSessionID, "correlation", correlationID, "error", safeDatabaseError(err))
}

func safeDatabaseError(err error) string {
	_ = err
	return "database_failure"
}

func writeDatabaseError(response http.ResponseWriter, request *http.Request, err error) {
	if errors.Is(err, errAssignmentPolicyDenied) {
		writePrivateError(response, request, http.StatusForbidden, "policy_denied")
		return
	}
	writePrivateError(response, request, http.StatusServiceUnavailable, "upstream_unavailable")
}

func decodeExchangeRequest(body io.Reader) (exchangeRequest, error) {
	var input exchangeRequest
	if err := decodeExactJSON(body, &input); err != nil {
		return exchangeRequest{}, err
	}
	if input.SchemaVersion != 1 || input.Audience != "new-api" || !validIdentifier(input.CorrelationID) || !validProtocols(input.RequestedProtocols) {
		return exchangeRequest{}, errors.New("invalid assignment token exchange request")
	}
	return input, nil
}

func decodeRevocationRequest(body io.Reader) (revocationRequest, error) {
	var input revocationRequest
	if err := decodeExactJSON(body, &input); err != nil {
		return revocationRequest{}, err
	}
	if input.SchemaVersion != 1 || !validIdentifier(input.CorrelationID) || !validRevocationReason(input.Reason) {
		return revocationRequest{}, errors.New("invalid assignment token revocation request")
	}
	return input, nil
}

func validRevocationReason(value string) bool {
	switch value {
	case "assignment-closed", "assignment-paused", "contract-smoke", "contract-smoke-expiry", "identity-revoked", "offboarding", "runtime-stopped":
		return true
	default:
		return false
	}
}

func decodeExactJSON(body io.Reader, target any) error {
	contents, err := io.ReadAll(io.LimitReader(body, maxRequestBytes+1))
	if err != nil {
		return err
	}
	if len(contents) > maxRequestBytes {
		return errors.New("request body exceeds its byte limit")
	}
	decoder := json.NewDecoder(bytes.NewReader(contents))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if decoder.More() {
		return errors.New("request body has trailing JSON values")
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		return errors.New("request body has trailing data")
	}
	return nil
}

func identityFromRequest(request *http.Request) (assignmentIdentity, error) {
	if request.TLS == nil || len(request.TLS.VerifiedChains) == 0 || len(request.TLS.VerifiedChains[0]) == 0 {
		return assignmentIdentity{}, errors.New("a verified client certificate is required")
	}
	certificate := request.TLS.VerifiedChains[0][0]
	if len(certificate.URIs) != 1 {
		return assignmentIdentity{}, errors.New("exactly one SPIFFE URI is required")
	}
	identity, err := parseAssignmentSPIFFE(certificate.URIs[0])
	if err != nil {
		return assignmentIdentity{}, err
	}
	return identity, nil
}

func parseAssignmentSPIFFE(identity *url.URL) (assignmentIdentity, error) {
	if identity == nil || identity.Scheme != assignmentSPIFFEScheme || identity.Host != assignmentSPIFFEHost || identity.RawPath != "" || identity.RawQuery != "" || identity.Fragment != "" {
		return assignmentIdentity{}, errors.New("invalid workload SPIFFE URI")
	}
	parts := strings.Split(strings.TrimPrefix(identity.Path, "/"), "/")
	if len(parts) != 5 || parts[0] != "assignment" || parts[2] != "runtime" || parts[4] != "llm-proxy" || !validWorkloadIdentifier(parts[1]) || !validWorkloadIdentifier(parts[3]) {
		return assignmentIdentity{}, errors.New("invalid workload SPIFFE path")
	}
	return assignmentIdentity{assignmentID: parts[1], runtimeSessionID: parts[3]}, nil
}

func validWorkloadIdentifier(value string) bool {
	if len(value) == 0 || len(value) > 63 || value[0] == '-' || value[len(value)-1] == '-' {
		return false
	}
	for _, character := range value {
		if (character < 'a' || character > 'z') && (character < '0' || character > '9') && character != '-' {
			return false
		}
	}
	return true
}

func validIdentifier(value string) bool {
	if value == "" || len(value) > 4096 || strings.TrimSpace(value) != value {
		return false
	}
	for _, character := range value {
		if character < 0x20 || (character >= 0x7f && character <= 0x9f) || character == 0x2028 || character == 0x2029 {
			return false
		}
	}
	return true
}

func validIssueDatabaseResult(result issueDatabaseResult, now time.Time) bool {
	return validIdentifier(result.ExchangeID) &&
		validIdentifier(result.AuditRecordID) &&
		validIdentifier(result.OIDCSubject) &&
		result.ExpiresAtUnix > now.Unix() &&
		result.ExpiresAtUnix <= now.Add(5*time.Minute).Unix() &&
		result.PolicyVersion >= 1 &&
		validUniqueIdentifiers(result.AllowedModels, 256) &&
		validProtocols(result.AllowedProtocols)
}

func validUniqueIdentifiers(values []string, maximum int) bool {
	if len(values) == 0 || len(values) > maximum {
		return false
	}
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		if !validIdentifier(value) {
			return false
		}
		if _, exists := seen[value]; exists {
			return false
		}
		seen[value] = struct{}{}
	}
	return true
}

func validProtocols(protocols []string) bool {
	if len(protocols) == 0 || len(protocols) > 2 {
		return false
	}
	allowed := map[string]bool{"openai-responses": true, "anthropic-messages": true}
	seen := make(map[string]bool, len(protocols))
	for _, protocol := range protocols {
		if !allowed[protocol] || seen[protocol] {
			return false
		}
		seen[protocol] = true
	}
	return true
}

func generateToken() (string, error) {
	result := make([]byte, 48)
	for index := range result {
		value, err := rand.Int(rand.Reader, big.NewInt(int64(len(tokenAlphabet))))
		if err != nil {
			return "", err
		}
		result[index] = tokenAlphabet[value.Int64()]
	}
	return string(result), nil
}

func withOpaqueRequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		requestID, err := generateOpaqueRequestID()
		if err != nil {
			slog.Error("generate exchange request identifier", "error", "random_source_unavailable")
			panic(http.ErrAbortHandler)
		}
		response.Header().Set(requestIDHeader, requestID)
		next.ServeHTTP(response, request.WithContext(context.WithValue(request.Context(), requestIDContextKey{}, requestID)))
	})
}

func generateOpaqueRequestID() (string, error) {
	bytes := make([]byte, 16)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return "req_" + hex.EncodeToString(bytes), nil
}

func writePrivateError(response http.ResponseWriter, request *http.Request, status int, code string) {
	requestID, _ := request.Context().Value(requestIDContextKey{}).(string)
	if requestID == "" {
		panic(http.ErrAbortHandler)
	}
	writeJSON(response, status, privateErrorResponse{Error: code, RequestID: requestID})
}

func writeJSON(response http.ResponseWriter, status int, value any) {
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("Content-Type", "application/json")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(value)
}

func writeError(response http.ResponseWriter, status int, code string) {
	writeJSON(response, status, map[string]string{"error": code})
}
