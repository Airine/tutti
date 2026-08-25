// Package executionrunner contains the private runner transport used by the
// fixed-assignment tuttid edition. It is deliberately a narrow HTTPS/WSS
// adapter: the runner owns process lifetime and authorization, while tuttid
// only sends an already-validated assignment-scoped request.
package executionrunner

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	agent "github.com/tutti-os/tutti/services/tuttid/service/agent"
	agentstatus "github.com/tutti-os/tutti/services/tuttid/service/agentstatus"
	workspace "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

const (
	defaultMaxFrameBytes = 1 << 20
	maxRequestBodyBytes  = 256 << 10
	maxMessageTextBytes  = 8 << 10
)

var (
	ErrBaseURLRequired       = errors.New("execution runner base URL is required")
	ErrBaseURLHTTPSRequired  = errors.New("execution runner base URL must use HTTPS")
	ErrBaseURLInvalid        = errors.New("execution runner base URL is invalid")
	ErrBearerTokenRequired   = errors.New("execution runner bearer token is required")
	ErrBearerTokenInvalid    = errors.New("execution runner bearer token is invalid")
	ErrHTTPClientRequired    = errors.New("execution runner HTTP client is required")
	ErrRunnerHTTP            = errors.New("execution runner request failed")
	ErrRunnerResponseInvalid = errors.New("execution runner response is invalid")
	ErrRunnerFrameInvalid    = errors.New("execution runner frame is invalid")
	ErrRunnerFrameSequence   = errors.New("execution runner frame sequence is invalid")
	ErrRunnerFrameTooLarge   = errors.New("execution runner frame is too large")
	ErrRunnerWebSocket       = errors.New("execution runner WebSocket failed")
)

// Config is intentionally transport-oriented. Production callers should
// inject an HTTP client with the assignment runner's mTLS certificates and
// verification policy. The adapter never accepts an insecure HTTP fallback.
type Config struct {
	BaseURL        string
	BearerToken    string
	HTTPClient     *http.Client
	MaxFrameBytes  int64
	RequestTimeout time.Duration
}

type Client struct {
	baseURL        url.URL
	bearerToken    string
	httpClient     *http.Client
	maxFrameBytes  int64
	requestTimeout time.Duration
}

func New(config Config) (*Client, error) {
	base := strings.TrimSpace(config.BaseURL)
	if base == "" {
		return nil, ErrBaseURLRequired
	}
	parsed, err := url.Parse(base)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		if err == nil && parsed.Scheme != "https" {
			return nil, ErrBaseURLHTTPSRequired
		}
		return nil, ErrBaseURLInvalid
	}
	if parsed.Path == "/" {
		parsed.Path = ""
	}
	token := strings.TrimSpace(config.BearerToken)
	if token == "" {
		return nil, ErrBearerTokenRequired
	}
	if !validBearerToken(token) {
		return nil, ErrBearerTokenInvalid
	}
	client := config.HTTPClient
	if client == nil {
		return nil, ErrHTTPClientRequired
	}
	maxFrameBytes := config.MaxFrameBytes
	if maxFrameBytes == 0 {
		maxFrameBytes = defaultMaxFrameBytes
	}
	if maxFrameBytes < 1024 || maxFrameBytes > 16<<20 {
		return nil, ErrRunnerFrameTooLarge
	}
	return &Client{
		baseURL:        *parsed,
		bearerToken:    token,
		httpClient:     client,
		maxFrameBytes:  maxFrameBytes,
		requestTimeout: config.RequestTimeout,
	}, nil
}

var _ executionbackend.ProcessStarter = (*Client)(nil)
var _ executionbackend.ProcessAttacher = (*Client)(nil)
var _ executionbackend.ProcessSettler = (*Client)(nil)
var _ agent.RunnerGitClient = (*Client)(nil)
var _ agent.RunnerProviderModelDiscoveryClient = (*Client)(nil)
var _ agentstatus.RunnerProviderProbeClient = (*Client)(nil)
var _ workspace.RunnerTerminalClient = (*Client)(nil)

