package workspace

import (
	"testing"
	"time"
)

func TestTerminalSnapshotUsesLatestContiguousOutputSuffix(t *testing.T) {
	t.Parallel()

	session := newSnapshotContinuitySession()
	seqOne := int64(1)
	seqFive := int64(5)
	if err := session.appendOutputFrame("before", &seqOne); err != nil {
		t.Fatalf("append seq 1: %v", err)
	}
	if err := session.appendGap(4); err != nil {
		t.Fatalf("append gap through 4: %v", err)
	}
	if err := session.appendOutputFrame("after", &seqFive); err != nil {
		t.Fatalf("append seq 5: %v", err)
	}

	snapshot := session.outputSnapshot()
	if snapshot.Data != "after" || snapshot.FromSeq == nil || *snapshot.FromSeq != 5 ||
		snapshot.ToSeq == nil || *snapshot.ToSeq != 5 || snapshot.Truncated == nil || !*snapshot.Truncated {
		t.Fatalf("snapshot across middle gap = %#v", snapshot)
	}

	if err := session.appendGap(7); err != nil {
		t.Fatalf("append trailing gap: %v", err)
	}
	snapshot = session.outputSnapshot()
	if snapshot.Data != "" || snapshot.FromSeq != nil || snapshot.ToSeq == nil || *snapshot.ToSeq != 7 ||
		snapshot.Truncated == nil || !*snapshot.Truncated {
		t.Fatalf("snapshot after trailing gap = %#v", snapshot)
	}
}

func TestTerminalSnapshotReassemblesContiguousUTF8BytesWithoutCrossingFrames(t *testing.T) {
	t.Parallel()

	session := newSnapshotContinuitySession()
	seqOne := int64(1)
	seqTwo := int64(2)
	if err := session.appendOutputFrame(string([]byte{0xe4, 0xb8}), &seqOne); err != nil {
		t.Fatalf("append first UTF-8 bytes: %v", err)
	}
	if err := session.appendOutputFrame(string([]byte{0xad}), &seqTwo); err != nil {
		t.Fatalf("append final UTF-8 byte: %v", err)
	}

	snapshot := session.outputSnapshot()
	if snapshot.Data != "中" || snapshot.FromSeq == nil || *snapshot.FromSeq != 1 ||
		snapshot.ToSeq == nil || *snapshot.ToSeq != 2 || snapshot.Truncated == nil || *snapshot.Truncated {
		t.Fatalf("contiguous UTF-8 snapshot = %#v", snapshot)
	}
}

func newSnapshotContinuitySession() *terminalRuntimeSession {
	return &terminalRuntimeSession{
		cols:        80,
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-snapshot-continuity",
		rows:        24,
		runtimeKind: TerminalRuntimeKindVM,
		status:      TerminalStatusRunning,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
}
