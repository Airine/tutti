//go:build !linux && !darwin

package workspace

import (
	"fmt"
	"os"
)

func fixedAssignmentFileRenameNoReplace(*os.File, string, *os.File, string) error {
	return fmt.Errorf("%w: fd-relative rename is unsupported on this platform", ErrFixedAssignmentFileRootInvalid)
}
