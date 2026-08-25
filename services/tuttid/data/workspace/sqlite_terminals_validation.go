package workspace

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
)

func normalizeTerminalRuntimeRecord(
	record workspacebiz.TerminalRuntimeRecord,
) (workspacebiz.TerminalRuntimeRecord, error) {
	var err error
	if record.WorkspaceID, err = normalizeTerminalRuntimeIdentifier("workspace id", record.WorkspaceID); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.TerminalID, err = normalizeTerminalRuntimeIdentifier("terminal id", record.TerminalID); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.RunnerPTYID, err = normalizeTerminalRunnerPTYID(record.RunnerPTYID); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.CWD, err = normalizeTerminalRuntimeText("cwd", record.CWD, maxTerminalRuntimeCWDBytes); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.Title, err = normalizeTerminalRuntimeRunes("title", record.Title, maxTerminalRuntimeTitleRunes); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.ProfileID, err = normalizeOptionalTerminalRuntimeText(
		"profile id",
		record.ProfileID,
		maxTerminalRuntimeProfileIDBytes,
	); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	record.RuntimeKind = strings.TrimSpace(record.RuntimeKind)
	if record.RuntimeKind != "vm" {
		return workspacebiz.TerminalRuntimeRecord{}, errors.New("workspace terminal runtime kind must be vm")
	}
	if !record.State.Valid() ||
		record.Cols <= 0 || record.Cols > maxTerminalRuntimeDimension ||
		record.Rows <= 0 || record.Rows > maxTerminalRuntimeDimension ||
		!validTerminalRuntimeSequenceCursor(record.LastSeq) {
		return workspacebiz.TerminalRuntimeRecord{}, errors.New("workspace terminal runtime metadata is invalid")
	}
	if record.CreatedAt, err = normalizeTerminalRuntimeTime("created at", record.CreatedAt); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.UpdatedAt, err = normalizeTerminalRuntimeTime("updated at", record.UpdatedAt); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.UpdatedAt.Before(record.CreatedAt) {
		return workspacebiz.TerminalRuntimeRecord{}, errors.New("workspace terminal runtime timestamps are invalid")
	}
	if record.EndedAt, err = normalizeOptionalTerminalRuntimeTime("ended at", record.EndedAt); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.LastError, err = normalizeOptionalTerminalRuntimeText(
		"last error",
		record.LastError,
		maxTerminalRuntimeErrorBytes,
	); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.ExitSignal, err = normalizeOptionalTerminalRuntimeText(
		"exit signal",
		record.ExitSignal,
		maxTerminalRuntimeSignalBytes,
	); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	if record.State == workspacebiz.TerminalRuntimeStateActive {
		if record.EndedAt != nil || record.LastError != nil ||
			record.ExitCode != nil || record.ExitSignal != nil {
			return workspacebiz.TerminalRuntimeRecord{}, errors.New("active workspace terminal runtime completion is invalid")
		}
		return record, nil
	}
	if record.EndedAt == nil || record.EndedAt.Before(record.CreatedAt) ||
		!record.UpdatedAt.Equal(*record.EndedAt) {
		return workspacebiz.TerminalRuntimeRecord{}, errors.New("ended workspace terminal runtime timestamps are invalid")
	}
	if err := validateTerminalRuntimeCompletion(
		record.State,
		record.LastError,
		record.ExitCode,
		record.ExitSignal,
	); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	return record, nil
}

func normalizeTerminalRuntimeKey(workspaceID string, terminalID string) (string, string, error) {
	workspaceID, err := normalizeTerminalRuntimeIdentifier("workspace id", workspaceID)
	if err != nil {
		return "", "", err
	}
	terminalID, err = normalizeTerminalRuntimeIdentifier("terminal id", terminalID)
	if err != nil {
		return "", "", err
	}
	return workspaceID, terminalID, nil
}

func normalizeTerminalRuntimeIdentifier(field string, value string) (string, error) {
	return normalizeTerminalRuntimeText(field, value, maxTerminalRuntimeIDBytes)
}