func (c *Client) StartProcess(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request executionbackend.ProcessStartRequest,
) (executionbackend.ProcessStartResult, error) {
	if c == nil {
		return executionbackend.ProcessStartResult{}, ErrRunnerHTTP
	}
	if err := request.Validate(); err != nil {
		logProcessStartFailure("request_validation", startCtx, err)
		return executionbackend.ProcessStartResult{}, err
	}
	if err := startCtx.Err(); err != nil {
		logProcessStartFailure("context_preflight", startCtx, err)
		return executionbackend.ProcessStartResult{}, err
	}
	payload := processStartPayload{
		RuntimeSessionID: request.RuntimeSessionID,
		Purpose:          string(request.Purpose),
		Command: processCommandPayload{
			Executable:       request.Command.Executable,
			Arguments:        append([]string(nil), request.Command.Arguments...),
			WorkingDirectory: request.Command.WorkingDirectory,
			Environment:      append([]string(nil), request.Command.Environment...),
		},
		Metadata:   request.Metadata,
		Attributes: cloneAttributes(request.Attributes),
	}
	var response processStartResponse
	if err := c.doJSON(startCtx, http.MethodPost, c.assignmentPath(request.ScopeID, "processes"), payload, &response); err != nil {
		logProcessStartFailure("request", startCtx, err)
		return executionbackend.ProcessStartResult{}, err
	}
	if err := executionbackend.ValidateProcessID(response.ProcessID); err != nil {
		logProcessStartIdentityFailure(startCtx, response.ProcessID, err)
		return executionbackend.ProcessStartResult{}, ErrRunnerResponseInvalid
	}
	stream, err := c.attachProcess(startCtx, lifetimeCtx, executionbackend.ProcessAttachRequest{
		ScopeID:          request.ScopeID,
		RuntimeSessionID: request.RuntimeSessionID,
		ProcessID:        response.ProcessID,
		Metadata:         request.Metadata,
	})
	if err != nil {
		logProcessStartFailure("stream_attach", startCtx, err)
		return executionbackend.ProcessStartResult{ProcessID: response.ProcessID}, err
	}
	return executionbackend.ProcessStartResult{ProcessID: response.ProcessID, Stream: stream}, nil
}

func logProcessStartIdentityFailure(startCtx context.Context, processID string, err error) {
	controlCharacters := 0
	for _, character := range processID {
		if character < 0x20 || character == 0x7f {
			controlCharacters++
		}
	}
	slog.Warn("execution runner process start response identity failed validation",
		"event", "execution_runner.process.start_identity_failed",
		"context_active", startCtx.Err() == nil,
		"process_id_bytes", len(processID),
		"process_id_control_characters", controlCharacters,
		"process_id_utf8", utf8.ValidString(processID),
		"error_class", processStartErrorClass(err),
	)
}

func logProcessStartFailure(phase string, startCtx context.Context, err error) {
	contextState := "active"
	if errors.Is(startCtx.Err(), context.Canceled) {
		contextState = "canceled"
	} else if errors.Is(startCtx.Err(), context.DeadlineExceeded) {
		contextState = "deadline_exceeded"
	}
	slog.Warn("execution runner process start failed",
		"event", "execution_runner.process.start_failed",
		"phase", phase,
		"context_state", contextState,
		"error_class", processStartErrorClass(err),
	)
}

func processStartErrorClass(err error) string {
	if errors.Is(err, context.Canceled) {
		return "context_canceled"
	} else if errors.Is(err, context.DeadlineExceeded) {
		return "context_deadline_exceeded"
	} else if errors.Is(err, ErrRunnerResponseInvalid) {
		return "response_invalid"
	} else if errors.Is(err, ErrRunnerHTTP) {
		return "http"
	} else if errors.Is(err, ErrRunnerWebSocket) {
		return "websocket"
	}
	return "runner"
}

func (c *Client) AttachProcess(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request executionbackend.ProcessAttachRequest,
) (executionbackend.ProcessStream, error) {
	if c == nil {
		return nil, ErrRunnerHTTP
	}
	if err := request.Validate(); err != nil {
		return nil, err
	}
	return c.attachProcess(startCtx, lifetimeCtx, request)
}

