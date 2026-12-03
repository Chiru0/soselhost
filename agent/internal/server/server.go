package server

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/soselhost/agent/internal/isolation"
	"github.com/soselhost/agent/internal/logger"
	"go.uber.org/zap"
)

type Manager struct {
	workdir  string
	isolator *isolation.Isolator
	log      *zap.Logger

	mu       sync.RWMutex
	servers  map[string]*ServerProcess
	consoles map[string]chan string // serverID -> console output channel
}

type ServerProcess struct {
	ID          string
	Cmd         *exec.Cmd
	StdoutPipe  io.ReadCloser
	StdinPipe   io.WriteCloser
	StartTime   time.Time
	Workdir     string
	Status      string
	PlayersOnline int
	TPS         float64
	MemoryUsedMB int
	PID         int
}

type ServerStatus struct {
	PID            int
	PlayersOnline  int
	TPS            float64
	MemoryUsedMB   int
	StartTime      time.Time
	Status         string
}

func New(workdir string, isolator *isolation.Isolator, log *zap.Logger) (*Manager, error) {
	m := &Manager{
		workdir:  workdir,
		isolator: isolator,
		log:      log.Named("server"),
		servers:  make(map[string]*ServerProcess),
		consoles: make(map[string]chan string),
	}
	return m, nil
}

func (m *Manager) Start(serverID, workdir string, config map[string]interface{}) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if _, exists := m.servers[serverID]; exists {
		return fmt.Errorf("server %s already exists", serverID)
	}

	m.log.Info("Starting server", zap.String("server_id", serverID), zap.String("workdir", workdir))

	// Prepare server files (download JAR, create eula.txt, server.properties)
	if err := m.prepareServerFiles(serverID, workdir, config); err != nil {
		return fmt.Errorf("failed to prepare server files: %w", err)
	}

	// Get JVM args
	jvmArgs := "-Xms2G -Xmx4G -XX:+UseG1GC"
	if args, ok := config["jvmArgs"].(string); ok && args != "" {
		jvmArgs = args
	}

	// Get server jar
	serverJar := "server.jar"
	if jar, ok := config["serverJarUrl"].(string); ok && jar != "" {
		// In production, download the JAR
		serverJar = filepath.Base(jar)
	}

	// Get server properties
	serverProps := make(map[string]string)
	if props, ok := config["serverProperties"].(map[string]interface{}); ok {
		for k, v := range props {
			if sv, ok := v.(string); ok {
				serverProps[k] = sv
			}
		}
	}

	// Write server.properties
	if err := m.writeServerProperties(workdir, serverProps); err != nil {
		return fmt.Errorf("failed to write server.properties: %w", err)
	}

	// Build command
	javaCmd := "java"
	args := strings.Fields(jvmArgs)
	args = append(args, "-jar", serverJar, "nogui")

	cmd := exec.CommandContext(context.Background(), javaCmd, args...)
	cmd.Dir = workdir

	// Set up pipes
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("failed to create stdout pipe: %w", err)
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("failed to create stdin pipe: %w", err)
	}

	stderr, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("failed to create stderr pipe: %w", err)
	}

	// Start process
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to start server: %w", err)
	}

	proc := &ServerProcess{
		ID:         serverID,
		Cmd:        cmd,
		StdoutPipe: stdout,
		StdinPipe:  stdin,
		StartTime:  time.Now(),
		Workdir:    workdir,
		Status:     "starting",
		PID:        cmd.Process.Pid,
	}

	m.servers[serverID] = proc
	m.consoles[serverID] = make(chan string, 100)

	// Start output readers
	go m.readOutput(serverID, stdout, false)
	go m.readOutput(serverID, stderr, true)

	// Wait a bit for server to start
	go m.waitForServerReady(serverID)

	return nil
}

