package agent

import (
	"errors"
	"strings"
)

var ErrFixedAssignmentSessionWorkspaceRequired = errors.New("fixed assignment agent workspace id is required")

// FixedAssignmentSessionAccessPolicy confines every Agent session data access
// to the one workspace whose ID is issued by the assignment control plane.
// A nil Service.SessionAccessPolicy preserves Local behavior.
type FixedAssignmentSessionAccessPolicy struct {
	workspaceID string
}

func NewFixedAssignmentSessionAccessPolicy(workspaceID string) (*FixedAssignmentSessionAccessPolicy, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" || strings.ContainsRune(workspaceID, '\x00') {
		return nil, ErrFixedAssignmentSessionWorkspaceRequired
	}
	return &FixedAssignmentSessionAccessPolicy{workspaceID: workspaceID}, nil
}

func (p *FixedAssignmentSessionAccessPolicy) validateWorkspace(workspaceID string) error {
	if p == nil {
		return nil
	}
	if strings.TrimSpace(workspaceID) != p.workspaceID {
		// Do not reveal whether a foreign workspace or any of its sessions exist
		// in a restored, stale, or otherwise contaminated backing store.
		return ErrSessionNotFound
	}
	return nil
}

func (p *FixedAssignmentSessionAccessPolicy) validateAttachmentRead() error {
	if p == nil {
		return nil
	}
	// Fixed-assignment V1 has no remote asset contract. Reject before looking
	// up a session or touching daemon-local attachment state.
	return deniedAgentSessionFeature(AgentSessionFeatureImageInput)
}

func (s *Service) validateWorkspaceAccess(workspaceID string) error {
	if s == nil {
		return ErrSessionNotFound
	}
	s.configureActivitySessionPolicyProjection()
	return s.SessionAccessPolicy.validateWorkspace(workspaceID)
}