func (c *Client) SettleProcess(
	ctx context.Context,
	request executionbackend.ProcessSettleRequest,
) (executionbackend.ProcessSettleResult, error) {
	if c == nil {
		return executionbackend.ProcessSettleResult{}, ErrRunnerHTTP
	}
	if err := request.Validate(); err != nil {
		return executionbackend.ProcessSettleResult{}, err
	}
	payload := processSettlePayload{
		RuntimeSessionID:  request.RuntimeSessionID,
		ExpectedProcessID: cloneStringPointer(request.ExpectedProcessID),
		Metadata: processSettleMetadata{
			CorrelationID:  request.Metadata.CorrelationID,
			IdempotencyKey: request.Metadata.IdempotencyKey,
		},
	}
	var response processSettleResponse
	if err := c.doJSON(
		ctx,
		http.MethodPost,
		c.assignmentPath(request.ScopeID, "process-settlements"),
		payload,
		&response,
	); err != nil {
		return executionbackend.ProcessSettleResult{}, err
	}
	result := executionbackend.ProcessSettleResult{
		ScopeID:           executionbackend.ScopeID(response.ScopeID),
		RuntimeSessionID:  response.RuntimeSessionID,
		ExpectedProcessID: cloneStringPointer(response.ExpectedProcessID),
		Sealed:            response.Sealed,
	}
	if err := result.Validate(); err != nil {
		return executionbackend.ProcessSettleResult{}, ErrRunnerResponseInvalid
	}
	return result, nil
}

func (c *Client) attachProcess(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request executionbackend.ProcessAttachRequest,
) (executionbackend.ProcessStream, error) {
	if err := startCtx.Err(); err != nil {
		return nil, err
	}
	streamURL := c.websocketURL(request.ScopeID, "processes", request.ProcessID, "ws")
	query := streamURL.Query()
	query.Set("runtimeSessionId", request.RuntimeSessionID)
	if request.AfterSeq != nil {
		query.Set("afterSeq", formatSequence(*request.AfterSeq))
	}
	streamURL.RawQuery = query.Encode()
	header := http.Header{}
	header.Set("Authorization", "Bearer "+c.bearerToken)
	conn, response, err := websocket.Dial(startCtx, streamURL.String(), &websocket.DialOptions{
		HTTPClient: c.httpClient,
		HTTPHeader: header,
	})
	if err != nil {
		status := 0
		if response != nil {
			status = response.StatusCode
		}
		slog.Warn("execution runner process WebSocket dial failed",
			"event", "execution_runner.process.websocket_dial_failed",
			"status", status,
			"path", streamURL.EscapedPath(),
			"error", err.Error(),
		)
		if response != nil {
			_ = response.Body.Close()
		}
		return nil, ErrRunnerWebSocket
	}
	conn.SetReadLimit(c.maxFrameBytes)
	stream := &processStream{
		conn:          conn,
		maxFrameBytes: c.maxFrameBytes,
	}
	stream.stopLifetime = context.AfterFunc(lifetimeCtx, func() {
		terminateCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = stream.Terminate(terminateCtx)
		_ = stream.Close()
	})
	return stream, nil
}

type processStartPayload struct {
	RuntimeSessionID string                           `json:"runtimeSessionId"`
	Purpose          string                           `json:"purpose,omitempty"`
	Command          processCommandPayload            `json:"command"`
	Metadata         executionbackend.RequestMetadata `json:"metadata,omitempty"`
	Attributes       map[string]string                `json:"attributes,omitempty"`
}

type processCommandPayload struct {
	Executable       string   `json:"executable"`
	Arguments        []string `json:"arguments,omitempty"`
	WorkingDirectory string   `json:"workingDirectory,omitempty"`
	Environment      []string `json:"environment,omitempty"`
}

type processStartResponse struct {
	ProcessID string `json:"processId"`
}

type processSettlePayload struct {
	RuntimeSessionID  string                `json:"runtimeSessionId"`
	ExpectedProcessID *string               `json:"expectedProcessId,omitempty"`
	Metadata          processSettleMetadata `json:"metadata"`
}

type processSettleMetadata struct {
	CorrelationID  string `json:"correlationId,omitempty"`
	IdempotencyKey string `json:"idempotencyKey"`
}

type processSettleResponse struct {
	ScopeID           string  `json:"scopeId"`
	RuntimeSessionID  string  `json:"runtimeSessionId"`
	ExpectedProcessID *string `json:"expectedProcessId,omitempty"`
	Sealed            bool    `json:"sealed"`
}

type processWireFrame struct {
	Type        string `json:"type"`
	Seq         *int64 `json:"seq,omitempty"`
	BytesBase64 string `json:"bytesBase64,omitempty"`
	ExitCode    *int   `json:"exitCode,omitempty"`
	Message     string `json:"message,omitempty"`
}

