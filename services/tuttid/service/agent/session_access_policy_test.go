package agent

import (
	"context"
	"encoding/base64"
	"errors"
	"testing"

	agentactivitybiz "github.com/tutti-os/tutti/services/tuttid/biz/agentactivity"
)

func TestFixedAssignmentSessionAccessPolicyRejectsForeignDataAccessBeforeStoreCalls(t *testing.T) {
	policy, err := NewFixedAssignmentSessionAccessPolicy("assignment-1")
	if err != nil {
		t.Fatalf("NewFixedAssignmentSessionAccessPolicy() error = %v", err)
	}
	store := &recordingSessionAccessStore{
		sessions: map[string]PersistedSession{
			"assignment-foreign:foreign-session": {
				ID:          "foreign-session",
				WorkspaceID: "assignment-foreign",
				Provider:    "codex",
				Title:       "foreign title",
			},
		},
	}
	service := &Service{
		Runtime:             newFakeRuntime(),
		SessionReader:       store,
		MessageReader:       store,
		SessionAccessPolicy: policy,
	}
	ctx := context.Background()

	tests := []struct {
		name string
		call func() error
	}{
		{name: "list sessions", call: func() error {
			_, err := service.List(ctx, "assignment-foreign")
			return err
		}},
		{name: "get session", call: func() error {
			_, err := service.Get(ctx, "assignment-foreign", "foreign-session")
			return err
		}},
		{name: "list messages", call: func() error {
			_, err := service.ListMessages(ctx, "assignment-foreign", "foreign-session", ListMessagesInput{})
			return err
		}},
		{name: "list generated files", call: func() error {
			_, err := service.ListGeneratedFiles(ctx, "assignment-foreign", ListGeneratedFilesInput{})
			return err
		}},
		{name: "read attachment", call: func() error {
			_, err := service.ReadAttachment(ctx, "assignment-foreign", "foreign-session", "attachment-1")
			return err
		}},
		{name: "resolve local attachment path", call: func() error {
			_, err := service.LocalAttachmentPath(ctx, "assignment-foreign", "foreign-session", "attachment-1", "image/png")
			return err
		}},
		{name: "delete session", call: func() error {
			_, err := service.Delete(ctx, "assignment-foreign", "foreign-session")
			return err
		}},
		{name: "clear sessions", call: func() error {
			_, err := service.Clear(ctx, "assignment-foreign")
			return err
		}},
		{name: "pin session", call: func() error {
			_, err := service.UpdatePin(ctx, "assignment-foreign", "foreign-session", true)
			return err
		}},
		{name: "update title", call: func() error {
			_, err := service.UpdateTitle(ctx, "assignment-foreign", "foreign-session", "changed")
			return err
		}},
		{name: "list session sections", call: func() error {
			_, err := service.ListSessionSections(ctx, "assignment-foreign", ListSessionSectionsInput{LimitPerSection: 1})
			return err
		}},
		{name: "list session section page", call: func() error {
			_, err := service.ListSessionSectionPage(ctx, "assignment-foreign", ListSessionSectionPageInput{
				SectionKey: sessionSectionKeyConversations,
				Limit:      1,
			})
			return err
		}},
		{name: "count session section", call: func() error {
			_, err := service.CountSessionSection(ctx, "assignment-foreign", CountSessionSectionInput{
				SectionKey: sessionSectionKeyConversations,
			})
			return err
		}},
		{name: "delete session section", call: func() error {
			_, err := service.DeleteSessionSection(ctx, "assignment-foreign", DeleteSessionSectionInput{
				SectionKey: sessionSectionKeyConversations,
			})
			return err
		}},
		{name: "list pinned sessions", call: func() error {
			_, err := service.ListPinnedSessionPage(ctx, "assignment-foreign", ListPinnedSessionPageInput{Limit: 1})
			return err
		}},
		{name: "wait", call: func() error {
			_, err := service.Wait(ctx, WaitInput{
				WorkspaceID:    "assignment-foreign",
				AgentSessionID: "foreign-session",
				SkipMessages:   true,
			})
			return err
		}},
		{name: "composer options", call: func() error {
			_, err := service.GetComposerOptions(ctx, ComposerOptionsInput{
				WorkspaceID: "assignment-foreign",
				Provider:    "codex",
			})
			return err
		}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			store.calls = 0
			if err := test.call(); !errors.Is(err, ErrSessionNotFound) {
				t.Fatalf("error = %v, want ErrSessionNotFound", err)
			}
			if store.calls != 0 {
				t.Fatalf("backing store calls = %d, want 0", store.calls)
			}
			foreign := store.sessions["assignment-foreign:foreign-session"]
			if foreign.Title != "foreign title" || foreign.PinnedAtUnixMS != 0 {
				t.Fatalf("foreign row was mutated: %#v", foreign)
			}
		})
	}
}

