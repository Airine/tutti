// Package executionbackend defines the protocol-neutral execution boundary
// shared by Tutti runtimes that launch user-controlled processes and PTYs.
//
// The package deliberately owns contracts only. Local OS execution, runner
// transports, assignment policy, and product workflows belong to their
// respective hosts.
package executionbackend

import "strings"

// ScopeID identifies the execution boundary selected by a trusted host. In an
// enterprise runtime it is the assignment ID; Local hosts may use a workspace
// scope. Backends must not accept a client-supplied scope without independently
// authorizing it.
type ScopeID string

func (id ScopeID) String() string {
	return string(id)
}

func (id ScopeID) Valid() bool {
	return strings.TrimSpace(string(id)) != ""
}

// Purpose is an opaque policy and audit hint for one execution request. It is
// not an authorization decision by itself. Concrete purpose values belong to
// the owning Agent, terminal, Git, or provider-status module rather than this
// protocol-neutral package.
type Purpose string

// RequestMetadata carries identifiers that must survive transport boundaries.
// It intentionally excludes user content and credentials.
type RequestMetadata struct {
	CorrelationID  string
	IdempotencyKey string
}

// Signal is a typed process signal understood by the execution host. Backends
// must reject signals they cannot safely support.
type Signal string

const (
	SignalInterrupt Signal = "interrupt"
	SignalTerminate Signal = "terminate"
	SignalKill      Signal = "kill"
)

// Backend is the complete process-and-PTY execution boundary. Narrow consumers
// should depend on ProcessStarter, ProcessAttacher, PTYStarter, or PTYAttacher
// instead of this aggregate whenever possible.
type Backend interface {
	ProcessStarter
	ProcessAttacher
	PTYStarter
	PTYAttacher
}
