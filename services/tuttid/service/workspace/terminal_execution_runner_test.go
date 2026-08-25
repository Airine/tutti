package workspace

import (
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestNewRunnerTerminalExecutionBackendValidatesDependencies(t *testing.T) {
	t.Parallel()

	var typedNilClient *recordingRunnerTerminalClient
	tests := []struct {
		name   string
		client RunnerTerminalClient
		config RunnerTerminalExecutionBackendConfig
		want   error
	}{
		{
			name:   "nil client",
			config: RunnerTerminalExecutionBackendConfig{AssignmentID: "assignment-1"},
			want:   ErrRunnerTerminalClientRequired,
		},
		{
			name:   "typed nil client",
			client: typedNilClient,
			config: RunnerTerminalExecutionBackendConfig{AssignmentID: "assignment-1"},
			want:   ErrRunnerTerminalClientRequired,
		},
		{
			name:   "missing assignment",
			client: &recordingRunnerTerminalClient{},
			want:   ErrRunnerTerminalAssignmentIDRequired,
		},
		{
			name:   "filesystem logical root",
			client: &recordingRunnerTerminalClient{},
			config: RunnerTerminalExecutionBackendConfig{AssignmentID: "assignment-1", LogicalRoot: "/"},
			want:   ErrRunnerTerminalLogicalRootInvalid,
		},
		{
			name:   "relative logical root",
			client: &recordingRunnerTerminalClient{},
			config: RunnerTerminalExecutionBackendConfig{AssignmentID: "assignment-1", LogicalRoot: "workspace"},
			want:   ErrRunnerTerminalLogicalRootInvalid,
		},
		{
			name:   "noncanonical logical root",
			client: &recordingRunnerTerminalClient{},
			config: RunnerTerminalExecutionBackendConfig{AssignmentID: "assignment-1", LogicalRoot: "/workspace/./repo"},
			want:   ErrRunnerTerminalLogicalRootInvalid,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			backend, err := NewRunnerTerminalExecutionBackend(tt.client, tt.config)
			if backend != nil {
				t.Fatalf("backend = %#v, want nil", backend)
			}
			if !errors.Is(err, tt.want) {
				t.Fatalf("error = %v, want %v", err, tt.want)
			}
		})
	}
}

func TestRunnerTerminalLocalExecutionBackendIsNotDurable(t *testing.T) {
	t.Parallel()

	if _, durable := NewLocalTerminalExecutionBackend().(DurableTerminalExecutionBackend); durable {
		t.Fatal("local terminal backend unexpectedly implements durable attach")
	}
}

func TestRunnerTerminalExecutionBackendAttachRejectsCanceledContextsBeforeClientCall(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name           string
		cancelStart    bool
		cancelLifetime bool
	}{
		{name: "start context", cancelStart: true},
		{name: "lifetime context", cancelLifetime: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			startCtx, cancelStart := context.WithCancel(context.Background())
			lifetimeCtx, cancelLifetime := context.WithCancel(context.Background())
			defer cancelStart()
			defer cancelLifetime()
			if test.cancelStart {
				cancelStart()
			}
			if test.cancelLifetime {
				cancelLifetime()
			}
			client := &recordingRunnerTerminalClient{}
			backend := mustRunnerTerminalExecutionBackend(t, client)
			pty, err := backend.AttachPTY(startCtx, lifetimeCtx, TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: "pty-1",
			})
			if pty != nil || !errors.Is(err, context.Canceled) {
				t.Fatalf("AttachPTY() = (%T, %v), want nil, context canceled", pty, err)
			}
			if client.attachCallCount != 0 {
				t.Fatalf("runner attach calls = %d, want 0", client.attachCallCount)
			}
		})
	}
}

func TestRunnerTerminalExecutionBackendRejectsScopeAndPathBeforeClientCall(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name      string
		workspace string
		cwd       string
		want      error
	}{
		{name: "workspace mismatch", workspace: "assignment-2", cwd: "/workspace", want: ErrRunnerTerminalWorkspaceIDMismatch},
		{name: "unix absolute path", workspace: "assignment-1", cwd: "/etc", want: ErrRunnerTerminalCWDInvalid},
		{name: "parent traversal", workspace: "assignment-1", cwd: "../secrets", want: ErrRunnerTerminalCWDInvalid},
		{name: "nested parent traversal", workspace: "assignment-1", cwd: "repo/../../secrets", want: ErrRunnerTerminalCWDInvalid},
		{name: "in-root parent traversal", workspace: "assignment-1", cwd: "/workspace/repo/../secrets", want: ErrRunnerTerminalCWDInvalid},
		{name: "windows drive path backslash", workspace: "assignment-1", cwd: `C:\Windows`, want: ErrRunnerTerminalCWDInvalid},
		{name: "windows drive path slash", workspace: "assignment-1", cwd: `D:/data`, want: ErrRunnerTerminalCWDInvalid},
		{name: "windows drive relative path", workspace: "assignment-1", cwd: `E:secrets`, want: ErrRunnerTerminalCWDInvalid},
		{name: "unc path", workspace: "assignment-1", cwd: `\\server\share`, want: ErrRunnerTerminalCWDInvalid},
		{name: "slash unc path", workspace: "assignment-1", cwd: `//server/share`, want: ErrRunnerTerminalCWDInvalid},
		{name: "control character", workspace: "assignment-1", cwd: "repo\nCANARY_TOKEN", want: ErrRunnerTerminalCWDInvalid},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client := &recordingRunnerTerminalClient{}
			backend := mustRunnerTerminalExecutionBackend(t, client)
			_, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
				WorkspaceID:  tt.workspace,
				SessionID:    "terminal-1",
				RequestedCWD: tt.cwd,
				Cols:         80,
				Rows:         24,
			})
			if !errors.Is(err, tt.want) {
				t.Fatalf("StartPTY() error = %v, want %v", err, tt.want)
			}
			if client.callCount != 0 {
				t.Fatalf("runner calls = %d, want 0", client.callCount)
			}
		})
	}
}