type processControlFrame struct {
	Type        string `json:"type"`
	BytesBase64 string `json:"bytesBase64,omitempty"`
	Signal      string `json:"signal,omitempty"`
}

type processStream struct {
	conn          *websocket.Conn
	maxFrameBytes int64
	writeMu       sync.Mutex
	closeOnce     sync.Once
	closeErr      error
	stopLifetime  func() bool
	seqMu         sync.Mutex
	lastSeq       int64
}

func (s *processStream) Recv() (executionbackend.ProcessFrame, error) {
	if s == nil || s.conn == nil {
		return executionbackend.ProcessFrame{}, io.EOF
	}
	typ, data, err := s.conn.Read(context.Background())
	if err != nil {
		logProcessReceiveFailure("websocket_read", typ, len(data), "", websocket.CloseStatus(err))
		return executionbackend.ProcessFrame{}, ErrRunnerWebSocket
	}
	if typ != websocket.MessageText || int64(len(data)) > s.maxFrameBytes {
		logProcessReceiveFailure("message_shape", typ, len(data), "", -1)
		return executionbackend.ProcessFrame{}, ErrRunnerFrameInvalid
	}
	var wire processWireFrame
	if err := json.Unmarshal(data, &wire); err != nil || len(wire.Type) > 32 || !utf8.ValidString(wire.Message) || len(wire.Message) > maxMessageTextBytes {
		logProcessReceiveFailure("json_shape", typ, len(data), wire.Type, -1)
		return executionbackend.ProcessFrame{}, ErrRunnerFrameInvalid
	}
	if wire.Seq != nil {
		if !executionbackend.ValidSequence(*wire.Seq) {
			logProcessReceiveFailure("sequence_invalid", typ, len(data), wire.Type, -1)
			return executionbackend.ProcessFrame{}, ErrRunnerFrameSequence
		}
		s.seqMu.Lock()
		if *wire.Seq <= s.lastSeq {
			s.seqMu.Unlock()
			logProcessReceiveFailure("sequence_regression", typ, len(data), wire.Type, -1)
			return executionbackend.ProcessFrame{}, ErrRunnerFrameSequence
		}
		s.lastSeq = *wire.Seq
		s.seqMu.Unlock()
	}
	var frame executionbackend.ProcessFrame
	switch wire.Type {
	case "stdout", "stderr":
		bytes, err := decodeBase64(wire.BytesBase64, s.maxFrameBytes)
		if err != nil {
			logProcessReceiveFailure("base64", typ, len(data), wire.Type, -1)
			return executionbackend.ProcessFrame{}, ErrRunnerFrameInvalid
		}
		frame.Seq = wire.Seq
		if wire.Type == "stdout" {
			frame.Stdout = bytes
		} else {
			frame.Stderr = bytes
		}
	case "exit":
		if wire.ExitCode == nil {
			logProcessReceiveFailure("exit_shape", typ, len(data), wire.Type, -1)
			return executionbackend.ProcessFrame{}, ErrRunnerFrameInvalid
		}
		frame.Seq, frame.ExitCode, frame.Message = wire.Seq, wire.ExitCode, wire.Message
	default:
		logProcessReceiveFailure("frame_type", typ, len(data), wire.Type, -1)
		return executionbackend.ProcessFrame{}, ErrRunnerFrameInvalid
	}
	return frame, nil
}

func logProcessReceiveFailure(stage string, messageType websocket.MessageType, messageBytes int, frameType string, closeStatus websocket.StatusCode) {
	slog.Warn("execution runner process stream receive failed",
		"event", "execution_runner.process.receive_failed",
		"stage", stage,
		"message_type", int(messageType),
		"message_bytes", messageBytes,
		"frame_type", frameType,
		"close_status", int(closeStatus),
	)
}

func (s *processStream) Send(ctx context.Context, data []byte) error {
	encoded, err := encodeBase64(data, s.maxFrameBytes)
	if err != nil {
		return err
	}
	return s.write(ctx, processControlFrame{Type: "input", BytesBase64: encoded})
}

func (s *processStream) CloseInput(ctx context.Context) error {
	return s.write(ctx, processControlFrame{Type: "close-input"})
}

func (s *processStream) Signal(ctx context.Context, signal executionbackend.Signal) error {
	if signal != executionbackend.SignalInterrupt && signal != executionbackend.SignalTerminate && signal != executionbackend.SignalKill {
		return ErrRunnerFrameInvalid
	}
	return s.write(ctx, processControlFrame{Type: "signal", Signal: string(signal)})
}

