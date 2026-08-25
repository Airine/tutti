//go:build darwin

package workspace

import (
	"os"

	"golang.org/x/sys/unix"
)

func fixedAssignmentFileMountIdentity(file *os.File) (uint64, error) {
	if file == nil {
		return 0, ErrFixedAssignmentFileRootInvalid
	}
	var stat unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &stat); err != nil {
		return 0, err
	}
	return uint64(stat.Dev), nil
}

// macOS is used for local development of the public daemon, while enterprise
// assignment VMs run Linux. The service and adapter read-only fences remain
// active here, but this build does not claim kernel mount-read-only validation.
func fixedAssignmentFileValidateReadOnlyMount(file *os.File) (bool, error) {
	if file == nil {
		return false, ErrFixedAssignmentFileRootInvalid
	}
	return false, nil
}

func fixedAssignmentFileValidateKernelPath(root *os.File, _ string) error {
	if root == nil {
		return ErrFixedAssignmentFileRootInvalid
	}
	return nil
}

func fixedAssignmentFileOpenNoFollow(
	parent *os.File,
	name string,
	flags int,
	perm os.FileMode,
) (*os.File, error) {
	if parent == nil {
		return nil, ErrFixedAssignmentFileRootInvalid
	}
	fd, err := unix.Openat(
		int(parent.Fd()),
		name,
		flags|unix.O_CLOEXEC|unix.O_NOFOLLOW,
		uint32(perm.Perm()),
	)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), name)
	if file == nil {
		_ = unix.Close(fd)
		return nil, ErrFixedAssignmentFileRootInvalid
	}
	return file, nil
}

func fixedAssignmentFileMkdirAt(parent *os.File, name string, perm os.FileMode) error {
	if parent == nil {
		return ErrFixedAssignmentFileRootInvalid
	}
	return unix.Mkdirat(int(parent.Fd()), name, uint32(perm.Perm()))
}

func fixedAssignmentFileRemoveAt(parent *os.File, name string, directory bool) error {
	if parent == nil {
		return ErrFixedAssignmentFileRootInvalid
	}
	flags := 0
	if directory {
		flags = unix.AT_REMOVEDIR
	}
	return unix.Unlinkat(int(parent.Fd()), name, flags)
}

func fixedAssignmentFileNonblockFlag() int {
	return unix.O_NONBLOCK
}
