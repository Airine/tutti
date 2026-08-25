package executionbackend

import (
	"context"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxPTYIDBytes = 256

// MaxSequence is the largest execution-stream cursor that can cross the JSON
// transport boundary without losing integer precision in JavaScript clients.
const MaxSequence int64 = 9_007_199_254_740_991

// MaxPTYDimension is the largest portable PTY row/column value. Local Unix
// PTY APIs use uint16 dimensions, so every runner and service must reject
// larger values before starting or resizing a process.
const MaxPTYDimension = 65_535

type PTYSize struct {
	Cols int
	Rows int
}

func (size PTYSize) Valid() bool {
	return size.Cols > 0 && size.Cols <= MaxPTYDimension &&
		size.Rows > 0 && size.Rows <= MaxPTYDimension
}

// ValidSequence reports whether value is a positive output or gap sequence.
// Zero is reserved for the cursor before the first stream frame.
func ValidSequence(value int64) bool {
	return value > 0 && value <= MaxSequence
}

// ValidSequenceCursor reports whether value can be used as an attach or
// persisted checkpoint cursor. A cursor may be zero before any output exists.
func ValidSequenceCursor(value int64) bool {
	return value >= 0 && value <= MaxSequence
}

type PTYStartRequest struct {
	ScopeID          ScopeID
	RuntimeSessionID string
	Purpose          Purpose
	WorkingDirectory string
	ProfileID        string
	Size             PTYSize
	InitialInput     []byte
	Environment      []string
	Metadata         RequestMetadata
}

func (request PTYStartRequest) Validate() error {
	if !request.ScopeID.Valid() {
		return ErrScopeIDRequired
	}
	if strings.TrimSpace(request.RuntimeSessionID) == "" {
		return ErrRuntimeSessionIDRequired
	}
	if !request.Size.Valid() {
		return ErrPTYSizeInvalid
	}
	return nil
}

func (request PTYStartRequest) Clone() PTYStartRequest {
	request.InitialInput = append([]byte(nil), request.InitialInput...)
	request.Environment = append([]string(nil), request.Environment...)
	return request
}

type PTYStartResult struct {
	PTYID            string
	WorkingDirectory string
	ProfileID        string
	Title            string
	Stream           PTYStream
}

type PTYAttachRequest struct {
	ScopeID          ScopeID
	RuntimeSessionID string
	PTYID            string
	AfterSeq         *int64
	Metadata         RequestMetadata
}

func (request PTYAttachRequest) Validate() error {
	if !request.ScopeID.Valid() {
		return ErrScopeIDRequired
	}
	if strings.TrimSpace(request.RuntimeSessionID) == "" {
		return ErrRuntimeSessionIDRequired
	}
	if err := ValidatePTYID(request.PTYID); err != nil {
		return err
	}
	if request.AfterSeq != nil && !ValidSequenceCursor(*request.AfterSeq) {
		return ErrPTYAfterSeqInvalid
	}
	return nil
}

func (request PTYAttachRequest) Clone() PTYAttachRequest {
	if request.AfterSeq != nil {
		afterSeq := *request.AfterSeq
		request.AfterSeq = &afterSeq
	}
	return request
}

// ValidatePTYID validates the bounded transport shape of an opaque durable
// PTY identifier. Callers must preserve the exact value and must not infer
// assignment ownership from its contents; the execution host authorizes the
// ScopeID, RuntimeSessionID, and PTYID tuple independently.
func ValidatePTYID(ptyID string) error {
	if ptyID == "" {
		return ErrPTYIDRequired
	}
	if len(ptyID) > maxPTYIDBytes || !utf8.ValidString(ptyID) {
		return ErrPTYIDInvalid
	}
	for _, r := range ptyID {
		if unicode.IsControl(r) {
			return ErrPTYIDInvalid
		}
	}
	return nil
}

type PTYExit struct {
	Code    *int
	Signal  *string
	Message string
}

type PTYFrame struct {
	Seq    *int64
	Data   []byte
	Exit   *PTYExit
	GapEnd *int64
}

// PTYStream owns one attachment. Close must unblock Recv and release the
// attachment without implicitly terminating the PTY. Terminate must be
// idempotent, honor context cancellation while the transport request is in
// flight, and be safe when invoked concurrently with the single Recv reader,
// another Terminate, or Close. Close must also be idempotent and concurrency
// safe so failure cleanup cannot deadlock behind a control request.
type PTYStream interface {
	Send([]byte) error
	Recv() (PTYFrame, error)
	Resize(PTYSize) error
	Signal(Signal) error
	Terminate(context.Context) error
	Kill() error
	Close() error
}

type PTYStarter interface {
	StartPTY(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request PTYStartRequest,
	) (PTYStartResult, error)
}

type PTYAttacher interface {
	AttachPTY(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request PTYAttachRequest,
	) (PTYStream, error)
}