func TestRunnerTerminalExecutionBackendBindsConfiguredLogicalRoot(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerTerminalClient{result: RunnerTerminalPTYStartResult{
		PTY:   &recordingTerminalPTY{},
		PTYID: "pty-1",
	}}
	backend, err := NewRunnerTerminalExecutionBackend(client, RunnerTerminalExecutionBackendConfig{
		AssignmentID: "assignment-1",
		LogicalRoot:  "/assignment/workspace",
	})
	if err != nil {
		t.Fatalf("NewRunnerTerminalExecutionBackend() error = %v", err)
	}
	if binding := backend.RunnerTerminalExecutionBinding(); binding.AssignmentID != "assignment-1" || binding.LogicalRoot != "/assignment/workspace" {
		t.Fatalf("RunnerTerminalExecutionBinding() = %#v", binding)
	}
	if binding, ok := RunnerTerminalBackendBinding(backend); !ok || binding.AssignmentID != "assignment-1" || binding.LogicalRoot != "/assignment/workspace" {
		t.Fatalf("RunnerTerminalBackendBinding() = (%#v, %t)", binding, ok)
	}
	if _, ok := RunnerTerminalBackendBinding(&recordingTerminalExecutionBackend{}); ok {
		t.Fatal("arbitrary terminal backend acquired runner provenance")
	}

	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID: "assignment-1",
		SessionID:   "terminal-1",
		Cols:        80,
		Rows:        24,
	})
	if err != nil {
		t.Fatalf("StartPTY() error = %v", err)
	}
	if client.request.CWD != "/assignment/workspace" || result.CWD != "/assignment/workspace" {
		t.Fatalf("configured root cwd request=%q result=%q", client.request.CWD, result.CWD)
	}

	_, err = backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID:  "assignment-1",
		SessionID:    "terminal-2",
		RequestedCWD: "/workspace/repo",
		Cols:         80,
		Rows:         24,
	})
	if !errors.Is(err, ErrRunnerTerminalCWDInvalid) {
		t.Fatalf("StartPTY(foreign root) error = %v, want %v", err, ErrRunnerTerminalCWDInvalid)
	}
	if client.callCount != 1 {
		t.Fatalf("runner calls = %d, want 1", client.callCount)
	}
}

func TestRunnerTerminalExecutionBackendRejectsCanceledContextsBeforeClientCall(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name           string
		cancelStart    bool
		cancelLifetime bool
	}{
		{name: "start context", cancelStart: true},
		{name: "lifetime context", cancelLifetime: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			startCtx, cancelStart := context.WithCancel(context.Background())
			lifetimeCtx, cancelLifetime := context.WithCancel(context.Background())
			defer cancelStart()
			defer cancelLifetime()
			if tt.cancelStart {
				cancelStart()
			}
			if tt.cancelLifetime {
				cancelLifetime()
			}

			client := &recordingRunnerTerminalClient{}
			backend := mustRunnerTerminalExecutionBackend(t, client)
			_, err := backend.StartPTY(startCtx, lifetimeCtx, TerminalPTYStartRequest{
				WorkspaceID: "assignment-1",
				SessionID:   "terminal-1",
				Cols:        80,
				Rows:        24,
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("StartPTY() error = %v, want context canceled", err)
			}
			if client.callCount != 0 {
				t.Fatalf("runner calls = %d, want 0", client.callCount)
			}
		})
	}
}

