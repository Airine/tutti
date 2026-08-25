package agent

import (
	"context"
	"reflect"
	"strings"
	"time"

	agentsessionstore "github.com/tutti-os/tutti/packages/agent/daemon/activity"
)

func (s *Service) Subscribe(ctx context.Context, input StreamInput) (EventStream, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	agentSessionID := strings.TrimSpace(input.AgentSessionID)
	if workspaceID == "" || agentSessionID == "" {
		return EventStream{}, ErrInvalidArgument
	}
	if _, err := s.ensureRuntimeSession(ctx, workspaceID, agentSessionID); err != nil {
		return EventStream{}, err
	}
	events, unsubscribe, ok := s.controller().Subscribe(workspaceID, agentSessionID)
	if !ok {
		return EventStream{}, ErrSessionNotFound
	}
	return EventStream{
		Events:      s.serviceStreamEvents(ctx, events),
		Unsubscribe: unsubscribe,
	}, nil
}

func (s *Service) serviceStreamEvents(ctx context.Context, events <-chan RuntimeStreamEvent) <-chan StreamEvent {
	out := make(chan StreamEvent)
	go func() {
		defer close(out)
		seq := int64(0)
		for event := range events {
			projected, err := s.projectRuntimeStreamEvent(ctx, event)
			if err != nil {
				// The stream has no error frame. Closing is the fail-closed outcome;
				// callers reconcile through the REST session read and reconnect.
				return
			}
			event = projected
			seq++
			select {
			case out <- StreamEvent{
				OccurredAt: occurredAtForStreamEvent(event),
				Payload: map[string]any{
					"data":      event.Data,
					"eventType": strings.TrimSpace(event.EventType),
				},
				Seq:  seq,
				Type: strings.TrimSpace(event.EventType),
			}:
			case <-ctx.Done():
				return
			}
		}
	}()
	return out
}

func (s *Service) projectRuntimeStreamEvent(
	ctx context.Context,
	event RuntimeStreamEvent,
) (RuntimeStreamEvent, error) {
	if !s.sessionPolicyProjectionEnabled() {
		return event, nil
	}
	switch data := event.Data.(type) {
	case agentsessionstore.WorkspaceAgentStatePatch:
		projected, err := s.projectStreamStatePatch(ctx, data)
		if err != nil {
			return RuntimeStreamEvent{}, err
		}
		event.Data = projected
	case *agentsessionstore.WorkspaceAgentStatePatch:
		if data == nil {
			return event, nil
		}
		projected, err := s.projectStreamStatePatch(ctx, *data)
		if err != nil {
			return RuntimeStreamEvent{}, err
		}
		event.Data = &projected
	}
	return event, nil
}

func occurredAtForStreamEvent(event RuntimeStreamEvent) time.Time {
	for _, fieldName := range []string{"OccurredAtUnixMS", "UpdatedAtUnixMS", "CreatedAtUnixMS"} {
		if timestamp := int64Field(event.Data, fieldName); timestamp > 0 {
			return time.Unix(0, timestamp*int64(time.Millisecond)).UTC()
		}
	}
	return time.Now().UTC()
}

func int64Field(value any, fieldName string) int64 {
	if value == nil {
		return 0
	}
	reflected := reflect.ValueOf(value)
	for reflected.Kind() == reflect.Pointer {
		if reflected.IsNil() {
			return 0
		}
		reflected = reflected.Elem()
	}
	if reflected.Kind() != reflect.Struct {
		return 0
	}
	field := reflected.FieldByName(fieldName)
	if !field.IsValid() {
		return 0
	}
	switch field.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return field.Int()
	default:
		return 0
	}
}