func (m *Manager) prepareServerFiles(serverID, workdir string, config map[string]interface{}) error {
	// Create workdir
	if err := os.MkdirAll(workdir, 0750); err != nil {
		return err
	}

	// Create eula.txt
	eulaPath := filepath.Join(workdir, "eula.txt")
	if _, err := os.Stat(eulaPath); os.IsNotExist(err) {
		if err := os.WriteFile(eulaPath, []byte("eula=true\n"), 0644); err != nil {
			return err
		}
	}

	// Download server JAR if needed (placeholder)
	serverJar := filepath.Join(workdir, "server.jar")
	if _, err := os.Stat(serverJar); os.IsNotExist(err) {
		m.log.Info("Server JAR not found, would download in production", zap.String("path", serverJar))
		// In production: download from config["serverJarUrl"]
		// For now, create a placeholder
		if err := os.WriteFile(serverJar, []byte("placeholder"), 0644); err != nil {
			return err
		}
	}

	return nil
}

func (m *Manager) writeServerProperties(workdir string, props map[string]string) error {
	path := filepath.Join(workdir, "server.properties")

	// Default properties
	defaults := map[string]string{
		"server-port":           "25565",
		"max-players":           "30",
		"motd":                  "SOSELHOST Server",
		"online-mode":           "true",
		"enable-command-block":  "false",
		"spawn-protection":      "16",
		"view-distance":         "10",
		"simulation-distance":   "10",
	}

	// Merge with provided properties
	for k, v := range props {
		defaults[k] = v
	}

	var lines []string
	for k, v := range defaults {
		lines = append(lines, fmt.Sprintf("%s=%s", k, v))
	}

	return os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0644)
}

func (m *Manager) readOutput(serverID string, reader io.Reader, isStderr bool) {
	scanner := bufio.NewScanner(reader)
	for scanner.Scan() {
		line := scanner.Text()

		// Send to console channel
		if ch, ok := m.consoles[serverID]; ok {
			select {
			case ch <- line:
			default:
				// Channel full, drop oldest
				select {
				case <-ch:
				default:
				}
				ch <- line
			}
		}

		// Parse for player count, TPS, memory (simplified)
		m.parseServerOutput(serverID, line)
	}
}

func (m *Manager) parseServerOutput(serverID, line string) {
	m.mu.RLock()
	proc, ok := m.servers[serverID]
	m.mu.RUnlock()

	if !ok {
		return
	}

	// Update status based on output
	if strings.Contains(line, "Done") && strings.Contains(line, "For help, type") {
		m.mu.Lock()
		proc.Status = "running"
		m.mu.Unlock()
	}

	// Parse player count (simplified)
	if strings.Contains(line, "joined the game") || strings.Contains(line, "left the game") {
		// In production, query server for actual count via RCON
	}

	// Parse TPS (from Spark or similar plugin output)
	if strings.Contains(line, "TPS") || strings.Contains(line, "tps") {
		// Parse TPS value
	}

	// Parse memory (from GC logs or /metrics endpoint)
}

func (m *Manager) waitForServerReady(serverID string) {
	// Wait for server to be ready (up to 60 seconds)
	for i := 0; i < 60; i++ {
		time.Sleep(time.Second)

		m.mu.RLock()
		proc, ok := m.servers[serverID]
		m.mu.RUnlock()

		if !ok {
			return
		}

		if proc.Status == "running" {
			return
		}
	}
}

func (m *Manager) Stop(serverID string, timeout time.Duration) error {
	m.mu.Lock()
	proc, ok := m.servers[serverID]
	m.mu.Unlock()

	if !ok {
		return fmt.Errorf("server %s not found", serverID)
	}

	m.log.Info("Stopping server", zap.String("server_id", serverID))

	// Send stop command
	if proc.StdinPipe != nil {
		proc.StdinPipe.Write([]byte("stop\n"))
	}

	// Wait for process to exit
	done := make(chan error, 1)
	go func() {
		done <- proc.Cmd.Wait()
	}()

	select {
	case err := <-done:
		m.mu.Lock()
		delete(m.servers, serverID)
		delete(m.consoles, serverID)
		m.mu.Unlock()
		return err
	case <-time.After(timeout):
		// Force kill
		return m.Kill(serverID)
	}
}