func TestRunnerTerminalExecutionBackendRejectsTypedNilPTY(t *testing.T) {
	t.Parallel()

	var typedNilPTY *recordingTerminalPTY
	client := &recordingRunnerTerminalClient{
		result: RunnerTerminalPTYStartResult{PTY: typedNilPTY, PTYID: "pty-1"},
	}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID: "assignment-1",
		SessionID:   "terminal-1",
		Cols:        80,
		Rows:        24,
	})
	if !errors.Is(err, ErrRunnerTerminalPTYRequired) {
		t.Fatalf("StartPTY() error = %v, want %v", err, ErrRunnerTerminalPTYRequired)
	}
	if result.PTY != nil {
		t.Fatalf("StartPTY() PTY = %T, want nil", result.PTY)
	}
}

func TestRunnerTerminalExecutionBackendRejectsEscapingResultCWDAndClosesPTY(t *testing.T) {
	t.Parallel()

	pty := &countingTerminalPTY{}
	client := &recordingRunnerTerminalClient{
		result: RunnerTerminalPTYStartResult{
			PTY:   pty,
			PTYID: "pty-1",
			CWD:   "/srv/private/assignment-1",
		},
	}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID: "assignment-1",
		SessionID:   "terminal-1",
		Cols:        80,
		Rows:        24,
	})
	if !errors.Is(err, ErrRunnerTerminalCWDInvalid) {
		t.Fatalf("StartPTY() error = %v, want %v", err, ErrRunnerTerminalCWDInvalid)
	}
	if result.PTY != nil {
		t.Fatalf("StartPTY() result = %#v, want empty", result)
	}
	if pty.terminateCalls != 1 || pty.closeCalls != 1 {
		t.Fatalf("escaping-result PTY cleanup = terminate:%d close:%d, want 1/1", pty.terminateCalls, pty.closeCalls)
	}
}

func TestRunnerTerminalExecutionBackendForwardsLogicalRequestAndCopiesInput(t *testing.T) {
	t.Parallel()

	pty := &recordingTerminalPTY{}
	profileID := "runner-profile"
	client := &recordingRunnerTerminalClient{
		result: RunnerTerminalPTYStartResult{
			PTY:       pty,
			PTYID:     "opaque/pty:1 ",
			CWD:       "/workspace/repo",
			Title:     "runner-shell",
			ProfileID: &profileID,
		},
	}
	client.onStart = func(request RunnerTerminalPTYStartRequest) {
		request.InitialInput[0] = 'X'
	}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	initialInput := []byte("echo tutti\r")

	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID:  " assignment-1 ",
		SessionID:    " terminal-1 ",
		RequestedCWD: "/workspace/repo",
		ProfileID:    " profile-1 ",
		Cols:         120,
		Rows:         40,
		InitialInput: initialInput,
	})
	if err != nil {
		t.Fatalf("StartPTY() error = %v", err)
	}
	wantRequest := RunnerTerminalPTYStartRequest{
		AssignmentID: "assignment-1",
		SessionID:    "terminal-1",
		CWD:          "/workspace/repo",
		ProfileID:    "profile-1",
		Cols:         120,
		Rows:         40,
		InitialInput: []byte("echo tutti\r"),
	}
	if !reflect.DeepEqual(client.request, wantRequest) {
		t.Fatalf("runner request = %#v, want %#v", client.request, wantRequest)
	}
	if got := string(initialInput); got != "echo tutti\r" {
		t.Fatalf("caller initial input = %q, want unchanged", got)
	}
	if result.PTY == nil || result.PTY == pty || result.PTYID != "opaque/pty:1 " ||
		result.CWD != "/workspace/repo" || result.Title != "repo" {
		t.Fatalf("StartPTY() result = %#v", result)
	}
	if result.RuntimeKind != TerminalRuntimeKindVM {
		t.Fatalf("runtime kind = %q, want %q", result.RuntimeKind, TerminalRuntimeKindVM)
	}
	if result.ProfileID == nil || *result.ProfileID != "profile-1" {
		t.Fatalf("profile id = %v, want %q", result.ProfileID, "profile-1")
	}
	profileID = "mutated"
	if *result.ProfileID != "profile-1" {
		t.Fatalf("result profile id followed runner mutation: %q", *result.ProfileID)
	}
}

func TestRunnerTerminalExecutionBackendSanitizesStartErrorAndPartialResult(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_TOKEN=/srv/private/assignment.env")
	pty := &countingTerminalPTY{}
	profileID := "CANARY_TOKEN"
	client := &recordingRunnerTerminalClient{
		result: RunnerTerminalPTYStartResult{
			PTY:       pty,
			PTYID:     "pty-1",
			CWD:       "/srv/private",
			Title:     "CANARY_TOKEN",
			ProfileID: &profileID,
		},
		err: cause,
	}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID: "assignment-1",
		SessionID:   "terminal-1",
		Cols:        80,
		Rows:        24,
	})
	if result.PTY != nil || result.CWD != "" || result.Title != "" || result.ProfileID != nil {
		t.Fatalf("StartPTY() partial result crossed boundary: %#v", result)
	}
	assertSafeRunnerTerminalError(t, err, cause, executionbackend.RunnerOperationPTYStart)
	if pty.terminateCalls != 1 || pty.closeCalls != 1 {
		t.Fatalf("partial PTY cleanup = terminate:%d close:%d, want 1/1", pty.terminateCalls, pty.closeCalls)
	}
}

