package agentruntime

import (
	"context"
	"errors"
	"io"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

// receive owns stream.Recv so lifecycle frames are observed even while an
// adapter is idle and no caller is actively draining Recv. Frames are queued
// for the ProcessConnection consumer. The local queue is bounded independently
// of runnerd's server-side output and process resource quotas.
func (c *runnerProcessConnection) receive() {
	for {
		frame, err := c.stream.Recv()
		if err != nil {
			// A transport failure does not prove the remote process exited. For a
			// started connection, canceling its lifetime requires runnerd to reap the
			// process. For an attached connection, the same cancellation releases
			// only that attachment; the durable process remains runner-owned.
			if c.cancel != nil {
				c.cancel()
			}
			c.closeReceive(executionbackend.WrapRunnerError(
				executionbackend.RunnerOperationProcessReceive,
				err,
			))
			return
		}
		if err := c.acceptSequence(frame.Seq); err != nil {
			c.failSequencePolicy()
			c.closeReceive(executionbackend.WrapRunnerError(
				executionbackend.RunnerOperationProcessReceive,
				err,
			))
			return
		}
		sequence := *frame.Seq
		if err := c.persistRunnerFrame(sequence, frame.ExitCode != nil); err != nil {
			c.failRegistryPolicy(frame.ExitCode != nil)
			c.closeReceive(err)
			return
		}
		c.lastSeq = sequence
		// Stdout carries the provider's structured protocol and must reach the
		// adapter. Runner stderr and lifecycle messages are diagnostic strings;
		// they are deliberately suppressed because downstream adapters may fold
		// them into persisted LastError values.
		processFrame := ProcessFrame{
			Seq:      cloneInt64Pointer(frame.Seq),
			Stdout:   append([]byte(nil), frame.Stdout...),
			ExitCode: cloneRunnerExitCode(frame.ExitCode),
		}
		if runnerQueuedProcessFrameSize(processFrame) > runnerProcessReceiveQueueMaxBytes {
			c.cancelForOutputLimit()
			return
		}
		if !c.enqueueReceive(processFrame) {
			c.cancelForOutputLimit()
			return
		}
		if frame.ExitCode != nil {
			if c.cancel != nil {
				c.cancel()
			}
			c.markDone()
			c.closeReceive(io.EOF)
			return
		}
	}
}

func (c *runnerProcessConnection) acceptSequence(sequence *int64) error {
	if sequence == nil {
		return ErrRunnerProcessSequenceRequired
	}
	if !executionbackend.ValidSequence(*sequence) {
		return ErrRunnerProcessSequenceInvalid
	}
	if *sequence <= c.lastSeq {
		return ErrRunnerProcessSequenceRegression
	}
	return nil
}

func (c *runnerProcessConnection) persistRunnerFrame(
	sequence int64,
	exited bool,
) error {
	if c == nil || isNilRunnerProcessDependency(c.registry) {
		return nil
	}
	registryCtx, cancel := context.WithTimeout(
		context.Background(),
		runnerProcessRegistryTimeout,
	)
	defer cancel()
	now := time.Now().UTC()
	if c.now != nil {
		now = c.now().UTC()
	}
	if exited {
		if err := c.registry.ExitRunnerProcess(registryCtx, RunnerProcessExit{
			AssignmentID:    c.assignmentID,
			LaunchID:        c.identity.LaunchID,
			ProcessID:       c.identity.ProcessID,
			ExpectedLastSeq: c.lastSeq,
			LastSeq:         sequence,
			ExitedAt:        now,
		}); err != nil {
			return ErrRunnerProcessRegistryPersistence
		}
		return nil
	}
	if err := c.registry.CheckpointRunnerProcess(registryCtx, RunnerProcessCheckpoint{
		AssignmentID:    c.assignmentID,
		LaunchID:        c.identity.LaunchID,
		ProcessID:       c.identity.ProcessID,
		ExpectedLastSeq: c.lastSeq,
		LastSeq:         sequence,
		UpdatedAt:       now,
	}); err != nil {
		return ErrRunnerProcessRegistryPersistence
	}
	return nil
}

func (c *runnerProcessConnection) failRegistryPolicy(processExited bool) {
	if c == nil {
		return
	}
	if processExited {
		if c.cancel != nil {
			c.cancel()
		}
		return
	}
	c.failSequencePolicy()
}

func (c *runnerProcessConnection) failSequencePolicy() {
	if c == nil {
		return
	}
	if !c.ownsProcessLifetime && !isNilRunnerProcessStream(c.stream) {
		// There is not yet a recovery consumer that can safely reconstruct an
		// Agent provider protocol after a missing or regressed byte-stream frame.
		// Bound the local wait for a best-effort runner termination request; a
		// concrete runner must independently enforce its process lease and GC.
		terminateCtx, cancelTerminate := context.WithTimeout(context.Background(), runnerProcessPolicyStopTimeout)
		terminateErr := c.stream.Terminate(terminateCtx)
		cancelTerminate()
		if terminateErr != nil {
			killCtx, cancelKill := context.WithTimeout(context.Background(), runnerProcessPolicyStopTimeout)
			_ = c.stream.Kill(killCtx)
			cancelKill()
		}
	}
	if c.cancel != nil {
		c.cancel()
	}
}

func (c *runnerProcessConnection) enqueueReceive(frame ProcessFrame) bool {
	frameBytes := runnerQueuedProcessFrameSize(frame)
	c.recvMu.Lock()
	if c.recvClosed ||
		len(c.recvQueue) >= runnerProcessReceiveQueueMaxFrames ||
		frameBytes > runnerProcessReceiveQueueMaxBytes-c.recvBytes {
		c.recvMu.Unlock()
		return false
	}
	c.recvQueue = append(c.recvQueue, frame)
	c.recvBytes += frameBytes
	c.recvMu.Unlock()
	c.signalReceive()
	return true
}

func (c *runnerProcessConnection) cancelForOutputLimit() {
	c.failSequencePolicy()
	c.closeReceive(ErrRunnerProcessOutputLimit)
}

func (c *runnerProcessConnection) closeReceive(err error) {
	c.recvMu.Lock()
	closedNow := false
	if !c.recvClosed {
		c.recvClosed = true
		c.recvErr = err
		closedNow = true
	}
	c.recvMu.Unlock()
	if closedNow {
		c.recvOnce.Do(func() {
			close(c.recvDone)
		})
	}
	c.signalReceive()
}

func (c *runnerProcessConnection) signalReceive() {
	select {
	case c.recvSignal <- struct{}{}:
	default:
	}
}

func (c *runnerProcessConnection) receiveClosedBeforeExit() bool {
	select {
	case <-c.done:
		return false
	default:
	}
	c.recvMu.Lock()
	defer c.recvMu.Unlock()
	return c.recvClosed
}

func (c *runnerProcessConnection) receivePolicyError() error {
	c.recvMu.Lock()
	defer c.recvMu.Unlock()
	if errors.Is(c.recvErr, ErrRunnerProcessOutputLimit) {
		return ErrRunnerProcessOutputLimit
	}
	return nil
}

func runnerQueuedProcessFrameSize(frame ProcessFrame) int {
	// The runner adapter intentionally strips stderr and lifecycle messages
	// before enqueueing. Only bytes retained for the downstream provider
	// protocol count against the local receive queue budget.
	return len(frame.Stdout)
}

func (c *runnerProcessConnection) CloseInput() error {
	if c == nil || c.stream == nil {
		return nil
	}
	c.inputOnce.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), c.requestControlTimeout())
		defer cancel()
		c.inputErr = executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationProcessInputClose,
			c.stream.CloseInput(ctx),
		)
	})
	return c.inputErr
}

func (c *runnerProcessConnection) Terminate() error {
	if c == nil || c.stream == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.requestControlTimeout())
	defer cancel()
	return executionbackend.WrapRunnerError(
		executionbackend.RunnerOperationProcessTerminate,
		c.stream.Terminate(ctx),
	)
}

func (c *runnerProcessConnection) Kill() error {
	if c == nil || c.stream == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.requestControlTimeout())
	defer cancel()
	return executionbackend.WrapRunnerError(
		executionbackend.RunnerOperationProcessKill,
		c.stream.Kill(ctx),
	)
}

func cloneRunnerExitCode(value *int) *int {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func (c *runnerProcessConnection) markDone() {
	if c == nil || c.done == nil {
		return
	}
	c.doneOnce.Do(func() {
		close(c.done)
	})
}

func (c *runnerProcessConnection) waitDone(timeout time.Duration) bool {
	if c == nil || c.done == nil {
		return true
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-c.done:
		return true
	case <-c.recvDone:
		return true
	case <-timer.C:
		return false
	}
}

var _ GracefulProcessConnection = (*runnerProcessConnection)(nil)
var _ DurableProcessConnection = (*runnerProcessConnection)(nil)