func (s *processStream) Terminate(ctx context.Context) error {
	return s.write(ctx, processControlFrame{Type: "terminate"})
}

func (s *processStream) Kill(ctx context.Context) error {
	return s.write(ctx, processControlFrame{Type: "kill"})
}

func (s *processStream) write(ctx context.Context, frame processControlFrame) error {
	if s == nil || s.conn == nil {
		return ErrRunnerWebSocket
	}
	data, err := json.Marshal(frame)
	if err != nil {
		return ErrRunnerFrameInvalid
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.conn.Write(ctx, websocket.MessageText, data); err != nil {
		return ErrRunnerWebSocket
	}
	return nil
}

func (s *processStream) Close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		if s.stopLifetime != nil {
			s.stopLifetime()
		}
		s.closeErr = s.conn.CloseNow()
	})
	return s.closeErr
}

// StartPTY and AttachPTY implement the workspace runner seam used by the
// durable terminal service. They live beside the process adapter because both
// protocols share the same assignment-bound HTTPS/WSS connection and token.
func (c *Client) StartPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request workspace.RunnerTerminalPTYStartRequest,
) (workspace.RunnerTerminalPTYStartResult, error) {
	if c == nil {
		return workspace.RunnerTerminalPTYStartResult{}, ErrRunnerHTTP
	}
	if strings.TrimSpace(request.AssignmentID) == "" || strings.TrimSpace(request.SessionID) == "" {
		return workspace.RunnerTerminalPTYStartResult{}, ErrRunnerResponseInvalid
	}
	var response terminalStartResponse
	if err := c.doJSON(startCtx, http.MethodPost, c.assignmentPath(executionbackend.ScopeID(request.AssignmentID), "terminals"), terminalStartPayload{
		SessionID:    request.SessionID,
		CWD:          request.CWD,
		ProfileID:    request.ProfileID,
		Cols:         request.Cols,
		Rows:         request.Rows,
		InitialInput: string(request.InitialInput),
	}, &response); err != nil {
		return workspace.RunnerTerminalPTYStartResult{}, err
	}
	terminal := response.Terminal
	if terminal.ID == "" {
		return workspace.RunnerTerminalPTYStartResult{}, ErrRunnerResponseInvalid
	}
	pty, err := c.attachPTY(startCtx, lifetimeCtx, request.AssignmentID, request.SessionID, terminal.ID, nil)
	if err != nil {
		return workspace.RunnerTerminalPTYStartResult{}, err
	}
	return workspace.RunnerTerminalPTYStartResult{
		PTY:       pty,
		PTYID:     terminal.ID,
		CWD:       terminal.CWD,
		Title:     terminal.Title,
		ProfileID: terminal.ProfileID,
	}, nil
}

func (c *Client) AttachPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request workspace.RunnerTerminalPTYAttachRequest,
) (workspace.TerminalPTY, error) {
	if c == nil {
		return nil, ErrRunnerHTTP
	}
	return c.attachPTY(startCtx, lifetimeCtx, request.AssignmentID, request.SessionID, request.PTYID, request.AfterSeq)
}

func (c *Client) attachPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	assignmentID string,
	sessionID string,
	terminalID string,
	afterSeq *int64,
) (workspace.TerminalPTY, error) {
	if strings.TrimSpace(assignmentID) == "" || strings.TrimSpace(sessionID) == "" || strings.TrimSpace(terminalID) == "" {
		return nil, ErrRunnerResponseInvalid
	}
	streamURL := c.websocketURL(executionbackend.ScopeID(assignmentID), "terminals", terminalID, "ws")
	query := streamURL.Query()
	if afterSeq != nil {
		query.Set("afterSeq", formatSequence(*afterSeq))
	}
	streamURL.RawQuery = query.Encode()
	header := http.Header{}
	header.Set("Authorization", "Bearer "+c.bearerToken)
	conn, response, err := websocket.Dial(startCtx, streamURL.String(), &websocket.DialOptions{HTTPClient: c.httpClient, HTTPHeader: header})
	if err != nil {
		if response != nil {
			_ = response.Body.Close()
		}
		return nil, ErrRunnerWebSocket
	}
	conn.SetReadLimit(c.maxFrameBytes)
	stream := &terminalStream{
		client:        c,
		conn:          conn,
		assignmentID:  assignmentID,
		terminalID:    terminalID,
		maxFrameBytes: c.maxFrameBytes,
	}
	stream.stopLifetime = context.AfterFunc(lifetimeCtx, func() {
		terminateCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = stream.Terminate(terminateCtx)
		_ = stream.Close()
	})
	return stream, nil
}