func TestRunnerTerminalExecutionBackendSanitizesMetadataFramesAndControlErrors(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_TOKEN=/srv/private/assignment.env")
	code := 1
	signal := "CANARY_TOKEN"
	runnerProfile := "CANARY_TOKEN"
	pty := &failingRunnerTerminalPTY{
		cause: cause,
		frame: TerminalPTYFrame{
			Output: []byte("user terminal output"),
			Exit: &TerminalPTYExit{
				Code:    &code,
				Signal:  &signal,
				Message: "read /srv/private/assignment.env with CANARY_TOKEN",
			},
		},
	}
	client := &recordingRunnerTerminalClient{result: RunnerTerminalPTYStartResult{
		PTY:       pty,
		PTYID:     "pty-1",
		CWD:       "/workspace/repo",
		Title:     "/srv/private/CANARY_TOKEN",
		ProfileID: &runnerProfile,
	}}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID:  "assignment-1",
		SessionID:    "terminal-1",
		RequestedCWD: "/workspace/repo",
		ProfileID:    "profile-1",
		Cols:         80,
		Rows:         24,
	})
	if err != nil {
		t.Fatalf("StartPTY() error = %v", err)
	}
	if result.Title != "repo" || result.ProfileID == nil || *result.ProfileID != "profile-1" {
		t.Fatalf("sanitized metadata = %#v", result)
	}
	if strings.Contains(result.Title, "CANARY_TOKEN") || strings.Contains(*result.ProfileID, "CANARY_TOKEN") {
		t.Fatalf("runner metadata leaked: %#v", result)
	}

	frame, recvErr := result.PTY.Recv()
	assertSafeRunnerTerminalError(t, recvErr, cause, executionbackend.RunnerOperationPTYReceive)
	if string(frame.Output) != "user terminal output" || frame.Exit == nil || frame.Exit.Code == nil || *frame.Exit.Code != 1 ||
		frame.Exit.Signal != nil || frame.Exit.Message != "" {
		t.Fatalf("sanitized frame = %#v", frame)
	}
	for _, test := range []struct {
		name      string
		operation executionbackend.RunnerOperation
		call      func() error
	}{
		{name: "write", operation: executionbackend.RunnerOperationPTYSend, call: func() error { return result.PTY.Write(context.Background(), []byte("input")) }},
		{name: "resize", operation: executionbackend.RunnerOperationPTYResize, call: func() error { return result.PTY.Resize(context.Background(), TerminalPTYSize{Cols: 90, Rows: 25}) }},
		{name: "terminate", operation: executionbackend.RunnerOperationPTYTerminate, call: func() error { return result.PTY.Terminate(context.Background()) }},
		{name: "close", operation: executionbackend.RunnerOperationPTYClose, call: result.PTY.Close},
	} {
		t.Run(test.name, func(t *testing.T) {
			assertSafeRunnerTerminalError(t, test.call(), cause, test.operation)
		})
	}
}

func assertSafeRunnerTerminalError(
	t *testing.T,
	err error,
	cause error,
	operation executionbackend.RunnerOperation,
) {
	t.Helper()
	if !errors.Is(err, cause) || !errors.Is(err, executionbackend.ErrRunnerOperationFailed) {
		t.Fatalf("error = %v, want preserved cause and runner sentinel", err)
	}
	if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("runner error leaked cause: %q", err)
	}
	var boundary *executionbackend.RunnerBoundaryError
	if !errors.As(err, &boundary) || boundary.Operation() != operation {
		t.Fatalf("boundary = %#v, want operation %q", boundary, operation)
	}
}

func TestRunnerTerminalExecutionBackendNormalizesRelativeAndEmptyLogicalCWD(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		cwd  string
		want string
	}{
		{name: "empty uses logical root", want: "/workspace"},
		{name: "relative stays logical", cwd: "repo/src", want: "/workspace/repo/src"},
		{name: "logical absolute stays unchanged", cwd: "/workspace/repo/src", want: "/workspace/repo/src"},
		{name: "backslashes normalize logically", cwd: `repo\src`, want: "/workspace/repo/src"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client := &recordingRunnerTerminalClient{result: RunnerTerminalPTYStartResult{
				PTY:   &recordingTerminalPTY{},
				PTYID: "pty-1",
			}}
			backend := mustRunnerTerminalExecutionBackend(t, client)
			result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
				WorkspaceID:  "assignment-1",
				SessionID:    "terminal-1",
				RequestedCWD: tt.cwd,
				Cols:         80,
				Rows:         24,
			})
			if err != nil {
				t.Fatalf("StartPTY() error = %v", err)
			}
			if client.request.CWD != tt.want {
				t.Fatalf("runner cwd = %q, want %q", client.request.CWD, tt.want)
			}
			if result.CWD != tt.want {
				t.Fatalf("result cwd = %q, want %q", result.CWD, tt.want)
			}
		})
	}
}

