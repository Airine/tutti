package agent

import (
	"context"
	"strings"
)

func (s *Service) SubmitInteractive(
	ctx context.Context,
	workspaceID string,
	agentSessionID string,
	requestID string,
	input SubmitInteractiveInput,
) (Session, error) {
	ensured, err := s.ensureRuntimeSessionResult(ctx, workspaceID, agentSessionID)
	if err != nil {
		return Session{}, err
	}
	if ensured.StaleTurnReconciled {
		return s.get(ctx, workspaceID, agentSessionID, false)
	}
	if err := s.controller().SubmitInteractive(ctx, RuntimeSubmitInteractiveInput{
		WorkspaceID:    workspaceID,
		AgentSessionID: agentSessionID,
		RequestID:      requestID,
		Action:         optionalInputString(input.Action),
		OptionID:       optionalInputString(input.OptionID),
		Payload:        input.Payload,
	}); err != nil {
		if isStaleInteractiveRequestError(err) {
			reconciled, recErr := s.reconcilePersistedStaleTurn(ctx, workspaceID, agentSessionID)
			if recErr != nil {
				return Session{}, recErr
			}
			if reconciled {
				return s.get(ctx, workspaceID, agentSessionID, false)
			}
		}
		return Session{}, normalizeRuntimeError(err)
	}
	return s.Get(ctx, workspaceID, agentSessionID)
}

func optionalInputString(input *string) string {
	if input == nil {
		return ""
	}
	return strings.TrimSpace(*input)
}
