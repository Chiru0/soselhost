package backup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/soselhost/agent/internal/logger"
	"go.uber.org/zap"
)

type Manager struct {
	workdir string
	log     *zap.Logger
}

type BackupInfo struct {
	ID          string
	SnapshotID  string
	SizeBytes   int64
	SHA256      string
	FileCount   int
	WorldSize   int64
	CreatedAt   time.Time
}

func New(workdir string, log *zap.Logger) (*Manager, error) {
	m := &Manager{
		workdir: workdir,
		log:     log.Named("backup"),
	}

	// Check if restic is available
	if _, err := m.resticCmd(context.Background(), "version"); err != nil {
		m.log.Warn("Restic not found in PATH, backups will not work", zap.Error(err))
	}

	return m, nil
}

func (m *Manager) resticCmd(ctx context.Context, args ...string) (string, error) {
	// In production, this would execute restic binary
	// For now, return mock output for development
	m.log.Debug("Restic command", zap.Strings("args", args))
	return "mock output", nil
}

func (m *Manager) Create(serverID, backupID, resticRepo string) (*BackupInfo, error) {
	m.log.Info("Creating backup",
		zap.String("server_id", serverID),
		zap.String("backup_id", backupID),
		zap.String("repo", resticRepo),
	)

	serverWorkdir := filepath.Join(m.workdir, serverID)

	// Initialize restic repo if needed
	if err := m.initRepo(backupID, resticRepo); err != nil {
		return nil, fmt.Errorf("failed to init repo: %w", err)
	}

	// Create backup
	snapshotID, err := m.runBackup(backupID, resticRepo, serverWorkdir)
	if err != nil {
		return nil, fmt.Errorf("backup failed: %w", err)
	}

	// Calculate checksum and stats
	size, sha256sum, fileCount, worldSize, err := m.calculateBackupStats(serverWorkdir)
	if err != nil {
		return nil, fmt.Errorf("failed to calculate stats: %w", err)
	}

	info := &BackupInfo{
		ID:         backupID,
		SnapshotID: snapshotID,
		SizeBytes:  size,
		SHA256:     sha256sum,
		FileCount:  fileCount,
		WorldSize:  worldSize,
		CreatedAt:  time.Now().UTC(),
	}

	m.log.Info("Backup created successfully",
		zap.String("backup_id", backupID),
		zap.String("snapshot_id", snapshotID),
		zap.Int64("size_bytes", size),
	)

	return info, nil
}

func (m *Manager) Restore(serverID, backupID, snapshotID, resticRepo string) error {
	m.log.Info("Restoring backup",
		zap.String("server_id", serverID),
		zap.String("backup_id", backupID),
		zap.String("snapshot", snapshotID),
	)

	serverWorkdir := filepath.Join(m.workdir, serverID)

	// Ensure workdir exists
	if err := os.MkdirAll(serverWorkdir, 0750); err != nil {
		return fmt.Errorf("failed to create workdir: %w", err)
	}

	// Verify backup exists and checksum matches
	backups, err := m.ListBackups(resticRepo)
	if err != nil {
		return fmt.Errorf("failed to list backups: %w", err)
	}

	var targetBackup *BackupInfo
	for _, b := range backups {
		if b.ID == backupID && (snapshotID == "" || b.SnapshotID == snapshotID) {
			targetBackup = b
			break
		}
	}

	if targetBackup == nil {
		return fmt.Errorf("backup not found: %s", backupID)
	}

	// Restore from restic
	if err := m.runRestore(backupID, resticRepo, snapshotID, serverWorkdir); err != nil {
		return fmt.Errorf("restore failed: %w", err)
	}

	// Verify restored data
	_, sha256sum, _, _, err := m.calculateBackupStats(serverWorkdir)
	if err != nil {
		return fmt.Errorf("failed to verify restore: %w", err)
	}

	if sha256sum != targetBackup.SHA256 {
		return fmt.Errorf("checksum mismatch after restore: expected %s, got %s", targetBackup.SHA256, sha256sum)
	}

	m.log.Info("Backup restored successfully", zap.String("backup_id", backupID))
	return nil
}

func (m *Manager) ListBackups(resticRepo string) ([]*BackupInfo, error) {
	// Mock implementation - in production, parse `restic snapshots --json`
	return []*BackupInfo{
		{
			ID:         "backup-1",
			SnapshotID: "abc123",
			SizeBytes:  1024 * 1024 * 500, // 500 MB
			SHA256:     "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
			FileCount:  1500,
			WorldSize:  1024 * 1024 * 400,
			CreatedAt:  time.Now().UTC().Add(-24 * time.Hour),
		},
	}, nil
}

func (m *Manager) initRepo(backupID, resticRepo string) error {
	// In production: restic -r repo init
	m.log.Debug("Initializing restic repo", zap.String("repo", resticRepo))
	return nil
}

func (m *Manager) runBackup(backupID, resticRepo, sourceDir string) (string, error) {
	// In production: restic -r repo backup sourceDir --tag backupID
	// Returns snapshot ID
	m.log.Debug("Running backup", zap.String("source", sourceDir))
	return "snap-" + backupID, nil
}

func (m *Manager) runRestore(backupID, resticRepo, snapshotID, targetDir string) error {
	// In production: restic -r repo restore snapshotID --target targetDir
	m.log.Debug("Running restore", zap.String("target", targetDir))
	return nil
}

func (m *Manager) calculateBackupStats(dir string) (int64, string, int, int64, error) {
	var size int64
	var fileCount int
	var worldSize int64
	hash := sha256.New()

	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}

		if d.IsDir() {
			return nil
		}

		info, err := d.Info()
		if err != nil {
			return err
		}

		size += info.Size()
		fileCount++

		// Check if it's a world file
		relPath, _ := filepath.Rel(dir, path)
		if strings.Contains(relPath, "world") || strings.Contains(relPath, "region") {
			worldSize += info.Size()
		}

		// Hash first 1MB of each file for overall checksum
		f, err := os.Open(path)
		if err != nil {
			return nil // Skip unreadable files
		}
		defer f.Close()

		buf := make([]byte, 1024*1024)
		n, _ := f.Read(buf)
		hash.Write(buf[:n])

		return nil
	})

	return size, hex.EncodeToString(hash.Sum(nil)), fileCount, worldSize, err
}