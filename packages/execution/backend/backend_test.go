package executionbackend

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

func TestProcessStartRequestValidate(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		request ProcessStartRequest
		wantErr error
	}{
		{name: "valid", request: ProcessStartRequest{
			ScopeID: "scope-1", RuntimeSessionID: "session-1",
			Command: Command{Executable: "agent"},
		}},
		{name: "scope", request: ProcessStartRequest{
			RuntimeSessionID: "session-1", Command: Command{Executable: "agent"},
		}, wantErr: ErrScopeIDRequired},
		{name: "session", request: ProcessStartRequest{
			ScopeID: "scope-1", Command: Command{Executable: "agent"},
		}, wantErr: ErrRuntimeSessionIDRequired},
		{name: "command", request: ProcessStartRequest{
			ScopeID: "scope-1", RuntimeSessionID: "session-1",
		}, wantErr: ErrExecutableRequired},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := test.request.Validate()
			if !errors.Is(err, test.wantErr) {
				t.Fatalf("Validate() error = %v, want %v", err, test.wantErr)
			}
		})
	}
}

func TestProcessStartRequestCloneDoesNotShareMutableInput(t *testing.T) {
	t.Parallel()

	request := ProcessStartRequest{
		Command: Command{
			Arguments:   []string{"app-server"},
			Environment: []string{"TOKEN=short-lived"},
		},
		Attributes: map[string]string{"provider": "codex"},
	}
	clone := request.Clone()
	clone.Command.Arguments[0] = "mutated"
	clone.Command.Environment[0] = "MUTATED=1"
	clone.Attributes["provider"] = "mutated"

	if !reflect.DeepEqual(request.Command.Arguments, []string{"app-server"}) ||
		!reflect.DeepEqual(request.Command.Environment, []string{"TOKEN=short-lived"}) ||
		request.Attributes["provider"] != "codex" {
		t.Fatalf("Clone() shared mutable input: %#v", request)
	}
}

func TestProcessAttachRequestValidateAndClone(t *testing.T) {
	t.Parallel()
	if err := ValidateProcessID(strings.Repeat("a", maxProcessIDBytes)); err != nil {
		t.Fatalf("ValidateProcessID(max bytes) error = %v", err)
	}

	afterSeq := int64(42)
	request := ProcessAttachRequest{
		ScopeID:          "scope-1",
		RuntimeSessionID: "launch-1",
		ProcessID:        " opaque/process:42 ",
		AfterSeq:         &afterSeq,
	}
	if err := request.Validate(); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}
	clone := request.Clone()
	*clone.AfterSeq = 99
	if *request.AfterSeq != 42 {
		t.Fatalf("Clone() shared AfterSeq: %d", *request.AfterSeq)
	}

	negativeSeq := int64(-1)
	aboveSafeIntegerSeq := MaxSequence + 1
	tests := []struct {
		name    string
		request ProcessAttachRequest
		wantErr error
	}{
		{
			name: "scope",
			request: ProcessAttachRequest{
				RuntimeSessionID: "launch-1", ProcessID: "process-1",
			},
			wantErr: ErrScopeIDRequired,
		},
		{
			name: "runtime session",
			request: ProcessAttachRequest{
				ScopeID: "scope-1", ProcessID: "process-1",
			},
			wantErr: ErrRuntimeSessionIDRequired,
		},
		{
			name: "process id required",
			request: ProcessAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "launch-1",
			},
			wantErr: ErrProcessIDRequired,
		},
		{
			name: "process id too long",
			request: ProcessAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "launch-1",
				ProcessID: strings.Repeat("a", maxProcessIDBytes+1),
			},
			wantErr: ErrProcessIDInvalid,
		},
		{
			name: "process id invalid utf8",
			request: ProcessAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "launch-1",
				ProcessID: string([]byte{0xff}),
			},
			wantErr: ErrProcessIDInvalid,
		},
		{
			name: "process id control character",
			request: ProcessAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "launch-1",
				ProcessID: "process\nCANARY",
			},
			wantErr: ErrProcessIDInvalid,
		},
		{
			name: "negative after sequence",
			request: ProcessAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "launch-1", ProcessID: "process-1",
				AfterSeq: &negativeSeq,
			},
			wantErr: ErrProcessAfterSeqInvalid,
		},
		{
			name: "unsafe after sequence",
			request: ProcessAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "launch-1", ProcessID: "process-1",
				AfterSeq: &aboveSafeIntegerSeq,
			},
			wantErr: ErrProcessAfterSeqInvalid,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := test.request.Validate(); !errors.Is(err, test.wantErr) {
				t.Fatalf("Validate() error = %v, want %v", err, test.wantErr)
			}
		})
	}
}

func TestProcessSettleRequestAndResultValidateAndClone(t *testing.T) {
	t.Parallel()

	opaqueProcessID := " opaque/process:42 "
	request := ProcessSettleRequest{
		ScopeID:           "assignment-1",
		RuntimeSessionID:  "launch-1",
		ExpectedProcessID: &opaqueProcessID,
		Metadata:          RequestMetadata{IdempotencyKey: "launch-1"},
	}
	if err := request.Validate(); err != nil {
		t.Fatalf("ProcessSettleRequest.Validate() error = %v", err)
	}
	requestClone := request.Clone()
	*requestClone.ExpectedProcessID = "mutated"
	if *request.ExpectedProcessID != opaqueProcessID {
		t.Fatalf("ProcessSettleRequest.Clone() shared process id = %q", *request.ExpectedProcessID)
	}

	result := ProcessSettleResult{
		ScopeID:           request.ScopeID,
		RuntimeSessionID:  request.RuntimeSessionID,
		ExpectedProcessID: request.ExpectedProcessID,
		Sealed:            true,
	}
	if err := result.Validate(); err != nil {
		t.Fatalf("ProcessSettleResult.Validate() error = %v", err)
	}
	resultClone := result.Clone()
	*resultClone.ExpectedProcessID = "mutated"
	if *result.ExpectedProcessID != opaqueProcessID {
		t.Fatalf("ProcessSettleResult.Clone() shared process id = %q", *result.ExpectedProcessID)
	}

	reserved := ProcessSettleRequest{ScopeID: "assignment-1", RuntimeSessionID: "launch-reserved"}
	if err := reserved.Validate(); err != nil {
		t.Fatalf("reserved ProcessSettleRequest.Validate() error = %v", err)
	}
}