func TestRunnerTerminalExecutionBackendRejectsInvalidStartPTYIDAndClosesPTY(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		ptyID string
		want  error
	}{
		{name: "missing", want: ErrRunnerTerminalPTYIDRequired},
		{name: "too long", ptyID: strings.Repeat("a", 257), want: ErrRunnerTerminalPTYIDInvalid},
		{name: "invalid utf8", ptyID: string([]byte{0xff}), want: ErrRunnerTerminalPTYIDInvalid},
		{name: "control character", ptyID: "pty\nCANARY", want: ErrRunnerTerminalPTYIDInvalid},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			pty := &countingTerminalPTY{}
			client := &recordingRunnerTerminalClient{result: RunnerTerminalPTYStartResult{
				PTY:   pty,
				PTYID: test.ptyID,
			}}
			backend := mustRunnerTerminalExecutionBackend(t, client)
			result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
				WorkspaceID: "assignment-1",
				SessionID:   "terminal-1",
				Cols:        80,
				Rows:        24,
			})
			if result.PTY != nil || result.PTYID != "" {
				t.Fatalf("StartPTY() partial result = %#v", result)
			}
			assertSafeRunnerTerminalError(t, err, test.want, executionbackend.RunnerOperationPTYStart)
			if pty.terminateCalls != 1 || pty.closeCalls != 1 {
				t.Fatalf("invalid-id PTY cleanup = terminate:%d close:%d, want 1/1", pty.terminateCalls, pty.closeCalls)
			}
		})
	}
}

func TestRunnerTerminalExecutionBackendTerminatesRejectedStartBeforeCancelingAttachment(t *testing.T) {
	t.Parallel()

	var negotiated *lifetimeSensitiveTerminalPTY
	client := &recordingRunnerTerminalClient{
		start: func(
			_ context.Context,
			lifetimeCtx context.Context,
			_ RunnerTerminalPTYStartRequest,
		) (RunnerTerminalPTYStartResult, error) {
			negotiated = &lifetimeSensitiveTerminalPTY{lifetimeCtx: lifetimeCtx}
			return RunnerTerminalPTYStartResult{
				PTY:   negotiated,
				PTYID: "invalid\npty-id",
			}, nil
		},
	}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID: "assignment-1",
		SessionID:   "terminal-1",
		Cols:        80,
		Rows:        24,
	})
	if result.PTY != nil || !errors.Is(err, ErrRunnerTerminalPTYIDInvalid) {
		t.Fatalf("StartPTY() = (%#v, %v), want invalid PTY ID", result, err)
	}
	if negotiated == nil {
		t.Fatal("runner did not return the lifetime-sensitive PTY")
	}
	terminateCalls, closeCalls, terminatedAfterCancel := negotiated.cleanupSnapshot()
	if terminateCalls != 1 || closeCalls != 1 || terminatedAfterCancel {
		t.Fatalf(
			"rejected PTY cleanup = terminate:%d close:%d after-cancel:%t, want 1/1/false",
			terminateCalls,
			closeCalls,
			terminatedAfterCancel,
		)
	}
	if negotiated.lifetimeCtx.Err() == nil {
		t.Fatal("rejected PTY attachment lifetime remained active after cleanup")
	}
}

func TestRunnerTerminalExecutionBackendAttachBindsAssignmentSessionPTYAndAfterSeq(t *testing.T) {
	t.Parallel()

	inner := &recordingTerminalPTY{}
	client := &recordingRunnerTerminalClient{attachPTY: inner}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	afterSeq := int64(23)
	pty, err := backend.AttachPTY(context.Background(), context.Background(), TerminalPTYAttachRequest{
		WorkspaceID: " assignment-1 ",
		SessionID:   " terminal-1 ",
		PTYID:       "opaque/pty:1 ",
		AfterSeq:    &afterSeq,
	})
	if err != nil {
		t.Fatalf("AttachPTY() error = %v", err)
	}
	want := RunnerTerminalPTYAttachRequest{
		AssignmentID: "assignment-1",
		SessionID:    "terminal-1",
		PTYID:        "opaque/pty:1 ",
		AfterSeq:     func() *int64 { value := int64(23); return &value }(),
	}
	if !reflect.DeepEqual(client.attachRequest, want) {
		t.Fatalf("runner attach request = %#v, want %#v", client.attachRequest, want)
	}
	*client.attachRequest.AfterSeq = 99
	if afterSeq != 23 {
		t.Fatalf("AttachPTY() shared caller AfterSeq: %d", afterSeq)
	}
	if pty == nil || pty == inner {
		t.Fatalf("AttachPTY() PTY = %T, want safe wrapper", pty)
	}
	if err := pty.Close(); err != nil {
		t.Fatalf("attached PTY Close() error = %v", err)
	}
}

