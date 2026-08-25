package agent

import (
	"strings"

	agentsessionstore "github.com/tutti-os/tutti/packages/agent/daemon/activity"
	agentactivitybiz "github.com/tutti-os/tutti/services/tuttid/biz/agentactivity"
)

func activityMessageUpdates(updates []agentsessionstore.WorkspaceAgentSessionMessageUpdate) []agentactivitybiz.MessageUpdate {
	if len(updates) == 0 {
		return nil
	}
	out := make([]agentactivitybiz.MessageUpdate, 0, len(updates))
	for _, update := range updates {
		out = append(out, agentactivitybiz.MessageUpdate{
			MessageID:         strings.TrimSpace(update.MessageID),
			TurnID:            strings.TrimSpace(update.TurnID),
			Role:              strings.TrimSpace(update.Role),
			Kind:              strings.TrimSpace(update.Kind),
			Status:            strings.TrimSpace(update.Status),
			ContentDelta:      update.ContentDelta,
			Payload:           update.Payload,
			OccurredAtUnixMS:  update.OccurredAtUnixMS,
			StartedAtUnixMS:   update.StartedAtUnixMS,
			CompletedAtUnixMS: update.CompletedAtUnixMS,
		})
	}
	return out
}

func activityMessagesEventPayload(messages []agentactivitybiz.Message) []map[string]any {
	if len(messages) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(messages))
	for _, message := range messages {
		item := map[string]any{
			"agentSessionId":   strings.TrimSpace(message.AgentSessionID),
			"id":               message.ID,
			"kind":             strings.TrimSpace(message.Kind),
			"messageId":        strings.TrimSpace(message.MessageID),
			"occurredAtUnixMs": message.OccurredAtUnixMS,
			"payload":          clonePayload(message.Payload),
			"role":             strings.TrimSpace(message.Role),
			"turnId":           strings.TrimSpace(message.TurnID),
			"version":          message.Version,
		}
		if status := strings.TrimSpace(message.Status); status != "" {
			item["status"] = status
		}
		if message.StartedAtUnixMS > 0 {
			item["startedAtUnixMs"] = message.StartedAtUnixMS
		}
		if message.CompletedAtUnixMS > 0 {
			item["completedAtUnixMs"] = message.CompletedAtUnixMS
		}
		if message.CreatedAtUnixMS > 0 {
			item["createdAtUnixMs"] = message.CreatedAtUnixMS
		}
		if message.UpdatedAtUnixMS > 0 {
			item["updatedAtUnixMs"] = message.UpdatedAtUnixMS
		}
		out = append(out, item)
	}
	return out
}
