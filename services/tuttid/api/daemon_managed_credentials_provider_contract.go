package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	managedcredentialsbiz "github.com/tutti-os/tutti/services/tuttid/biz/managedcredentials"
)

var errInvalidManagedProviderContract = errors.New("invalid managed provider contract")

func decodePutManagedModelProviderRequest(
	body io.Reader,
) (tuttigenerated.PutManagedModelProviderRequest, error) {
	var request tuttigenerated.PutManagedModelProviderRequest
	fields, present, err := decodeStrictGeneratedJSONObject(body, &request, false)
	if err != nil || !present {
		return tuttigenerated.PutManagedModelProviderRequest{}, errInvalidManagedProviderContract
	}
	if !requiredNonNullJSONField(fields, "enabled") ||
		!requiredNonNullJSONField(fields, "models") ||
		optionalJSONFieldIsNull(fields, "baseUrl") ||
		request.Models == nil ||
		validateGeneratedManagedModels(fields["models"], request.Models) != nil {
		return tuttigenerated.PutManagedModelProviderRequest{}, errInvalidManagedProviderContract
	}
	return request, nil
}

func decodeListManagedModelProviderModelsRequest(
	body io.Reader,
) (tuttigenerated.ListManagedModelProviderModelsRequest, error) {
	var request tuttigenerated.ListManagedModelProviderModelsRequest
	fields, present, err := decodeStrictGeneratedJSONObject(body, &request, true)
	if err != nil {
		return tuttigenerated.ListManagedModelProviderModelsRequest{}, errInvalidManagedProviderContract
	}
	if !present {
		return request, nil
	}
	if optionalJSONFieldIsNull(fields, "baseUrl") {
		return tuttigenerated.ListManagedModelProviderModelsRequest{}, errInvalidManagedProviderContract
	}
	return request, nil
}

func decodeStrictGeneratedJSONObject(
	body io.Reader,
	target any,
	allowEmpty bool,
) (map[string]json.RawMessage, bool, error) {
	if body == nil {
		if allowEmpty {
			return nil, false, nil
		}
		return nil, false, errInvalidManagedProviderContract
	}

	decoder := json.NewDecoder(body)
	var raw json.RawMessage
	if err := decoder.Decode(&raw); err != nil {
		if allowEmpty && errors.Is(err, io.EOF) {
			return nil, false, nil
		}
		return nil, false, err
	}
	if err := requireJSONEOF(decoder); err != nil {
		return nil, false, err
	}

	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, false, errInvalidManagedProviderContract
	}

	strictDecoder := json.NewDecoder(bytes.NewReader(raw))
	strictDecoder.DisallowUnknownFields()
	if err := strictDecoder.Decode(target); err != nil {
		return nil, false, err
	}
	return fields, true, nil
}

func requireJSONEOF(decoder *json.Decoder) error {
	var trailing json.RawMessage
	if err := decoder.Decode(&trailing); errors.Is(err, io.EOF) {
		return nil
	} else if err != nil {
		return err
	}
	return errInvalidManagedProviderContract
}

func requiredNonNullJSONField(
	fields map[string]json.RawMessage,
	name string,
) bool {
	value, ok := fields[name]
	return ok && !jsonRawMessageIsNull(value)
}

func optionalJSONFieldIsNull(
	fields map[string]json.RawMessage,
	name string,
) bool {
	value, ok := fields[name]
	return ok && jsonRawMessageIsNull(value)
}

func jsonRawMessageIsNull(value json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(value), []byte("null"))
}

func validateGeneratedManagedModels(
	raw json.RawMessage,
	models []tuttigenerated.ManagedModel,
) error {
	var fieldsByModel []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fieldsByModel); err != nil || fieldsByModel == nil {
		return errInvalidManagedProviderContract
	}
	if len(fieldsByModel) != len(models) {
		return errInvalidManagedProviderContract
	}
	for index, fields := range fieldsByModel {
		if !requiredNonNullJSONField(fields, "id") ||
			!requiredNonNullJSONField(fields, "name") ||
			!requiredNonNullJSONField(fields, "provider") ||
			!models[index].Provider.Valid() {
			return errInvalidManagedProviderContract
		}
	}
	return nil
}