func TestFixedAssignmentSessionAccessPolicyAllowsAssignmentDataAccess(t *testing.T) {
	policy, err := NewFixedAssignmentSessionAccessPolicy("assignment-1")
	if err != nil {
		t.Fatalf("NewFixedAssignmentSessionAccessPolicy() error = %v", err)
	}
	store := &recordingSessionAccessStore{sessions: map[string]PersistedSession{
		"assignment-1:session-1": {
			ID:          "session-1",
			WorkspaceID: "assignment-1",
			Provider:    "codex",
			Title:       "assignment session",
		},
	}}
	service := &Service{
		Runtime:             newFakeRuntime(),
		SessionReader:       store,
		MessageReader:       store,
		SessionAccessPolicy: policy,
	}

	session, err := service.Get(context.Background(), " assignment-1 ", "session-1")
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	if session.ID != "session-1" || session.Title == nil || *session.Title != "assignment session" {
		t.Fatalf("Get() session = %#v", session)
	}
	updated, err := service.UpdatePin(context.Background(), "assignment-1", "session-1", true)
	if err != nil {
		t.Fatalf("UpdatePin() error = %v", err)
	}
	if updated.PinnedAtUnixMS == 0 || store.calls == 0 {
		t.Fatalf("UpdatePin() session = %#v, store calls = %d", updated, store.calls)
	}
}

func TestFixedAssignmentSessionAccessPolicyDisablesAttachmentReadsBeforeSessionLookup(t *testing.T) {
	policy, err := NewFixedAssignmentSessionAccessPolicy("assignment-1")
	if err != nil {
		t.Fatalf("NewFixedAssignmentSessionAccessPolicy() error = %v", err)
	}
	store := &recordingSessionAccessStore{sessions: map[string]PersistedSession{
		"assignment-1:session-1": {
			ID:          "session-1",
			WorkspaceID: "assignment-1",
			Provider:    "codex",
		},
	}}
	attachmentStore := PromptAttachmentStore{RootDir: t.TempDir()}
	persisted, err := attachmentStore.PersistRequestContent("assignment-1", "session-1", []PromptContentBlock{{
		Type:     "image",
		MimeType: "image/png",
		Data:     base64.StdEncoding.EncodeToString([]byte("trusted-zone-bytes")),
	}})
	if err != nil {
		t.Fatalf("PersistRequestContent() error = %v", err)
	}
	attachmentID := persisted[0].AttachmentID
	service := &Service{
		Runtime:               newFakeRuntime(),
		SessionReader:         store,
		SessionAccessPolicy:   policy,
		PromptAttachmentStore: attachmentStore,
	}

	if _, err := service.ReadAttachment(context.Background(), "assignment-1", "session-1", attachmentID); !errors.Is(err, ErrAgentSessionFeatureDenied) {
		t.Fatalf("ReadAttachment() error = %v, want ErrAgentSessionFeatureDenied", err)
	}
	if _, err := service.LocalAttachmentPath(context.Background(), "assignment-1", "session-1", attachmentID, "image/png"); !errors.Is(err, ErrAgentSessionFeatureDenied) {
		t.Fatalf("LocalAttachmentPath() error = %v, want ErrAgentSessionFeatureDenied", err)
	}
	if store.calls != 0 {
		t.Fatalf("attachment denial touched session store %d times, want 0", store.calls)
	}
	if attachment, err := attachmentStore.ReadAttachment("assignment-1", "session-1", attachmentID); err != nil || attachment.Data == "" {
		t.Fatalf("attachment fixture was not readable directly: attachment=%#v error=%v", attachment, err)
	}
}

