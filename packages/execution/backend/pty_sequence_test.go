package executionbackend

import (
	"errors"
	"testing"
)

func TestExecutionSequenceSafeIntegerBounds(t *testing.T) {
	t.Parallel()

	sequenceTests := []struct {
		value int64
		valid bool
	}{
		{value: -1},
		{value: 0},
		{value: 1, valid: true},
		{value: MaxSequence, valid: true},
		{value: MaxSequence + 1},
	}
	for _, test := range sequenceTests {
		if got := ValidSequence(test.value); got != test.valid {
			t.Errorf("ValidSequence(%d) = %t, want %t", test.value, got, test.valid)
		}
	}

	cursorTests := []struct {
		value int64
		valid bool
	}{
		{value: -1},
		{value: 0, valid: true},
		{value: 1, valid: true},
		{value: MaxSequence, valid: true},
		{value: MaxSequence + 1},
	}
	for _, test := range cursorTests {
		if got := ValidSequenceCursor(test.value); got != test.valid {
			t.Errorf("ValidSequenceCursor(%d) = %t, want %t", test.value, got, test.valid)
		}
	}
}

func TestPTYAttachRequestRejectsCursorAboveSafeIntegerMaximum(t *testing.T) {
	t.Parallel()

	afterSeq := MaxSequence + 1
	err := (PTYAttachRequest{
		ScopeID:          "assignment-1",
		RuntimeSessionID: "terminal-1",
		PTYID:            "pty-1",
		AfterSeq:         &afterSeq,
	}).Validate()
	if !errors.Is(err, ErrPTYAfterSeqInvalid) {
		t.Fatalf("PTYAttachRequest.Validate() error = %v, want %v", err, ErrPTYAfterSeqInvalid)
	}
}
