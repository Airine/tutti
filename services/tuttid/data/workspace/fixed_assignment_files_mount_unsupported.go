//go:build !linux && !darwin

package workspace

import (
	"fmt"
	"os"
)

func fixedAssignmentFileMountIdentity(*os.File) (uint64, error) {
	return 0, fmt.Errorf("%w: mount identity is unsupported on this platform", ErrFixedAssignmentFileRootInvalid)
}

func fixedAssignmentFileValidateReadOnlyMount(file *os.File) (bool, error) {
	if file == nil {
		return false, ErrFixedAssignmentFileRootInvalid
	}
	return false, nil
}

func fixedAssignmentFileValidateKernelPath(*os.File, string) error {
	return ErrFixedAssignmentFileRootInvalid
}

func fixedAssignmentFileOpenNoFollow(*os.File, string, int, os.FileMode) (*os.File, error) {
	return nil, ErrFixedAssignmentFileRootInvalid
}

func fixedAssignmentFileMkdirAt(*os.File, string, os.FileMode) error {
	return ErrFixedAssignmentFileRootInvalid
}

func fixedAssignmentFileRemoveAt(*os.File, string, bool) error {
	return ErrFixedAssignmentFileRootInvalid
}

func fixedAssignmentFileNonblockFlag() int {
	return 0
}