func TestProcessSettleRequestAndResultRejectInvalidShapes(t *testing.T) {
	t.Parallel()

	invalidProcessID := "process\nCANARY"
	tests := []struct {
		name    string
		request ProcessSettleRequest
		wantErr error
	}{
		{
			name:    "scope",
			request: ProcessSettleRequest{RuntimeSessionID: "launch-1"},
			wantErr: ErrScopeIDRequired,
		},
		{
			name:    "runtime session",
			request: ProcessSettleRequest{ScopeID: "assignment-1"},
			wantErr: ErrRuntimeSessionIDRequired,
		},
		{
			name: "process id",
			request: ProcessSettleRequest{
				ScopeID:           "assignment-1",
				RuntimeSessionID:  "launch-1",
				ExpectedProcessID: &invalidProcessID,
			},
			wantErr: ErrProcessIDInvalid,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := test.request.Validate(); !errors.Is(err, test.wantErr) {
				t.Fatalf("Validate() error = %v, want %v", err, test.wantErr)
			}
		})
	}

	if err := (ProcessSettleResult{
		ScopeID:          "assignment-1",
		RuntimeSessionID: "launch-1",
	}).Validate(); !errors.Is(err, ErrProcessSettleNotSealed) {
		t.Fatalf("unsealed ProcessSettleResult.Validate() error = %v", err)
	}
}

func TestPTYStartRequestValidateAndClone(t *testing.T) {
	t.Parallel()

	request := PTYStartRequest{
		ScopeID:          "scope-1",
		RuntimeSessionID: "terminal-1",
		Size:             PTYSize{Cols: 80, Rows: 24},
		InitialInput:     []byte("echo ready\n"),
		Environment:      []string{"TERM=xterm-256color"},
	}
	if err := request.Validate(); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}
	clone := request.Clone()
	clone.InitialInput[0] = 'X'
	clone.Environment[0] = "TERM=dumb"
	if string(request.InitialInput) != "echo ready\n" || request.Environment[0] != "TERM=xterm-256color" {
		t.Fatalf("Clone() shared mutable input: %#v", request)
	}

	request.Size.Rows = 0
	if err := request.Validate(); !errors.Is(err, ErrPTYSizeInvalid) {
		t.Fatalf("Validate() error = %v, want %v", err, ErrPTYSizeInvalid)
	}
}

func TestPTYAttachRequestValidateAndClone(t *testing.T) {
	t.Parallel()
	if err := ValidatePTYID(strings.Repeat("a", maxPTYIDBytes)); err != nil {
		t.Fatalf("ValidatePTYID(max bytes) error = %v", err)
	}

	afterSeq := int64(42)
	request := PTYAttachRequest{
		ScopeID:          "scope-1",
		RuntimeSessionID: "terminal-1",
		PTYID:            "opaque/pty:42 ",
		AfterSeq:         &afterSeq,
	}
	if err := request.Validate(); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}
	clone := request.Clone()
	*clone.AfterSeq = 99
	if *request.AfterSeq != 42 {
		t.Fatalf("Clone() shared AfterSeq: %d", *request.AfterSeq)
	}

	tests := []struct {
		name    string
		request PTYAttachRequest
		wantErr error
	}{
		{
			name: "scope",
			request: PTYAttachRequest{
				RuntimeSessionID: "terminal-1", PTYID: "pty-1",
			},
			wantErr: ErrScopeIDRequired,
		},
		{
			name: "runtime session",
			request: PTYAttachRequest{
				ScopeID: "scope-1", PTYID: "pty-1",
			},
			wantErr: ErrRuntimeSessionIDRequired,
		},
		{
			name: "pty id required",
			request: PTYAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "terminal-1",
			},
			wantErr: ErrPTYIDRequired,
		},
		{
			name: "pty id too long",
			request: PTYAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "terminal-1",
				PTYID: strings.Repeat("a", maxPTYIDBytes+1),
			},
			wantErr: ErrPTYIDInvalid,
		},
		{
			name: "pty id invalid utf8",
			request: PTYAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "terminal-1",
				PTYID: string([]byte{0xff}),
			},
			wantErr: ErrPTYIDInvalid,
		},
		{
			name: "pty id control character",
			request: PTYAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "terminal-1",
				PTYID: "pty\nCANARY",
			},
			wantErr: ErrPTYIDInvalid,
		},
		{
			name: "after sequence",
			request: PTYAttachRequest{
				ScopeID: "scope-1", RuntimeSessionID: "terminal-1", PTYID: "pty-1",
				AfterSeq: func() *int64 { value := int64(-1); return &value }(),
			},
			wantErr: ErrPTYAfterSeqInvalid,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := test.request.Validate(); !errors.Is(err, test.wantErr) {
				t.Fatalf("Validate() error = %v, want %v", err, test.wantErr)
			}
		})
	}
}
