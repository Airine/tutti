package executionbackend

import (
	"context"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxProcessIDBytes = 256

// Command specifies an executable without invoking a shell. WorkingDirectory
// is a backend-scoped logical path; it must never be interpreted as permission
// to select an arbitrary host path. Environment is explicit and must not be
// silently combined with the backend host environment.
type Command struct {
	Executable       string
	Arguments        []string
	WorkingDirectory string
	Environment      []string
}

// ProcessStartRequest launches one durable process within ScopeID. Attributes
// are non-authoritative, bounded metadata for a purpose-specific adapter; they
// must not carry credentials or replace backend policy.
type ProcessStartRequest struct {
	ScopeID          ScopeID
	RuntimeSessionID string
	Purpose          Purpose
	Command          Command
	Metadata         RequestMetadata
	Attributes       map[string]string
}

func (request ProcessStartRequest) Validate() error {
	if !request.ScopeID.Valid() {
		return ErrScopeIDRequired
	}
	if strings.TrimSpace(request.RuntimeSessionID) == "" {
		return ErrRuntimeSessionIDRequired
	}
	if strings.TrimSpace(request.Command.Executable) == "" {
		return ErrExecutableRequired
	}
	return nil
}

func (request ProcessStartRequest) Clone() ProcessStartRequest {
	request.Command.Arguments = append([]string(nil), request.Command.Arguments...)
	request.Command.Environment = append([]string(nil), request.Command.Environment...)
	if request.Attributes != nil {
		attributes := make(map[string]string, len(request.Attributes))
		for key, value := range request.Attributes {
			attributes[key] = value
		}
		request.Attributes = attributes
	}
	return request
}

// ProcessStartResult returns the exact opaque identifier assigned by the
// execution host together with the first attachment. ProcessID is private
// daemon-to-runner recovery state; it is not an authorization token and must
// not be projected to an untrusted client.
type ProcessStartResult struct {
	ProcessID string        `json:"-"`
	Stream    ProcessStream `json:"-"`
}

type ProcessAttachRequest struct {
	ScopeID          ScopeID
	RuntimeSessionID string
	ProcessID        string
	AfterSeq         *int64
	Metadata         RequestMetadata
}

func (request ProcessAttachRequest) Validate() error {
	if !request.ScopeID.Valid() {
		return ErrScopeIDRequired
	}
	if strings.TrimSpace(request.RuntimeSessionID) == "" {
		return ErrRuntimeSessionIDRequired
	}
	if err := ValidateProcessID(request.ProcessID); err != nil {
		return err
	}
	if request.AfterSeq != nil && !ValidSequenceCursor(*request.AfterSeq) {
		return ErrProcessAfterSeqInvalid
	}
	return nil
}

func (request ProcessAttachRequest) Clone() ProcessAttachRequest {
	if request.AfterSeq != nil {
		afterSeq := *request.AfterSeq
		request.AfterSeq = &afterSeq
	}
	return request
}

// ValidateProcessID validates the bounded transport shape of an opaque
// durable process identifier. Its exact value is preserved: callers must not
// trim, parse, or infer scope ownership from it. The execution host must
// authorize the complete ScopeID, RuntimeSessionID, and ProcessID tuple.
func ValidateProcessID(processID string) error {
	if processID == "" {
		return ErrProcessIDRequired
	}
	if len(processID) > maxProcessIDBytes || !utf8.ValidString(processID) {
		return ErrProcessIDInvalid
	}
	for _, r := range processID {
		if unicode.IsControl(r) {
			return ErrProcessIDInvalid
		}
	}
	return nil
}

// ProcessFrame carries one ordered output or lifecycle observation. Seq is
// supplied by durable/attachable backends; compatibility transports may leave
// it nil. ExitCode is the only proof that the process has exited normally.
type ProcessFrame struct {
	Seq      *int64
	Stdout   []byte
	Stderr   []byte
	ExitCode *int
	Message  string
}

// ProcessStream is the live bidirectional handle for a started or attached
// process. Close releases the attachment; process lifetime is controlled by
// CloseInput, Signal, Terminate, Kill, or cancellation of the lifetime context
// supplied to ProcessStarter. Every in-flight input/control method must honor
// context cancellation and be safe with the stream's single Recv reader and
// Close. Close must promptly unblock Recv, return without waiting for process
// exit, and be idempotent and concurrency safe.
type ProcessStream interface {
	Send(context.Context, []byte) error
	Recv() (ProcessFrame, error)
	CloseInput(context.Context) error
	Signal(context.Context, Signal) error
	Terminate(context.Context) error
	Kill(context.Context) error
	Close() error
}

// ProcessStarter separates startup negotiation from process lifetime. The
// start context owns only negotiation. A successful implementation must bind
// the remote process to lifetimeCtx and reap it when lifetimeCtx is canceled.
// A returned error is not authoritative proof that no process was created: a
// remote implementation may have lost the start acknowledgement. Durable
// callers must therefore preserve a pre-start reservation after any invocation
// unless a separate typed contract supplies authoritative not-started proof.
type ProcessStarter interface {
	StartProcess(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request ProcessStartRequest,
	) (ProcessStartResult, error)
}

// ProcessAttacher creates another attachment to a durable process. The
// attachment lifetime is owned by lifetimeCtx, not by the process itself.
type ProcessAttacher interface {
	AttachProcess(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request ProcessAttachRequest,
	) (ProcessStream, error)
}

// ProcessSettleRequest identifies one durable process generation that a
// replacement owner must seal before discarding its recovery record. A nil
// ExpectedProcessID represents a pre-start reservation whose start
// acknowledgement was never committed. A non-nil value must preserve the
// exact opaque process identifier from the durable record.
type ProcessSettleRequest struct {
	ScopeID           ScopeID
	RuntimeSessionID  string
	ExpectedProcessID *string
	Metadata          RequestMetadata
}

func (request ProcessSettleRequest) Validate() error {
	if !request.ScopeID.Valid() {
		return ErrScopeIDRequired
	}
	if strings.TrimSpace(request.RuntimeSessionID) == "" {
		return ErrRuntimeSessionIDRequired
	}
	if request.ExpectedProcessID != nil {
		if err := ValidateProcessID(*request.ExpectedProcessID); err != nil {
			return err
		}
	}
	return nil
}

func (request ProcessSettleRequest) Clone() ProcessSettleRequest {
	if request.ExpectedProcessID != nil {
		processID := *request.ExpectedProcessID
		request.ExpectedProcessID = &processID
	}
	return request
}

// ProcessSettleResult is an authoritative runner acknowledgement. Sealed is
// true only after the runner has fenced this runtime-session generation,
// reaped any process it owned, and made every earlier or delayed start for the
// same generation unable to create a process after the acknowledgement's
// linearization point. The identity fields echo the request exactly so the
// host can reject a response for another generation.
type ProcessSettleResult struct {
	ScopeID           ScopeID
	RuntimeSessionID  string
	ExpectedProcessID *string
	Sealed            bool
}

func (result ProcessSettleResult) Validate() error {
	if err := (ProcessSettleRequest{
		ScopeID:           result.ScopeID,
		RuntimeSessionID:  result.RuntimeSessionID,
		ExpectedProcessID: result.ExpectedProcessID,
	}).Validate(); err != nil {
		return err
	}
	if !result.Sealed {
		return ErrProcessSettleNotSealed
	}
	return nil
}

func (result ProcessSettleResult) Clone() ProcessSettleResult {
	if result.ExpectedProcessID != nil {
		processID := *result.ExpectedProcessID
		result.ExpectedProcessID = &processID
	}
	return result
}

// ProcessSettler is an optional recovery capability, not part of Backend.
// Implementations must make generation fencing, lookup, and process reaping
// one atomic runner-side operation. A point-in-time lookup, accepted signal,
// EOF, failed attach, or expired-looking lease is not a sealed result. The
// implementation must honor context cancellation and deadlines directly; a
// caller must not emulate cancellation by abandoning a blocked settlement RPC
// in a background goroutine because that can outlive startup quarantine.
type ProcessSettler interface {
	SettleProcess(context.Context, ProcessSettleRequest) (ProcessSettleResult, error)
}