func TestRunnerTerminalExecutionBackendRejectsForeignOrInvalidAttachBeforeClientCall(t *testing.T) {
	t.Parallel()

	negativeSeq := int64(-1)
	aboveSafeIntegerSeq := maxTerminalSequence + 1
	tests := []struct {
		name    string
		request TerminalPTYAttachRequest
		want    error
	}{
		{
			name: "foreign assignment",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-2", SessionID: "terminal-1", PTYID: "pty-1",
			},
			want: ErrRunnerTerminalWorkspaceIDMismatch,
		},
		{
			name: "missing session",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", PTYID: "pty-1",
			},
			want: ErrRunnerTerminalSessionIDRequired,
		},
		{
			name: "missing pty id",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", SessionID: "terminal-1",
			},
			want: ErrRunnerTerminalPTYIDRequired,
		},
		{
			name: "pty id too long",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: strings.Repeat("x", 257),
			},
			want: ErrRunnerTerminalPTYIDInvalid,
		},
		{
			name: "pty id invalid utf8",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: string([]byte{0xff}),
			},
			want: ErrRunnerTerminalPTYIDInvalid,
		},
		{
			name: "pty id control character",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: "pty\tCANARY",
			},
			want: ErrRunnerTerminalPTYIDInvalid,
		},
		{
			name: "negative after sequence",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: "pty-1", AfterSeq: &negativeSeq,
			},
			want: ErrRunnerTerminalAfterSeqInvalid,
		},
		{
			name: "after sequence above JavaScript safe integer maximum",
			request: TerminalPTYAttachRequest{
				WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: "pty-1", AfterSeq: &aboveSafeIntegerSeq,
			},
			want: ErrRunnerTerminalAfterSeqInvalid,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client := &recordingRunnerTerminalClient{}
			backend := mustRunnerTerminalExecutionBackend(t, client)
			pty, err := backend.AttachPTY(context.Background(), context.Background(), test.request)
			if pty != nil || !errors.Is(err, test.want) {
				t.Fatalf("AttachPTY() = (%T, %v), want nil, %v", pty, err, test.want)
			}
			if client.attachCallCount != 0 {
				t.Fatalf("runner attach calls = %d, want 0", client.attachCallCount)
			}
		})
	}
}

func TestRunnerTerminalExecutionBackendSanitizesForeignAttachErrorAndPartialPTY(t *testing.T) {
	t.Parallel()

	cause := errors.New("foreign PTY CANARY_RUNNER_ADDRESS=runner.internal/srv/private")
	partial := &countingTerminalPTY{}
	client := &recordingRunnerTerminalClient{attachPTY: partial, attachErr: cause}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	pty, err := backend.AttachPTY(context.Background(), context.Background(), TerminalPTYAttachRequest{
		WorkspaceID: "assignment-1",
		SessionID:   "terminal-1",
		PTYID:       "opaque-foreign-pty",
	})
	if pty != nil {
		t.Fatalf("AttachPTY() PTY = %T, want nil", pty)
	}
	assertSafeRunnerTerminalError(t, err, cause, executionbackend.RunnerOperationPTYAttach)
	if partial.closeCalls != 1 {
		t.Fatalf("partial attachment close calls = %d, want 1", partial.closeCalls)
	}
}

func TestRunnerTerminalExecutionBackendRejectsTypedNilAttachPTY(t *testing.T) {
	t.Parallel()

	var typedNilPTY *recordingTerminalPTY
	client := &recordingRunnerTerminalClient{attachPTY: typedNilPTY}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	pty, err := backend.AttachPTY(context.Background(), context.Background(), TerminalPTYAttachRequest{
		WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: "pty-1",
	})
	if pty != nil {
		t.Fatalf("AttachPTY() PTY = %T, want nil", pty)
	}
	assertSafeRunnerTerminalError(
		t,
		err,
		ErrRunnerTerminalPTYRequired,
		executionbackend.RunnerOperationPTYAttach,
	)
}