// Runner PTY IDs are opaque transport identifiers. In particular, surrounding
// spaces are significant and must survive persistence byte-for-byte.
func normalizeTerminalRunnerPTYID(value string) (string, error) {
	if value == "" || len(value) > maxTerminalRunnerPTYIDBytes ||
		!utf8.ValidString(value) || terminalRuntimeContainsControl(value) {
		return "", errors.New("workspace terminal runtime runner pty id is invalid")
	}
	return value, nil
}

func normalizeTerminalRuntimeText(field string, value string, maxBytes int) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > maxBytes || !utf8.ValidString(value) || terminalRuntimeContainsControl(value) {
		return "", fmt.Errorf("workspace terminal runtime %s is invalid", field)
	}
	return value, nil
}

func normalizeTerminalRuntimeRunes(field string, value string, maxRunes int) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" || utf8.RuneCountInString(value) > maxRunes || !utf8.ValidString(value) || terminalRuntimeContainsControl(value) {
		return "", fmt.Errorf("workspace terminal runtime %s is invalid", field)
	}
	return value, nil
}

func normalizeOptionalTerminalRuntimeText(
	field string,
	value *string,
	maxBytes int,
) (*string, error) {
	if value == nil {
		return nil, nil
	}
	normalized, err := normalizeTerminalRuntimeText(field, *value, maxBytes)
	if err != nil {
		return nil, err
	}
	return &normalized, nil
}

func normalizeTerminalRuntimeTime(field string, value time.Time) (time.Time, error) {
	if value.IsZero() {
		return time.Time{}, fmt.Errorf("workspace terminal runtime %s is required", field)
	}
	millis := value.UTC().UnixMilli()
	if millis < 0 || millis > maxTerminalRuntimeUnixMillis {
		return time.Time{}, fmt.Errorf("workspace terminal runtime %s is invalid", field)
	}
	return time.UnixMilli(millis).UTC(), nil
}

func normalizeOptionalTerminalRuntimeTime(
	field string,
	value *time.Time,
) (*time.Time, error) {
	if value == nil {
		return nil, nil
	}
	normalized, err := normalizeTerminalRuntimeTime(field, *value)
	if err != nil {
		return nil, err
	}
	return &normalized, nil
}

func validateTerminalRuntimeCompletion(
	state workspacebiz.TerminalRuntimeState,
	lastError *string,
	exitCode *int,
	exitSignal *string,
) error {
	if exitCode != nil && (*exitCode < 0 || *exitCode > maxTerminalRuntimeExitCode) {
		return errors.New("workspace terminal runtime exit code is invalid")
	}
	if exitSignal != nil && !validTerminalRuntimeExitSignal(*exitSignal) {
		return errors.New("workspace terminal runtime exit signal is invalid")
	}

	switch state {
	case workspacebiz.TerminalRuntimeStateExited:
		if lastError != nil || exitSignal != nil || (exitCode != nil && *exitCode != 0) {
			return errors.New("exited workspace terminal runtime completion is invalid")
		}
	case workspacebiz.TerminalRuntimeStateFailed:
		if lastError == nil {
			return errors.New("failed workspace terminal runtime reason is required")
		}
		switch *lastError {
		case workspacebiz.TerminalRuntimeFailureStreamLost:
			if exitCode != nil || exitSignal != nil {
				return errors.New("lost workspace terminal stream completion is invalid")
			}
		case workspacebiz.TerminalRuntimeFailureProcessExited:
			// The trusted terminal service may observe only a sanitized failure
			// marker when runner diagnostics or an unknown signal are suppressed.
			// The allowlisted reason is sufficient evidence; optional code/signal
			// fields remain independently bounded above.
		default:
			return errors.New("failed workspace terminal runtime reason is invalid")
		}
	default:
		return errors.New("workspace terminal runtime completion state is invalid")
	}
	return nil
}

func validTerminalRuntimeExitSignal(value string) bool {
	switch value {
	case "SIGABRT", "SIGALRM", "SIGHUP", "SIGINT", "SIGKILL", "SIGPIPE", "SIGQUIT", "SIGTERM":
		return true
	default:
		return false
	}
}