func managedProviderInputModels(
	models []tuttigenerated.ManagedModel,
) []managedcredentialsbiz.Model {
	result := make([]managedcredentialsbiz.Model, 0, len(models))
	for _, model := range models {
		result = append(result, managedcredentialsbiz.Model{
			ID:       model.Id,
			Name:     model.Name,
			Provider: managedcredentialsbiz.ProviderID(model.Provider),
		})
	}
	return result
}

func generatedManagedProviderListResponse(
	providers []managedcredentialsbiz.PublicProviderConfig,
) (tuttigenerated.ManagedModelProviderListResponse, error) {
	result := tuttigenerated.ManagedModelProviderListResponse{
		Providers: make([]tuttigenerated.ManagedModelProviderConfig, 0, len(providers)),
	}
	for _, provider := range providers {
		mapped, err := generatedManagedProviderConfig(provider)
		if err != nil {
			return tuttigenerated.ManagedModelProviderListResponse{}, err
		}
		result.Providers = append(result.Providers, mapped)
	}
	return result, nil
}

func generatedManagedProviderResponse(
	provider managedcredentialsbiz.PublicProviderConfig,
) (tuttigenerated.ManagedModelProviderResponse, error) {
	mapped, err := generatedManagedProviderConfig(provider)
	if err != nil {
		return tuttigenerated.ManagedModelProviderResponse{}, err
	}
	return tuttigenerated.ManagedModelProviderResponse{Provider: mapped}, nil
}

func generatedManagedProviderModelsResponse(
	models []managedcredentialsbiz.Model,
) (tuttigenerated.ManagedModelProviderModelsResponse, error) {
	if models == nil {
		return tuttigenerated.ManagedModelProviderModelsResponse{Models: nil}, nil
	}
	mapped, err := generatedManagedModels(models)
	if err != nil {
		return tuttigenerated.ManagedModelProviderModelsResponse{}, err
	}
	return tuttigenerated.ManagedModelProviderModelsResponse{Models: &mapped}, nil
}

func generatedManagedProviderConfig(
	provider managedcredentialsbiz.PublicProviderConfig,
) (tuttigenerated.ManagedModelProviderConfig, error) {
	providerID := tuttigenerated.ManagedModelProviderID(provider.Provider)
	if !providerID.Valid() {
		return tuttigenerated.ManagedModelProviderConfig{}, errInvalidManagedProviderContract
	}
	models, err := generatedManagedModels(provider.Models)
	if err != nil {
		return tuttigenerated.ManagedModelProviderConfig{}, err
	}
	return tuttigenerated.ManagedModelProviderConfig{
		ApiKey:      nil,
		BaseUrl:     optionalManagedProviderString(provider.BaseURL),
		Enabled:     provider.Enabled,
		HasApiKey:   provider.HasAPIKey,
		Models:      models,
		Provider:    providerID,
		UpdatedAt:   provider.UpdatedAt,
		WorkspaceId: provider.WorkspaceID,
	}, nil
}

func generatedManagedModels(
	models []managedcredentialsbiz.Model,
) ([]tuttigenerated.ManagedModel, error) {
	result := make([]tuttigenerated.ManagedModel, 0, len(models))
	for _, model := range models {
		provider := tuttigenerated.ManagedModelProviderID(model.Provider)
		if !provider.Valid() {
			return nil, errInvalidManagedProviderContract
		}
		result = append(result, tuttigenerated.ManagedModel{
			Id:       model.ID,
			Name:     model.Name,
			Provider: provider,
		})
	}
	return result, nil
}

func optionalManagedProviderString(value string) *string {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil
	}
	return &value
}