type terminalStartPayload struct {
	SessionID    string `json:"sessionId"`
	CWD          string `json:"cwd,omitempty"`
	ProfileID    string `json:"profileId,omitempty"`
	Cols         int    `json:"cols"`
	Rows         int    `json:"rows"`
	InitialInput string `json:"initialInput,omitempty"`
}

type terminalStartResponse struct {
	Terminal terminalResponse `json:"terminal"`
}

type terminalResponse struct {
	ID        string  `json:"id"`
	CWD       string  `json:"cwd"`
	Title     string  `json:"title"`
	ProfileID *string `json:"profileId"`
}

type terminalWireFrame struct {
	Type        string `json:"type"`
	Seq         *int64 `json:"seq,omitempty"`
	BytesBase64 string `json:"bytesBase64,omitempty"`
	Code        *int   `json:"code,omitempty"`
	Signal      string `json:"signal,omitempty"`
	Message     string `json:"message,omitempty"`
}

type terminalStream struct {
	client        *Client
	conn          *websocket.Conn
	assignmentID  string
	terminalID    string
	maxFrameBytes int64
	writeMu       sync.Mutex
	closeOnce     sync.Once
	closeErr      error
	stopLifetime  func() bool
	seqMu         sync.Mutex
	lastSeq       int64
}

func (s *terminalStream) Recv() (workspace.TerminalPTYFrame, error) {
	if s == nil || s.conn == nil {
		return workspace.TerminalPTYFrame{}, io.EOF
	}
	for {
		typ, data, err := s.conn.Read(context.Background())
		if err != nil {
			return workspace.TerminalPTYFrame{}, ErrRunnerWebSocket
		}
		if typ != websocket.MessageText || int64(len(data)) > s.maxFrameBytes {
			return workspace.TerminalPTYFrame{}, ErrRunnerFrameInvalid
		}
		var wire terminalWireFrame
		if json.Unmarshal(data, &wire) != nil || len(wire.Type) > 32 || len(wire.Message) > maxMessageTextBytes {
			return workspace.TerminalPTYFrame{}, ErrRunnerFrameInvalid
		}
		switch wire.Type {
		case "metadata", "state", "pong":
			continue
		case "output":
			bytes, err := decodeBase64(wire.BytesBase64, s.maxFrameBytes)
			if err != nil {
				return workspace.TerminalPTYFrame{}, ErrRunnerFrameInvalid
			}
			if wire.Seq == nil || !executionbackend.ValidSequence(*wire.Seq) {
				return workspace.TerminalPTYFrame{}, ErrRunnerFrameSequence
			}
			s.seqMu.Lock()
			if *wire.Seq <= s.lastSeq {
				s.seqMu.Unlock()
				return workspace.TerminalPTYFrame{}, ErrRunnerFrameSequence
			}
			s.lastSeq = *wire.Seq
			s.seqMu.Unlock()
			return workspace.TerminalPTYFrame{Output: bytes, Seq: wire.Seq}, nil
		case "exit":
			exit := &workspace.TerminalPTYExit{Code: wire.Code, Message: wire.Message}
			if wire.Signal != "" {
				exit.Signal = &wire.Signal
			}
			return workspace.TerminalPTYFrame{Exit: exit}, nil
		default:
			return workspace.TerminalPTYFrame{}, ErrRunnerFrameInvalid
		}
	}
}

func (s *terminalStream) Write(ctx context.Context, data []byte) error {
	encoded, err := encodeBase64(data, s.maxFrameBytes)
	if err != nil {
		return err
	}
	return s.write(ctx, map[string]any{"data": encoded, "encoding": "binary", "type": "input"})
}

func (s *terminalStream) Resize(ctx context.Context, size workspace.TerminalPTYSize) error {
	return s.write(ctx, map[string]any{"cols": size.Cols, "rows": size.Rows, "type": "resize"})
}

func (s *terminalStream) write(ctx context.Context, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return ErrRunnerFrameInvalid
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.conn.Write(ctx, websocket.MessageText, data); err != nil {
		return ErrRunnerWebSocket
	}
	return nil
}