func TestRunnerTerminalExecutionBackendCancellationClosesNegotiatedAttachment(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name          string
		wantTerminate bool
		call          func(
			*RunnerTerminalExecutionBackend,
			context.Context,
			context.Context,
		) (TerminalPTY, error)
		configure func(*recordingRunnerTerminalClient, <-chan struct{}, chan<- struct{}, TerminalPTY)
	}{
		{
			name:          "start",
			wantTerminate: true,
			call: func(
				backend *RunnerTerminalExecutionBackend,
				startCtx context.Context,
				lifetimeCtx context.Context,
			) (TerminalPTY, error) {
				result, err := backend.StartPTY(startCtx, lifetimeCtx, TerminalPTYStartRequest{
					WorkspaceID: "assignment-1", SessionID: "terminal-1", Cols: 80, Rows: 24,
				})
				return result.PTY, err
			},
			configure: func(client *recordingRunnerTerminalClient, release <-chan struct{}, entered chan<- struct{}, pty TerminalPTY) {
				client.start = func(context.Context, context.Context, RunnerTerminalPTYStartRequest) (RunnerTerminalPTYStartResult, error) {
					close(entered)
					<-release
					return RunnerTerminalPTYStartResult{PTY: pty, PTYID: "pty-1"}, nil
				}
			},
		},
		{
			name: "attach",
			call: func(
				backend *RunnerTerminalExecutionBackend,
				startCtx context.Context,
				lifetimeCtx context.Context,
			) (TerminalPTY, error) {
				return backend.AttachPTY(startCtx, lifetimeCtx, TerminalPTYAttachRequest{
					WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: "pty-1",
				})
			},
			configure: func(client *recordingRunnerTerminalClient, release <-chan struct{}, entered chan<- struct{}, pty TerminalPTY) {
				client.attach = func(context.Context, context.Context, RunnerTerminalPTYAttachRequest) (TerminalPTY, error) {
					close(entered)
					<-release
					return pty, nil
				}
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			startCtx, cancelStart := context.WithCancel(context.Background())
			defer cancelStart()
			lifetimeCtx, cancelLifetime := context.WithCancel(context.Background())
			defer cancelLifetime()
			entered := make(chan struct{})
			release := make(chan struct{})
			inner := newNotifyingTerminalPTY()
			client := &recordingRunnerTerminalClient{}
			test.configure(client, release, entered, inner)
			backend := mustRunnerTerminalExecutionBackend(t, client)
			type callResult struct {
				pty TerminalPTY
				err error
			}
			resultCh := make(chan callResult, 1)
			go func() {
				pty, err := test.call(backend, startCtx, lifetimeCtx)
				resultCh <- callResult{pty: pty, err: err}
			}()
			<-entered
			cancelStart()
			close(release)
			result := <-resultCh
			if result.pty != nil || !errors.Is(result.err, context.Canceled) {
				t.Fatalf("operation = (%T, %v), want nil, context canceled", result.pty, result.err)
			}
			select {
			case <-inner.closed:
			default:
				t.Fatal("negotiated attachment was not closed after startup cancellation")
			}
			if got := inner.terminateCallCount(); (got == 1) != test.wantTerminate {
				t.Fatalf("negotiated PTY terminate calls = %d, wantTerminate=%t", got, test.wantTerminate)
			}
		})
	}
}

func TestRunnerTerminalExecutionBackendLifetimeCancellationClosesAttachment(t *testing.T) {
	t.Parallel()

	inner := newNotifyingTerminalPTY()
	client := &recordingRunnerTerminalClient{attachPTY: inner}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	lifetimeCtx, cancelLifetime := context.WithCancel(context.Background())
	pty, err := backend.AttachPTY(context.Background(), lifetimeCtx, TerminalPTYAttachRequest{
		WorkspaceID: "assignment-1", SessionID: "terminal-1", PTYID: "pty-1",
	})
	if err != nil {
		t.Fatalf("AttachPTY() error = %v", err)
	}
	cancelLifetime()
	select {
	case <-inner.closed:
	case <-time.After(2 * time.Second):
		t.Fatal("attachment was not closed after lifetime cancellation")
	}
	if err := pty.Close(); err != nil {
		t.Fatalf("idempotent Close() error = %v", err)
	}
}

func mustRunnerTerminalExecutionBackend(t *testing.T, client RunnerTerminalClient) *RunnerTerminalExecutionBackend {
	t.Helper()
	backend, err := NewRunnerTerminalExecutionBackend(client, RunnerTerminalExecutionBackendConfig{
		AssignmentID: "assignment-1",
	})
	if err != nil {
		t.Fatalf("NewRunnerTerminalExecutionBackend() error = %v", err)
	}
	return backend
}

type recordingRunnerTerminalClient struct {
	callCount int
	request   RunnerTerminalPTYStartRequest
	result    RunnerTerminalPTYStartResult
	err       error
	onStart   func(RunnerTerminalPTYStartRequest)
	start     func(context.Context, context.Context, RunnerTerminalPTYStartRequest) (RunnerTerminalPTYStartResult, error)

	attachCallCount int
	attachRequest   RunnerTerminalPTYAttachRequest
	attachPTY       TerminalPTY
	attachErr       error
	attach          func(context.Context, context.Context, RunnerTerminalPTYAttachRequest) (TerminalPTY, error)
}

func (c *recordingRunnerTerminalClient) StartPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request RunnerTerminalPTYStartRequest,
) (RunnerTerminalPTYStartResult, error) {
	c.callCount++
	c.request = RunnerTerminalPTYStartRequest{
		AssignmentID: request.AssignmentID,
		SessionID:    request.SessionID,
		CWD:          request.CWD,
		ProfileID:    request.ProfileID,
		Cols:         request.Cols,
		Rows:         request.Rows,
		InitialInput: append([]byte(nil), request.InitialInput...),
	}
	if c.onStart != nil {
		c.onStart(request)
	}
	if c.start != nil {
		return c.start(startCtx, lifetimeCtx, request)
	}
	return c.result, c.err
}

