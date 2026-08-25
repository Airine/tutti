package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	managedcredentialsbiz "github.com/tutti-os/tutti/services/tuttid/biz/managedcredentials"
	managedcredentialsservice "github.com/tutti-os/tutti/services/tuttid/service/managedcredentials"
)

func TestManagedModelProviderPutRejectsContractInvalidBodies(t *testing.T) {
	t.Parallel()

	tests := map[string]string{
		"empty":                   "",
		"null object":             "null",
		"missing enabled":         `{"models":[]}`,
		"missing models":          `{"enabled":false}`,
		"null enabled":            `{"enabled":null,"models":[]}`,
		"null models":             `{"enabled":true,"models":null}`,
		"null base URL":           `{"enabled":true,"models":[],"baseUrl":null}`,
		"unknown top-level field": `{"enabled":true,"models":[],"extra":true}`,
		"missing nested field":    `{"enabled":true,"models":[{"id":"model-1","provider":"openai"}]}`,
		"null nested field":       `{"enabled":true,"models":[{"id":"model-1","name":null,"provider":"openai"}]}`,
		"invalid provider enum":   `{"enabled":true,"models":[{"id":"model-1","name":"Model One","provider":"other"}]}`,
		"unknown nested field":    `{"enabled":true,"models":[{"id":"model-1","name":"Model One","provider":"openai","extra":true}]}`,
		"malformed":               `{"enabled":`,
		"trailing value":          `{"enabled":true,"models":[]} {}`,
	}

	for name, body := range tests {
		name, body := name, body
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			store := newManagedProviderContractStore()
			handler := newManagedProviderContractHandler(store, nil)

			response := serveManagedProviderRequest(
				t,
				handler,
				http.MethodPut,
				"/v1/workspaces/workspace-1/managed-model-providers/openai",
				body,
			)

			if response.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want %d; body=%s", response.Code, http.StatusBadRequest, response.Body.String())
			}
			if store.putProviderCalls != 0 {
				t.Fatalf("PutManagedModelProviderConfig calls = %d, want 0", store.putProviderCalls)
			}
		})
	}
}

func TestManagedModelProviderResponsesUseGeneratedModelsWithoutCredential(t *testing.T) {
	t.Parallel()

	const (
		workspaceID = "workspace-1"
		secret      = "managed-provider-secret-canary"
	)
	updatedAt := time.Date(2026, time.July, 12, 5, 30, 0, 0, time.UTC)
	store := newManagedProviderContractStore()
	store.configs[managedProviderContractStoreKey{workspaceID, managedcredentialsbiz.ProviderOpenAI}] = managedcredentialsbiz.ProviderConfig{
		WorkspaceID: workspaceID,
		Provider:    managedcredentialsbiz.ProviderOpenAI,
		Enabled:     true,
		APIKey:      secret,
		BaseURL:     "https://models.example.test/v1",
		Models: []managedcredentialsbiz.Model{{
			ID:       "model-1",
			Name:     "Model One",
			Provider: managedcredentialsbiz.ProviderOpenAI,
		}},
		UpdatedAt: updatedAt,
	}
	handler := newManagedProviderContractHandler(store, nil)

	response := serveManagedProviderRequest(
		t,
		handler,
		http.MethodGet,
		"/v1/workspaces/workspace-1/managed-model-providers",
		"",
	)
	if response.Code != http.StatusOK {
		t.Fatalf("GET status = %d, want %d; body=%s", response.Code, http.StatusOK, response.Body.String())
	}
	assertManagedProviderResponseContainsNoCredential(t, response.Body.Bytes(), secret)
	var listResponse tuttigenerated.ManagedModelProviderListResponse
	decodeManagedProviderResponse(t, response.Body.Bytes(), &listResponse)
	if len(listResponse.Providers) != 1 {
		t.Fatalf("providers = %#v, want one provider", listResponse.Providers)
	}
	provider := listResponse.Providers[0]
	if provider.ApiKey != nil || !provider.HasApiKey || provider.Provider != tuttigenerated.Openai || len(provider.Models) != 1 {
		t.Fatalf("provider = %#v", provider)
	}

	putSecret := "replacement-provider-secret-canary"
	response = serveManagedProviderRequest(
		t,
		handler,
		http.MethodPut,
		"/v1/workspaces/workspace-1/managed-model-providers/openai",
		`{"enabled":false,"apiKey":"`+putSecret+`","baseUrl":"https://replacement.example.test/v1","models":[]}`,
	)
	if response.Code != http.StatusOK {
		t.Fatalf("PUT status = %d, want %d; body=%s", response.Code, http.StatusOK, response.Body.String())
	}
	assertManagedProviderResponseContainsNoCredential(t, response.Body.Bytes(), putSecret)
	var putResponse tuttigenerated.ManagedModelProviderResponse
	decodeManagedProviderResponse(t, response.Body.Bytes(), &putResponse)
	if putResponse.Provider.ApiKey != nil || !putResponse.Provider.HasApiKey || putResponse.Provider.Enabled {
		t.Fatalf("provider = %#v", putResponse.Provider)
	}
	stored := store.configs[managedProviderContractStoreKey{workspaceID, managedcredentialsbiz.ProviderOpenAI}]
	if stored.APIKey != putSecret {
		t.Fatalf("stored API key = %q, want submitted credential", stored.APIKey)
	}

	stored.Enabled = true
	store.configs[managedProviderContractStoreKey{workspaceID, managedcredentialsbiz.ProviderOpenAI}] = stored
	response = serveManagedProviderRequest(
		t,
		handler,
		http.MethodPost,
		"/v1/workspaces/workspace-1/managed-model-providers/openai/test",
		"",
	)
	assertManagedProviderOperationResponse(t, response)

	response = serveManagedProviderRequest(
		t,
		handler,
		http.MethodDelete,
		"/v1/workspaces/workspace-1/managed-model-providers/openai",
		"",
	)
	assertManagedProviderOperationResponse(t, response)
}

