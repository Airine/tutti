//go:build darwin

package workspace

import (
	"os"

	"golang.org/x/sys/unix"
)

func fixedAssignmentFileRenameNoReplace(
	sourceDirectory *os.File,
	sourceName string,
	targetDirectory *os.File,
	targetName string,
) error {
	return unix.RenameatxNp(
		int(sourceDirectory.Fd()),
		sourceName,
		int(targetDirectory.Fd()),
		targetName,
		unix.RENAME_EXCL|unix.RENAME_NOFOLLOW_ANY,
	)
}
