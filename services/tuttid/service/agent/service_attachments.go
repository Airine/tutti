package agent

import (
	"context"
	"strings"
)

func (s *Service) ReadAttachment(_ context.Context, workspaceID string, agentSessionID string, attachmentID string) (PromptAttachment, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	agentSessionID = strings.TrimSpace(agentSessionID)
	attachmentID = strings.TrimSpace(attachmentID)
	if workspaceID == "" || agentSessionID == "" || attachmentID == "" {
		return PromptAttachment{}, ErrInvalidArgument
	}
	if err := s.validateWorkspaceAccess(workspaceID); err != nil {
		return PromptAttachment{}, err
	}
	if err := s.SessionAccessPolicy.validateAttachmentRead(); err != nil {
		return PromptAttachment{}, err
	}
	if !s.sessionExists(workspaceID, agentSessionID) {
		return PromptAttachment{}, ErrSessionNotFound
	}
	store := s.PromptAttachmentStore
	if strings.TrimSpace(store.RootDir) == "" {
		return PromptAttachment{}, ErrSessionNotFound
	}
	return store.ReadAttachment(workspaceID, agentSessionID, attachmentID)
}

func (s *Service) LocalAttachmentPath(ctx context.Context, workspaceID string, agentSessionID string, attachmentID string, mimeType string) (string, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	agentSessionID = strings.TrimSpace(agentSessionID)
	attachmentID = strings.TrimSpace(attachmentID)
	if workspaceID == "" || agentSessionID == "" || attachmentID == "" {
		return "", ErrInvalidArgument
	}
	if err := s.validateWorkspaceAccess(workspaceID); err != nil {
		return "", err
	}
	if err := s.SessionAccessPolicy.validateAttachmentRead(); err != nil {
		return "", err
	}
	if _, err := s.Get(ctx, workspaceID, agentSessionID); err != nil {
		return "", err
	}
	store := s.PromptAttachmentStore
	if strings.TrimSpace(store.RootDir) == "" {
		return "", ErrSessionNotFound
	}
	return store.LocalPath(workspaceID, agentSessionID, attachmentID, mimeType)
}