func (m *Manager) Kill(serverID string) error {
	m.mu.Lock()
	proc, ok := m.servers[serverID]
	m.mu.Unlock()

	if !ok {
		return fmt.Errorf("server %s not found", serverID)
	}

	m.log.Warn("Killing server", zap.String("server_id", serverID))

	if proc.Cmd.Process != nil {
		if err := proc.Cmd.Process.Kill(); err != nil {
			return err
		}
	}

	m.mu.Lock()
	delete(m.servers, serverID)
	delete(m.consoles, serverID)
	m.mu.Unlock()

	return nil
}

func (m *Manager) Restart(serverID string, timeout time.Duration) error {
	if err := m.Stop(serverID, timeout); err != nil {
		return err
	}

	// Get workdir and config before stopping
	m.mu.RLock()
	proc, ok := m.servers[serverID]
	m.mu.RUnlock()

	if !ok {
		return fmt.Errorf("server %s not found after stop", serverID)
	}

	// Note: In production, we'd need to persist config and re-read it
	// For now, this is a simplified restart
	return m.Start(serverID, proc.Workdir, map[string]interface{}{
		"workdir": proc.Workdir,
	})
}

func (m *Manager) SendCommand(serverID, command string) (string, int, error) {
	m.mu.RLock()
	proc, ok := m.servers[serverID]
	m.mu.RUnlock()

	if !ok {
		return "", -1, fmt.Errorf("server %s not found", serverID)
	}

	if proc.Status != "running" {
		return "", -1, fmt.Errorf("server not running")
	}

	if proc.StdinPipe == nil {
		return "", -1, fmt.Errorf("no stdin pipe available")
	}

	// Send command
	if _, err := proc.StdinPipe.Write([]byte(command + "\n")); err != nil {
		return "", -1, err
	}

	// Read response from console (with timeout)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	select {
	case output := <-m.consoles[serverID]:
		return output, 0, nil
	case <-ctx.Done():
		return "", -1, fmt.Errorf("command timeout")
	}
}

func (m *Manager) ListFiles(serverID, relPath string) ([]map[string]interface{}, error) {
	m.mu.RLock()
	proc, ok := m.servers[serverID]
	m.mu.RUnlock()

	if !ok {
		return nil, fmt.Errorf("server %s not found", serverID)
	}

	fullPath := filepath.Join(proc.Workdir, relPath)

	entries, err := os.ReadDir(fullPath)
	if err != nil {
		return nil, err
	}

	var files []map[string]interface{}
	for _, e := range entries {
		info, _ := e.Info()
		files = append(files, map[string]interface{}{
			"name":    e.Name(),
			"path":    filepath.Join(relPath, e.Name()),
			"size":    info.Size(),
			"modTime": info.ModTime().Unix(),
			"isDir":   e.IsDir(),
		})
	}

	return files, nil
}

func (m *Manager) UpdateProperties(serverID string, properties map[string]interface{}) error {
	m.mu.RLock()
	proc, ok := m.servers[serverID]
	m.mu.RUnlock()

	if !ok {
		return fmt.Errorf("server %s not found", serverID)
	}

	// Convert to string map
	props := make(map[string]string)
	for k, v := range properties {
		if sv, ok := v.(string); ok {
			props[k] = sv
		}
	}

	if err := m.writeServerProperties(proc.Workdir, props); err != nil {
		return err
	}

	// If running, send reload command
	if proc.Status == "running" && proc.StdinPipe != nil {
		proc.StdinPipe.Write([]byte("reload\n"))
	}

	return nil
}

func (m *Manager) GetStatus(serverID string) (*ServerStatus, error) {
	m.mu.RLock()
	proc, ok := m.servers[serverID]
	m.mu.RUnlock()

	if !ok {
		return nil, fmt.Errorf("server %s not found", serverID)
	}

	return &ServerStatus{
		PID:            proc.PID,
		PlayersOnline:  proc.PlayersOnline,
		TPS:            proc.TPS,
		MemoryUsedMB:   proc.MemoryUsedMB,
		StartTime:      proc.StartTime,
		Status:         proc.Status,
	}, nil
}

func (m *Manager) GetConsoleOutput(serverID string) (<-chan string, error) {
	m.mu.RLock()
	ch, ok := m.consoles[serverID]
	m.mu.RUnlock()

	if !ok {
		return nil, fmt.Errorf("server %s not found", serverID)
	}

	return ch, nil
}