func (s *terminalStream) Terminate(ctx context.Context) error {
	if s == nil || s.client == nil {
		return ErrRunnerHTTP
	}
	return s.client.doJSON(ctx, http.MethodDelete, s.client.assignmentPath(executionbackend.ScopeID(s.assignmentID), "terminals", s.terminalID), map[string]any{}, &terminalStartResponse{})
}

func (s *terminalStream) Close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		if s.stopLifetime != nil {
			s.stopLifetime()
		}
		s.closeErr = s.conn.CloseNow()
	})
	return s.closeErr
}

func (c *Client) ListBranches(
	ctx context.Context,
	scope agent.RunnerGitScope,
) (agent.RunnerGitBranchesResult, error) {
	var result agent.RunnerGitBranchesResult
	err := c.doJSON(ctx, http.MethodPost, c.assignmentPath(executionbackend.ScopeID(scope.AssignmentID), "git"), gitRequest{
		Operation: "list-branches",
		CWD:       scope.CWD,
	}, &result)
	return result, err
}

func (c *Client) ReadDiff(
	ctx context.Context,
	scope agent.RunnerGitScope,
) (agent.RunnerGitDiffResult, error) {
	var result agent.RunnerGitDiffResult
	err := c.doJSONWithLimit(ctx, http.MethodPost, c.assignmentPath(executionbackend.ScopeID(scope.AssignmentID), "git"), gitRequest{
		Operation: "read-diff",
		CWD:       scope.CWD,
	}, &result, 3<<20)
	return result, err
}

func (c *Client) ResolvePatchSupport(
	ctx context.Context,
	scope agent.RunnerGitScope,
) (agent.RunnerGitPatchSupportResult, error) {
	var result agent.RunnerGitPatchSupportResult
	err := c.doJSON(ctx, http.MethodPost, c.assignmentPath(executionbackend.ScopeID(scope.AssignmentID), "git"), gitRequest{
		Operation: "patch-support",
		CWD:       scope.CWD,
	}, &result)
	return result, err
}

func (c *Client) ApplyPatch(
	ctx context.Context,
	request agent.RunnerGitPatchRequest,
) (agent.RunnerGitApplyPatchResult, error) {
	var result agent.RunnerGitApplyPatchResult
	err := c.doJSONWithLimit(ctx, http.MethodPost, c.assignmentPath(executionbackend.ScopeID(request.Scope.AssignmentID), "git"), gitRequest{
		Operation:   "apply-patch",
		CWD:         request.Scope.CWD,
		Diff:        request.Input.Diff,
		Revert:      request.Input.Revert,
		Atomic:      request.Input.Atomic,
		Target:      string(request.Input.Target),
		AllowBinary: request.Input.AllowBinary,
	}, &result, 3<<20)
	return result, err
}

type gitRequest struct {
	Operation   string `json:"operation"`
	CWD         string `json:"cwd"`
	Diff        string `json:"diff,omitempty"`
	Revert      bool   `json:"revert,omitempty"`
	Atomic      bool   `json:"atomic,omitempty"`
	Target      string `json:"target,omitempty"`
	AllowBinary bool   `json:"allowBinary,omitempty"`
}

func (c *Client) DiscoverProviderModels(
	ctx context.Context,
	request agent.RunnerProviderModelDiscoveryRequest,
) (agent.RunnerProviderModelDiscoveryResult, error) {
	var result agent.RunnerProviderModelDiscoveryResult
	err := c.doJSON(ctx, http.MethodPost, c.assignmentPath(executionbackend.ScopeID(request.AssignmentID), "providers", url.PathEscape(request.Provider), "models"), map[string]any{}, &result)
	return result, err
}

func (c *Client) ProbeProvider(
	ctx context.Context,
	request agentstatus.RunnerProviderProbeRequest,
) (agentstatus.RunnerProviderProbeResult, error) {
	var result agentstatus.RunnerProviderProbeResult
	err := c.doJSON(ctx, http.MethodPost, c.assignmentPath(executionbackend.ScopeID(request.AssignmentID), "providers", url.PathEscape(request.Provider), "probe"), map[string]any{}, &result)
	return result, err
}

func (c *Client) doJSON(ctx context.Context, method, requestPath string, input, output any) error {
	return c.doJSONWithLimit(ctx, method, requestPath, input, output, maxRequestBodyBytes)
}

