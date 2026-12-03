package isolation

import (
	"os"
	"path/filepath"
	"runtime"

	"github.com/soselhost/agent/internal/logger"
	"go.uber.org/zap"
)

type Isolator struct {
	baseWorkdir string
	log         *zap.Logger
}

func New(baseWorkdir string, log *zap.Logger) (*Isolator, error) {
	i := &Isolator{
		baseWorkdir: baseWorkdir,
		log:         log.Named("isolation"),
	}

	// Create base directory with restricted permissions
	if err := os.MkdirAll(baseWorkdir, 0750); err != nil {
		return nil, err
	}

	// Platform-specific hardening
	if err := i.hardenDirectory(baseWorkdir); err != nil {
		i.log.Warn("Failed to harden base directory", zap.Error(err))
	}

	return i, nil
}

func (i *Isolator) Prepare(serverWorkdir string) error {
	i.log.Info("Preparing isolated environment", zap.String("path", serverWorkdir))

	// Create server directory
	if err := os.MkdirAll(serverWorkdir, 0750); err != nil {
		return err
	}

	// Platform-specific isolation
	if runtime.GOOS == "linux" {
		return i.prepareLinux(serverWorkdir)
	} else if runtime.GOOS == "windows" {
		return i.prepareWindows(serverWorkdir)
	}

	return nil
}

func (i *Isolator) prepareLinux(path string) error {
	// Linux hardening:
	// 1. Set restrictive permissions
	// 2. Set noexec, nosuid on mount if possible
	// 3. Use systemd sandboxing (handled at service level)
	// 4. Set up SACLs or AppArmor profile (production)

	// For now, just ensure permissions
	return os.Chmod(path, 0750)
}

func (i *Isolator) prepareWindows(path string) error {
	// Windows hardening:
	// 1. Set SACLs to restrict access to service account
	// 2. Disable inheritance
	// 3. Set up Windows Defender exclusions (if needed)

	// For now, just ensure directory exists
	return nil
}

func (i *Isolator) hardenDirectory(path string) error {
	if runtime.GOOS == "linux" {
		// On Linux, we can set more restrictive defaults
		return os.Chmod(path, 0750)
	}
	return nil
}

func (i *Isolator) Cleanup(serverWorkdir string) error {
	i.log.Info("Cleaning up isolated environment", zap.String("path", serverWorkdir))

	// In production, we might want to:
	// 1. Secure wipe sensitive files
	// 2. Remove temporary files
	// 3. Reset permissions

	return os.RemoveAll(serverWorkdir)
}

func (i *Isolator) ValidatePath(requestedPath string) (string, error) {
	// Resolve and validate path is within base workdir
	absBase, err := filepath.Abs(i.baseWorkdir)
	if err != nil {
		return "", err
	}

	absRequested, err := filepath.Abs(requestedPath)
	if err != nil {
		return "", err
	}

	// Ensure requested path is within base workdir
	rel, err := filepath.Rel(absBase, absRequested)
	if err != nil {
		return "", err
	}

	if rel == ".." || filepath.IsAbs(rel) || len(rel) > 0 && rel[0] == '.' {
		return "", ErrPathTraversal
	}

	return absRequested, nil
}

var ErrPathTraversal = &PathTraversalError{}

type PathTraversalError struct{}

func (e *PathTraversalError) Error() string {
	return "path traversal attempt detected"
}