package agent

import "context"

// resolveSessionCWD keeps Tutti Local's existing directory allocation
// behavior while allowing fixed-assignment editions to resolve every CWD in
// the assignment's logical namespace.
func (s *Service) resolveSessionCWD(
	ctx context.Context,
	workspaceID string,
	input *string,
) (string, error) {
	if s.SessionCWDResolver != nil {
		return s.SessionCWDResolver.ResolveSessionCWD(ctx, workspaceID, value(input))
	}
	return s.resolveCwd(ctx, input)
}