func terminalRuntimeContainsControl(value string) bool {
	for _, char := range value {
		if unicode.IsControl(char) {
			return true
		}
	}
	return false
}

func scanTerminalRuntimeRecord(scanner interface{ Scan(...any) error }) (workspacebiz.TerminalRuntimeRecord, error) {
	var record workspacebiz.TerminalRuntimeRecord
	var profileID, lastError, exitSignal sql.NullString
	var state string
	var createdAt, updatedAt int64
	var endedAt, exitCode sql.NullInt64
	if err := scanner.Scan(
		&record.TerminalID,
		&record.WorkspaceID,
		&record.RunnerPTYID,
		&record.CWD,
		&record.Title,
		&profileID,
		&record.RuntimeKind,
		&state,
		&record.Cols,
		&record.Rows,
		&record.LastSeq,
		&createdAt,
		&updatedAt,
		&endedAt,
		&lastError,
		&exitCode,
		&exitSignal,
	); err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, fmt.Errorf("scan workspace terminal runtime: %w", err)
	}
	record.State = workspacebiz.TerminalRuntimeState(state)
	record.CreatedAt = time.UnixMilli(createdAt).UTC()
	record.UpdatedAt = time.UnixMilli(updatedAt).UTC()
	record.ProfileID = nullableStringPointer(profileID)
	record.EndedAt = nullableTimePointer(endedAt)
	record.LastError = nullableStringPointer(lastError)
	if exitCode.Valid && (exitCode.Int64 < 0 || exitCode.Int64 > maxTerminalRuntimeExitCode) {
		return workspacebiz.TerminalRuntimeRecord{}, errors.New("stored workspace terminal runtime exit code is invalid")
	}
	record.ExitCode = nullableIntPointer(exitCode)
	record.ExitSignal = nullableStringPointer(exitSignal)
	rawRecord := record
	normalized, err := normalizeTerminalRuntimeRecord(record)
	if err != nil {
		return workspacebiz.TerminalRuntimeRecord{}, fmt.Errorf("validate stored workspace terminal runtime: %w", err)
	}
	if !terminalRuntimeRecordStoredExactly(rawRecord, normalized) {
		return workspacebiz.TerminalRuntimeRecord{}, errors.New("stored workspace terminal runtime is not canonical")
	}
	return normalized, nil
}

func terminalRuntimeRecordStoredExactly(
	raw workspacebiz.TerminalRuntimeRecord,
	normalized workspacebiz.TerminalRuntimeRecord,
) bool {
	return raw.WorkspaceID == normalized.WorkspaceID &&
		raw.TerminalID == normalized.TerminalID &&
		raw.RunnerPTYID == normalized.RunnerPTYID &&
		raw.CWD == normalized.CWD &&
		raw.Title == normalized.Title &&
		optionalTerminalRuntimeStringEqual(raw.ProfileID, normalized.ProfileID) &&
		raw.RuntimeKind == normalized.RuntimeKind &&
		raw.State == normalized.State &&
		raw.Cols == normalized.Cols &&
		raw.Rows == normalized.Rows &&
		raw.LastSeq == normalized.LastSeq &&
		raw.CreatedAt.Equal(normalized.CreatedAt) &&
		raw.UpdatedAt.Equal(normalized.UpdatedAt) &&
		optionalTerminalRuntimeTimeEqual(raw.EndedAt, normalized.EndedAt) &&
		optionalTerminalRuntimeStringEqual(raw.LastError, normalized.LastError) &&
		optionalTerminalRuntimeIntEqual(raw.ExitCode, normalized.ExitCode) &&
		optionalTerminalRuntimeStringEqual(raw.ExitSignal, normalized.ExitSignal)
}

func optionalTerminalRuntimeStringEqual(left *string, right *string) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func optionalTerminalRuntimeIntEqual(left *int, right *int) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func optionalTerminalRuntimeTimeEqual(left *time.Time, right *time.Time) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return left.Equal(*right)
}