func (c *Client) doJSONWithLimit(ctx context.Context, method, requestPath string, input, output any, limit int64) error {
	if c.requestTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.requestTimeout)
		defer cancel()
	}
	body, err := json.Marshal(input)
	if err != nil || int64(len(body)) > limit {
		return ErrRunnerResponseInvalid
	}
	request, err := http.NewRequestWithContext(ctx, method, c.httpURL(requestPath), strings.NewReader(string(body)))
	if err != nil {
		return ErrRunnerHTTP
	}
	request.Header.Set("Authorization", "Bearer "+c.bearerToken)
	request.Header.Set("Content-Type", "application/json")
	response, err := c.httpClient.Do(request)
	if err != nil {
		slog.Warn("execution runner HTTP request failed",
			"event", "execution_runner.http_request_failed",
			"method", method,
			"path", request.URL.EscapedPath(),
			"error", err.Error(),
		)
		return ErrRunnerHTTP
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		slog.Warn("execution runner HTTP request returned non-success",
			"event", "execution_runner.http_request_non_success",
			"method", method,
			"path", request.URL.EscapedPath(),
			"status", response.StatusCode,
		)
		return ErrRunnerHTTP
	}
	limited := io.LimitReader(response.Body, limit+1)
	data, err := io.ReadAll(limited)
	if err != nil || int64(len(data)) > limit || json.Unmarshal(data, output) != nil {
		slog.Warn("execution runner HTTP response invalid",
			"event", "execution_runner.http_response_invalid",
			"method", method,
			"path", request.URL.EscapedPath(),
			"status", response.StatusCode,
		)
		return ErrRunnerResponseInvalid
	}
	if process, ok := output.(*processStartResponse); ok && process.ProcessID == "" {
		var object map[string]json.RawMessage
		keys := make([]string, 0)
		if json.Unmarshal(data, &object) == nil {
			keys = make([]string, 0, len(object))
			for key := range object {
				keys = append(keys, key)
			}
			sort.Strings(keys)
		}
		slog.Warn("execution runner process start response omitted identity",
			"event", "execution_runner.process.start_response_shape_invalid",
			"response_bytes", len(data),
			"response_keys", keys,
		)
	}
	return nil
}

func (*Client) assignmentPath(scope executionbackend.ScopeID, parts ...string) string {
	segments := []string{"assignments", url.PathEscape(scope.String())}
	segments = append(segments, parts...)
	return path.Join(segments...)
}

func (c *Client) httpURL(requestPath string) string {
	parsed := c.baseURL
	parsed.Path = path.Join(c.baseURL.Path, requestPath)
	parsed.RawQuery = ""
	return parsed.String()
}

func (c *Client) websocketURL(scope executionbackend.ScopeID, parts ...string) url.URL {
	parsed := c.baseURL
	if parsed.Scheme == "https" {
		parsed.Scheme = "wss"
	}
	parsed.Path = path.Join(c.baseURL.Path, c.assignmentPath(scope, parts...))
	parsed.RawQuery = ""
	return parsed
}

func decodeBase64(value string, maxBytes int64) ([]byte, error) {
	if value == "" {
		return []byte{}, nil
	}
	decoded, err := base64.StdEncoding.DecodeString(value)
	if err != nil || int64(len(decoded)) > maxBytes || base64.StdEncoding.EncodeToString(decoded) != value {
		return nil, ErrRunnerFrameInvalid
	}
	return decoded, nil
}

func encodeBase64(value []byte, maxBytes int64) (string, error) {
	if int64(len(value)) > maxBytes {
		return "", ErrRunnerFrameTooLarge
	}
	return base64.StdEncoding.EncodeToString(value), nil
}

func cloneAttributes(value map[string]string) map[string]string {
	if value == nil {
		return nil
	}
	cloned := make(map[string]string, len(value))
	for key, item := range value {
		cloned[key] = item
	}
	return cloned
}

func cloneStringPointer(value *string) *string {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func formatSequence(value int64) string {
	return strconv.FormatInt(value, 10)
}

func validBearerToken(value string) bool {
	if len(value) > 256 {
		return false
	}
	for _, char := range value {
		alphaNumeric := char >= 'A' && char <= 'Z' ||
			char >= 'a' && char <= 'z' ||
			char >= '0' && char <= '9'
		if !alphaNumeric && !strings.ContainsRune("._~-", char) {
			return false
		}
	}
	return true
}