func (c *recordingRunnerTerminalClient) AttachPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request RunnerTerminalPTYAttachRequest,
) (TerminalPTY, error) {
	c.attachCallCount++
	c.attachRequest = RunnerTerminalPTYAttachRequest{
		AssignmentID: request.AssignmentID,
		SessionID:    request.SessionID,
		PTYID:        request.PTYID,
		AfterSeq:     cloneRunnerTerminalInt64Pointer(request.AfterSeq),
	}
	if c.attach != nil {
		return c.attach(startCtx, lifetimeCtx, request)
	}
	return c.attachPTY, c.attachErr
}

type recordingTerminalPTY struct{}

func (*recordingTerminalPTY) Recv() (TerminalPTYFrame, error) {
	return TerminalPTYFrame{}, io.EOF
}

func (*recordingTerminalPTY) Write(context.Context, []byte) error {
	return nil
}

func (*recordingTerminalPTY) Resize(context.Context, TerminalPTYSize) error {
	return nil
}

func (*recordingTerminalPTY) Terminate(context.Context) error {
	return nil
}

func (*recordingTerminalPTY) Close() error {
	return nil
}

type countingTerminalPTY struct {
	terminateCalls int
	closeCalls     int
}

type lifetimeSensitiveTerminalPTY struct {
	lifetimeCtx context.Context

	mu                    sync.Mutex
	terminateCalls        int
	closeCalls            int
	terminatedAfterCancel bool
}

func (*lifetimeSensitiveTerminalPTY) Recv() (TerminalPTYFrame, error) {
	return TerminalPTYFrame{}, io.EOF
}

func (*lifetimeSensitiveTerminalPTY) Write(context.Context, []byte) error { return nil }

func (*lifetimeSensitiveTerminalPTY) Resize(context.Context, TerminalPTYSize) error { return nil }

func (p *lifetimeSensitiveTerminalPTY) Terminate(context.Context) error {
	p.mu.Lock()
	p.terminateCalls++
	p.terminatedAfterCancel = p.lifetimeCtx.Err() != nil
	p.mu.Unlock()
	return nil
}

func (p *lifetimeSensitiveTerminalPTY) Close() error {
	p.mu.Lock()
	p.closeCalls++
	p.mu.Unlock()
	return nil
}

func (p *lifetimeSensitiveTerminalPTY) cleanupSnapshot() (int, int, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.terminateCalls, p.closeCalls, p.terminatedAfterCancel
}

type notifyingTerminalPTY struct {
	closed     chan struct{}
	closeOnce  sync.Once
	mu         sync.Mutex
	terminates int
}

func newNotifyingTerminalPTY() *notifyingTerminalPTY {
	return &notifyingTerminalPTY{closed: make(chan struct{})}
}

func (*notifyingTerminalPTY) Recv() (TerminalPTYFrame, error) {
	return TerminalPTYFrame{}, io.EOF
}

func (*notifyingTerminalPTY) Write(context.Context, []byte) error {
	return nil
}

func (*notifyingTerminalPTY) Resize(context.Context, TerminalPTYSize) error {
	return nil
}

func (p *notifyingTerminalPTY) Terminate(context.Context) error {
	p.mu.Lock()
	p.terminates++
	p.mu.Unlock()
	return nil
}

func (p *notifyingTerminalPTY) Close() error {
	p.closeOnce.Do(func() {
		close(p.closed)
	})
	return nil
}

func (p *notifyingTerminalPTY) terminateCallCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.terminates
}

type failingRunnerTerminalPTY struct {
	cause error
	frame TerminalPTYFrame
}

func (p *failingRunnerTerminalPTY) Recv() (TerminalPTYFrame, error) {
	return p.frame, p.cause
}

func (p *failingRunnerTerminalPTY) Write(context.Context, []byte) error {
	return p.cause
}

func (p *failingRunnerTerminalPTY) Resize(context.Context, TerminalPTYSize) error {
	return p.cause
}

func (p *failingRunnerTerminalPTY) Terminate(context.Context) error {
	return p.cause
}

func (p *failingRunnerTerminalPTY) Close() error {
	return p.cause
}

func (*countingTerminalPTY) Recv() (TerminalPTYFrame, error) {
	return TerminalPTYFrame{}, io.EOF
}

func (*countingTerminalPTY) Write(context.Context, []byte) error {
	return nil
}

func (*countingTerminalPTY) Resize(context.Context, TerminalPTYSize) error {
	return nil
}

func (p *countingTerminalPTY) Terminate(context.Context) error {
	p.terminateCalls++
	return nil
}

func (p *countingTerminalPTY) Close() error {
	p.closeCalls++
	return nil
}
