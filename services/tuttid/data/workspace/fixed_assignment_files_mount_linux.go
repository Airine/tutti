//go:build linux

package workspace

import (
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

func fixedAssignmentFileMountIdentity(file *os.File) (uint64, error) {
	if file == nil {
		return 0, ErrFixedAssignmentFileRootInvalid
	}
	var stat unix.Statx_t
	if err := unix.Statx(
		int(file.Fd()),
		"",
		unix.AT_EMPTY_PATH|unix.AT_NO_AUTOMOUNT,
		unix.STATX_MNT_ID,
		&stat,
	); err != nil {
		return 0, err
	}
	if stat.Mask&unix.STATX_MNT_ID == 0 {
		return 0, fmt.Errorf("%w: kernel did not report mount id", errFixedAssignmentMountBoundary)
	}
	return stat.Mnt_id, nil
}

func fixedAssignmentFileValidateReadOnlyMount(file *os.File) (bool, error) {
	if file == nil {
		return true, ErrFixedAssignmentFileRootInvalid
	}
	var stat unix.Statfs_t
	if err := unix.Fstatfs(int(file.Fd()), &stat); err != nil {
		return true, err
	}
	if stat.Flags&unix.ST_RDONLY == 0 {
		return true, ErrFixedAssignmentReadOnlyMountRequired
	}
	return true, nil
}

func fixedAssignmentFileValidateKernelPath(root *os.File, relative string) error {
	if root == nil {
		return ErrFixedAssignmentFileRootInvalid
	}
	how := &unix.OpenHow{
		Flags: uint64(unix.O_PATH | unix.O_CLOEXEC),
		Resolve: uint64(
			unix.RESOLVE_BENEATH |
				unix.RESOLVE_NO_MAGICLINKS |
				unix.RESOLVE_NO_XDEV,
		),
	}
	fd, err := unix.Openat2(int(root.Fd()), relative, how)
	if err != nil {
		if err == unix.EXDEV || err == unix.ELOOP {
			return errFixedAssignmentMountBoundary
		}
		return err
	}
	return unix.Close(fd)
}

// fixedAssignmentFileOpenNoFollow opens exactly name below an already-pinned
// directory descriptor. Unlike os.Root.OpenFile, this helper never asks the Go
// root resolver to follow a final symlink. Mutation and recursive-copy paths
// use it after selecting their parent so a concurrent entry replacement cannot
// redirect the operation to another in-root target.
func fixedAssignmentFileOpenNoFollow(
	parent *os.File,
	name string,
	flags int,
	perm os.FileMode,
) (*os.File, error) {
	if parent == nil {
		return nil, ErrFixedAssignmentFileRootInvalid
	}
	how := &unix.OpenHow{
		Flags: uint64(flags | unix.O_CLOEXEC | unix.O_NOFOLLOW),
		Mode:  uint64(perm.Perm()),
		Resolve: uint64(
			unix.RESOLVE_BENEATH |
				unix.RESOLVE_NO_MAGICLINKS |
				unix.RESOLVE_NO_SYMLINKS |
				unix.RESOLVE_NO_XDEV,
		),
	}
	fd, err := unix.Openat2(int(parent.Fd()), name, how)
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