func TestManagedModelProviderModelsOptionalBodyIsStrict(t *testing.T) {
	t.Parallel()

	var providerCalls atomic.Int64
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerCalls.Add(1)
		if r.URL.Path != "/v1/models" {
			t.Errorf("provider path = %q, want /v1/models", r.URL.Path)
		}
		if authorization := r.Header.Get("Authorization"); authorization != "Bearer saved-secret" {
			t.Errorf("Authorization = %q", authorization)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"model-1","name":"Model One"}]}`))
	}))
	t.Cleanup(provider.Close)

	store := newManagedProviderContractStore()
	store.configs[managedProviderContractStoreKey{"workspace-1", managedcredentialsbiz.ProviderOpenAI}] = managedcredentialsbiz.ProviderConfig{
		WorkspaceID: "workspace-1",
		Provider:    managedcredentialsbiz.ProviderOpenAI,
		Enabled:     true,
		APIKey:      "saved-secret",
		BaseURL:     provider.URL,
	}
	handler := newManagedProviderContractHandler(store, provider.Client())
	path := "/v1/workspaces/workspace-1/managed-model-providers/openai/models"

	for _, body := range []string{"", "{}"} {
		response := serveManagedProviderRequest(t, handler, http.MethodPost, path, body)
		if response.Code != http.StatusOK {
			t.Fatalf("body %q status = %d, want %d; response=%s", body, response.Code, http.StatusOK, response.Body.String())
		}
		var result tuttigenerated.ManagedModelProviderModelsResponse
		decodeManagedProviderResponse(t, response.Body.Bytes(), &result)
		if result.Models == nil || len(*result.Models) != 1 || (*result.Models)[0].Provider != tuttigenerated.Openai {
			t.Fatalf("models response = %#v", result)
		}
	}
	if calls := providerCalls.Load(); calls != 2 {
		t.Fatalf("provider calls = %d, want 2", calls)
	}

	for name, body := range map[string]string{
		"malformed":      `{"apiKey":`,
		"null object":    "null",
		"null base URL":  `{"baseUrl":null}`,
		"unknown field":  `{"extra":true}`,
		"trailing value": `{} {}`,
		"wrong type":     "[]",
	} {
		t.Run(name, func(t *testing.T) {
			callsBefore := providerCalls.Load()
			response := serveManagedProviderRequest(t, handler, http.MethodPost, path, body)
			if response.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want %d; body=%s", response.Code, http.StatusBadRequest, response.Body.String())
			}
			if calls := providerCalls.Load(); calls != callsBefore {
				t.Fatalf("provider calls = %d, want unchanged %d", calls, callsBefore)
			}
		})
	}
}

func newManagedProviderContractHandler(
	store *managedProviderContractStore,
	httpClient *http.Client,
) http.Handler {
	service := &managedcredentialsservice.Service{
		Store:      store,
		HTTPClient: httpClient,
		Now: func() time.Time {
			return time.Date(2026, time.July, 12, 6, 0, 0, 0, time.UTC)
		},
	}
	mux := http.NewServeMux()
	RegisterRoutes(mux, NewRoutes(DaemonAPI{ManagedCredentialsService: service}))
	return mux
}

func serveManagedProviderRequest(
	t *testing.T,
	handler http.Handler,
	method string,
	path string,
	body string,
) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func assertManagedProviderResponseContainsNoCredential(
	t *testing.T,
	body []byte,
	secret string,
) {
	t.Helper()
	if bytes.Contains(body, []byte(secret)) || bytes.Contains(body, []byte(`"apiKey"`)) {
		t.Fatalf("response exposed managed credential: %s", body)
	}
}

func assertManagedProviderOperationResponse(
	t *testing.T,
	response *httptest.ResponseRecorder,
) {
	t.Helper()
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body=%s", response.Code, http.StatusOK, response.Body.String())
	}
	var result tuttigenerated.ManagedModelProviderOperationResponse
	decodeManagedProviderResponse(t, response.Body.Bytes(), &result)
	if !result.Ok {
		t.Fatalf("operation response = %#v", result)
	}
}

func decodeManagedProviderResponse(t *testing.T, body []byte, target any) {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		t.Fatalf("decode response: %v; body=%s", err, body)
	}
}

var errManagedProviderContractNotFound = errors.New("managed provider contract test record not found")

type managedProviderContractStoreKey struct {
	workspaceID string
	provider    managedcredentialsbiz.ProviderID
}

type managedProviderContractStore struct {
	configs          map[managedProviderContractStoreKey]managedcredentialsbiz.ProviderConfig
	putProviderCalls int
}

func newManagedProviderContractStore() *managedProviderContractStore {
	return &managedProviderContractStore{
		configs: map[managedProviderContractStoreKey]managedcredentialsbiz.ProviderConfig{},
	}
}

func (s *managedProviderContractStore) DeleteManagedModelProviderConfig(
	_ context.Context,
	workspaceID string,
	provider managedcredentialsbiz.ProviderID,
) error {
	delete(s.configs, managedProviderContractStoreKey{workspaceID, provider})
	return nil
}

func (s *managedProviderContractStore) GetManagedModelProviderConfig(
	_ context.Context,
	workspaceID string,
	provider managedcredentialsbiz.ProviderID,
) (managedcredentialsbiz.ProviderConfig, error) {
	config, ok := s.configs[managedProviderContractStoreKey{workspaceID, provider}]
	if !ok {
		return managedcredentialsbiz.ProviderConfig{}, errManagedProviderContractNotFound
	}
	return config, nil
}

func (s *managedProviderContractStore) ListManagedModelProviderConfigs(
	_ context.Context,
	workspaceID string,
) ([]managedcredentialsbiz.ProviderConfig, error) {
	result := []managedcredentialsbiz.ProviderConfig{}
	for key, config := range s.configs {
		if key.workspaceID == workspaceID {
			result = append(result, config)
		}
	}
	return result, nil
}

func (s *managedProviderContractStore) PutManagedModelProviderConfig(
	_ context.Context,
	config managedcredentialsbiz.ProviderConfig,
) error {
	s.putProviderCalls++
	s.configs[managedProviderContractStoreKey{config.WorkspaceID, config.Provider}] = config
	return nil
}

func (*managedProviderContractStore) DeleteManagedModelGrant(
	context.Context,
	string,
	string,
	string,
) error {
	panic("unexpected DeleteManagedModelGrant call")
}

func (*managedProviderContractStore) GetManagedModelGrant(
	context.Context,
	string,
	string,
	string,
) (managedcredentialsbiz.Grant, error) {
	panic("unexpected GetManagedModelGrant call")
}

func (*managedProviderContractStore) PutManagedModelGrant(
	context.Context,
	managedcredentialsbiz.Grant,
) error {
	panic("unexpected PutManagedModelGrant call")
}

func (*managedProviderContractStore) RevokeManagedModelGrant(
	context.Context,
	string,
	string,
	string,
) error {
	panic("unexpected RevokeManagedModelGrant call")
}