func TestFixedAssignmentSessionAccessPolicyValidatesConfiguration(t *testing.T) {
	for _, workspaceID := range []string{"", "  ", "assignment\x00-1"} {
		if _, err := NewFixedAssignmentSessionAccessPolicy(workspaceID); !errors.Is(err, ErrFixedAssignmentSessionWorkspaceRequired) {
			t.Fatalf("NewFixedAssignmentSessionAccessPolicy(%q) error = %v", workspaceID, err)
		}
	}
}

type recordingSessionAccessStore struct {
	calls    int
	sessions map[string]PersistedSession
}

func (s *recordingSessionAccessStore) touch() {
	s.calls++
}

func (s *recordingSessionAccessStore) GetSession(workspaceID string, agentSessionID string) (PersistedSession, bool) {
	s.touch()
	session, ok := s.sessions[workspaceID+":"+agentSessionID]
	return session, ok
}

func (s *recordingSessionAccessStore) ListSessions(workspaceID string) ([]PersistedSession, bool) {
	s.touch()
	result := make([]PersistedSession, 0)
	for _, session := range s.sessions {
		if session.WorkspaceID == workspaceID {
			result = append(result, session)
		}
	}
	return result, len(result) > 0
}

func (s *recordingSessionAccessStore) ListSessionMessages(input agentactivitybiz.ListSessionMessagesInput) (SessionMessagesPage, bool) {
	s.touch()
	return SessionMessagesPage{AgentSessionID: input.AgentSessionID}, true
}

func (s *recordingSessionAccessStore) ListWorkspaceGeneratedFiles(input agentactivitybiz.ListWorkspaceGeneratedFilesInput) (GeneratedFileList, bool) {
	s.touch()
	return GeneratedFileList{WorkspaceID: input.WorkspaceID}, true
}

func (s *recordingSessionAccessStore) DeleteSession(_ context.Context, workspaceID string, agentSessionID string) (bool, error) {
	s.touch()
	key := workspaceID + ":" + agentSessionID
	if _, ok := s.sessions[key]; !ok {
		return false, nil
	}
	delete(s.sessions, key)
	return true, nil
}

func (s *recordingSessionAccessStore) ClearSessions(_ context.Context, workspaceID string) (ClearSessionsResult, error) {
	s.touch()
	for key, session := range s.sessions {
		if session.WorkspaceID == workspaceID {
			delete(s.sessions, key)
		}
	}
	return ClearSessionsResult{}, nil
}

func (s *recordingSessionAccessStore) UpdateSessionPinned(_ context.Context, workspaceID string, agentSessionID string, pinned bool) (PersistedSession, bool, error) {
	s.touch()
	key := workspaceID + ":" + agentSessionID
	session, ok := s.sessions[key]
	if ok && pinned {
		session.PinnedAtUnixMS = 1
		s.sessions[key] = session
	}
	return session, ok, nil
}

func (s *recordingSessionAccessStore) UpdateSessionTitle(_ context.Context, workspaceID string, agentSessionID string, title string) (PersistedSession, bool, error) {
	s.touch()
	key := workspaceID + ":" + agentSessionID
	session, ok := s.sessions[key]
	if ok {
		session.Title = title
		s.sessions[key] = session
	}
	return session, ok, nil
}

func (s *recordingSessionAccessStore) ListSessionSection(_ context.Context, input agentactivitybiz.ListSessionSectionInput) (agentactivitybiz.SessionSectionPage, bool) {
	s.touch()
	return agentactivitybiz.SessionSectionPage{WorkspaceID: input.WorkspaceID, SectionKey: input.SectionKey}, true
}

func (s *recordingSessionAccessStore) CountSessionSection(_ context.Context, input agentactivitybiz.CountSessionSectionInput) (agentactivitybiz.SessionSectionCount, bool) {
	s.touch()
	return agentactivitybiz.SessionSectionCount{WorkspaceID: input.WorkspaceID, SectionKey: input.SectionKey}, true
}

func (s *recordingSessionAccessStore) DeleteSessionSection(_ context.Context, input agentactivitybiz.DeleteSessionSectionInput) (agentactivitybiz.DeleteSessionSectionResult, bool) {
	s.touch()
	return agentactivitybiz.DeleteSessionSectionResult{WorkspaceID: input.WorkspaceID, SectionKey: input.SectionKey}, true
}
