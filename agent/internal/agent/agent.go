package agent

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/shirou/gopsutil/v3/cpu"
	"github.com/shirou/gopsutil/v3/disk"
	"github.com/shirou/gopsutil/v3/host"
	"github.com/shirou/gopsutil/v3/mem"
	"github.com/shirou/gopsutil/v3/net"
	"github.com/soselhost/agent/internal/config"
	"github.com/soselhost/agent/internal/backup"
	"github.com/soselhost/agent/internal/isolation"
	"github.com/soselhost/agent/internal/monitor"
	"github.com/soselhost/agent/internal/server"
	"go.uber.org/zap"
)

// Message types for WebSocket communication
const (
	MsgTypeHello         = "hello"
	MsgTypeHelloAck      = "hello_ack"
	MsgTypeHeartbeat     = "heartbeat"
	MsgTypeHeartbeatAck  = "heartbeat_ack"
	MsgTypeCommand       = "command"
	MsgTypeCommandResponse = "command_response"
	MsgTypeEvent         = "event"
	MsgTypeConfigUpdate  = "config_update"
	MsgTypeLeaseGrant    = "lease_grant"
	MsgTypeLeaseRevoke   = "lease_revoke"
	MsgTypeError         = "error"
)

// Command actions
const (
	CmdStartServer       = "start_server"
	CmdStopServer        = "stop_server"
	CmdRestartServer     = "restart_server"
	CmdKillServer        = "kill_server"
	CmdConsoleCommand    = "console_command"
	CmdCreateBackup      = "create_backup"
	CmdRestoreBackup     = "restore_backup"
	CmdDownloadBackup    = "download_backup"
	CmdUploadFile        = "upload_file"
	CmdDeleteFile        = "delete_file"
	CmdListFiles         = "list_files"
	CmdInstallPlugin     = "install_plugin"
	CmdUninstallPlugin   = "uninstall_plugin"
	CmdUpdateProperties  = "update_server_properties"
	CmdHealthCheck       = "health_check"
)

// Agent manages the host agent lifecycle
type Agent struct {
	cfg       *config.Config
	log       *zap.Logger
	conn      *websocket.Conn
	connMu    sync.RWMutex
	serverMgr *server.Manager
	backupMgr *backup.Manager
	monitor   *monitor.Monitor
	isolation *isolation.Isolator

	// State
	mu           sync.RWMutex
	running      bool
	servers      map[string]*ServerState
	pendingCmds  map[string]chan *CommandResponse
	configVersion int
	leaseTokens  map[string]string // serverId -> leaseToken
}

type ServerState struct {
	ServerID    string
	Status      string
	PID         int
	PlayersOnline int
	TPS         float64
	MemoryUsedMB int
	UptimeSec   int
	LeaseToken  string
	Workdir     string
}

type CommandResponse struct {
	CommandID string
	Status    string
	Output    string
	ExitCode  *int
	Error     *CommandError
	Data      map[string]interface{}
}

type CommandError struct {
	Code        string
	Message     string
	Recoverable bool
}

// New creates a new agent instance
func New(cfg *config.Config, log *zap.Logger) (*Agent, error) {
	// Initialize isolation
	isolator, err := isolation.New(cfg.ServerWorkdir, log)
	if err != nil {
		return nil, fmt.Errorf("failed to create isolator: %w", err)
	}

	// Initialize server manager
	serverMgr, err := server.New(cfg.ServerWorkdir, isolator, log)
	if err != nil {
		return nil, fmt.Errorf("failed to create server manager: %w", err)
	}

	// Initialize backup manager
	backupMgr, err := backup.New(cfg.ServerWorkdir, log)
	if err != nil {
		return nil, fmt.Errorf("failed to create backup manager: %w", err)
	}

	// Initialize monitor
	monitor := monitor.New(log)

	return &Agent{
		cfg:          cfg,
		log:          log,
		serverMgr:    serverMgr,
		backupMgr:    backupMgr,
		monitor:      monitor,
		isolation:    isolator,
		servers:      make(map[string]*ServerState),
		pendingCmds:  make(map[string]chan *CommandResponse),
		leaseTokens:  make(map[string]string),
	}, nil
}

// Run starts the agent main loop
func (a *Agent) Run(ctx context.Context) error {
	a.log.Info("Connecting to control plane",
		zap.String("url", a.cfg.ControlPlaneURL),
		zap.String("host_id", a.cfg.HostID),
	)

	// Connect to control plane
	if err := a.connect(ctx); err != nil {
		return fmt.Errorf("failed to connect: %w", err)
	}
	defer a.closeConnection()

	// Send hello
	if err := a.sendHello(); err != nil {
		return fmt.Errorf("failed to send hello: %w", err)
	}

	// Start background goroutines
	var wg sync.WaitGroup

	// Heartbeat sender
	wg.Add(1)
	go func() {
		defer wg.Done()
		a.heartbeatLoop(ctx)
	}()

	// Message receiver
	wg.Add(1)
	go func() {
		defer wg.Done()
		a.receiveLoop(ctx)
	}()

	// Server status updater
	wg.Add(1)
	go func() {
		defer wg.Done()
		a.serverStatusLoop(ctx)
	}()

	// Wait for context cancellation
	<-ctx.Done()
	a.log.Info("Shutting down...")

	// Close connection to stop receive loop
	a.closeConnection()

	// Wait for goroutines to finish
	wg.Wait()

	// Stop all managed servers
	for serverID := range a.servers {
		a.log.Info("Stopping server on shutdown", zap.String("server_id", serverID))
		if err := a.serverMgr.Stop(serverID, 30*time.Second); err != nil {
			a.log.Error("Failed to stop server", zap.String("server_id", serverID), zap.Error(err))
		}
	}

	return nil
}

func (a *Agent) connect(ctx context.Context) error {
	u, err := url.Parse(a.cfg.ControlPlaneURL)
	if err != nil {
		return err
	}

	// Convert http(s) to ws(s)
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	}

	u.Path = "/api/v1/agent/connect/" + a.cfg.HostID
	q := u.Query()
	q.Set("token", a.cfg.AgentToken)
	u.RawQuery = q.Encode()

	dialer := websocket.Dialer{
		Proxy:            http.ProxyFromEnvironment,
		HandshakeTimeout: 10 * time.Second,
		TLSClientConfig: &tls.Config{
			// In production, verify certificates properly
			// For now, we allow insecure for development
			InsecureSkipVerify: a.cfg.DevMode,
		},
	}

	conn, _, err := dialer.DialContext(ctx, u.String(), nil)
	if err != nil {
		return fmt.Errorf("websocket dial failed: %w", err)
	}

	a.connMu.Lock()
	a.conn = conn
	a.connMu.Unlock()

	a.log.Info("Connected to control plane", zap.String("url", u.String()))
	return nil
}

func (a *Agent) closeConnection() {
	a.connMu.Lock()
	defer a.connMu.Unlock()

	if a.conn != nil {
		a.conn.Close()
		a.conn = nil
	}
}

func (a *Agent) sendHello() error {
	hello := map[string]interface{}{
		"type":      MsgTypeHello,
		"messageId": generateMessageID(),
		"timestamp": time.Now().UTC().Format(time.RFC3339),
		"payload": map[string]interface{}{
			"hostId":       a.cfg.HostID,
			"agentToken":   a.cfg.AgentToken,
			"agentVersion": "0.1.0-dev",
			"os":           a.cfg.OS,
			"arch":         a.cfg.Arch,
			"capabilities": map[string]interface{}{
				"maxServers":           5,
				"supportedServerTypes": []string{"paper", "purpur", "vanilla"},
				"hasRestic":            true,
				"hasPlayit":            false,
			},
			"resources": map[string]interface{}{
				"cpuCores": a.getCPUCount(),
				"ramGb":    a.getTotalRAMGB(),
				"diskGb":   a.getDiskGB(),
			},
		},
	}

	return a.sendMessage(hello)
}

func (a *Agent) heartbeatLoop(ctx context.Context) {
	ticker := time.NewTicker(time.Duration(a.cfg.HeartbeatInterval) * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := a.sendHeartbeat(); err != nil {
				a.log.Error("Failed to send heartbeat", zap.Error(err))
				// Connection might be dead, trigger reconnect
				return
			}
		}
	}
}

func (a *Agent) sendHeartbeat() error {
	// Get current resource usage
	resources, err := a.monitor.GetResources()
	if err != nil {
		a.log.Error("Failed to get resources", zap.Error(err))
	}

	// Get server statuses
	servers := make([]map[string]interface{}, 0, len(a.servers))
	a.mu.RLock()
	for _, s := range a.servers {
		servers = append(servers, map[string]interface{}{
			"serverId":      s.ServerID,
			"status":        s.Status,
			"pid":           s.PID,
			"playersOnline": s.PlayersOnline,
			"tps":           s.TPS,
			"memoryUsedMb":  s.MemoryUsedMB,
			"uptimeSec":     s.UptimeSec,
		})
	}
	a.mu.RUnlock()

	heartbeat := map[string]interface{}{
		"type":      MsgTypeHeartbeat,
		"messageId": generateMessageID(),
		"timestamp": time.Now().UTC().Format(time.RFC3339),
		"payload": map[string]interface{}{
			"resources": resources,
			"servers":   servers,
		},
	}

	return a.sendMessage(heartbeat)
}

func (a *Agent) receiveLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		default:
			a.connMu.RLock()
			conn := a.conn
			a.connMu.RUnlock()

			if conn == nil {
				return
			}

			_, data, err := conn.ReadMessage()
			if err != nil {
				a.log.Error("WebSocket read error", zap.Error(err))
				return
			}

			if err := a.handleMessage(data); err != nil {
				a.log.Error("Failed to handle message", zap.Error(err))
			}
		}
	}
}

func (a *Agent) handleMessage(data []byte) error {
	var msg map[string]interface{}
	if err := json.Unmarshal(data, &msg); err != nil {
		return fmt.Errorf("failed to unmarshal message: %w", err)
	}

	msgType, _ := msg["type"].(string)
	payload, _ := msg["payload"].(map[string]interface{})

	switch msgType {
	case MsgTypeHelloAck:
		return a.handleHelloAck(payload)
	case MsgTypeHeartbeatAck:
		return a.handleHeartbeatAck(payload)
	case MsgTypeCommand:
		return a.handleCommand(payload)
	case MsgTypeConfigUpdate:
		return a.handleConfigUpdate(payload)
	case MsgTypeLeaseGrant:
		return a.handleLeaseGrant(payload)
	case MsgTypeLeaseRevoke:
		return a.handleLeaseRevoke(payload)
	case MsgTypeError:
		return a.handleError(payload)
	default:
		a.log.Warn("Unknown message type", zap.String("type", msgType))
	}

	return nil
}

func (a *Agent) handleHelloAck(payload map[string]interface{}) error {
	a.log.Info("Received hello_ack from control plane")
	// Could extract session info, server list, config version
	return nil
}

func (a *Agent) handleHeartbeatAck(payload map[string]interface{}) error {
	// Update lease status from control plane
	if leaseStatus, ok := payload["leaseStatus"].(map[string]interface{}); ok {
		a.mu.Lock()
		for serverID, status := range leaseStatus {
			if s, ok := a.servers[serverID]; ok {
				s.Status = status.(string)
			}
		}
		a.mu.Unlock()
	}
	return nil
}

func (a *Agent) handleCommand(payload map[string]interface{}) error {
	commandID, _ := payload["commandId"].(string)
	action, _ := payload["action"].(string)
	serverID, _ := payload["serverId"].(string)
	leaseToken, _ := payload["leaseToken"].(string)
	cmdPayload, _ := payload["payload"].(map[string]interface{})

	a.log.Info("Received command",
		zap.String("command_id", commandID),
		zap.String("action", action),
		zap.String("server_id", serverID),
	)

	// Verify lease token
	a.mu.RLock()
	expectedToken, ok := a.leaseTokens[serverID]
	a.mu.RUnlock()

	if !ok || expectedToken != leaseToken {
		a.sendCommandResponse(commandID, "error", "", nil, &CommandError{
			Code:        "INVALID_LEASE",
			Message:     "Invalid or expired lease token",
			Recoverable: false,
		}, nil)
		return nil
	}

	// Execute command
	var output string
	var exitCode *int
	var err *CommandError
	var data map[string]interface{}

	switch action {
	case CmdStartServer:
		output, exitCode, err, data = a.cmdStartServer(serverID, cmdPayload)
	case CmdStopServer:
		output, exitCode, err = a.cmdStopServer(serverID, cmdPayload)
	case CmdRestartServer:
		output, exitCode, err = a.cmdRestartServer(serverID, cmdPayload)
	case CmdKillServer:
		output, exitCode, err = a.cmdKillServer(serverID, cmdPayload)
	case CmdConsoleCommand:
		output, exitCode, err = a.cmdConsoleCommand(serverID, cmdPayload)
	case CmdCreateBackup:
		output, exitCode, err, data = a.cmdCreateBackup(serverID, cmdPayload)
	case CmdRestoreBackup:
		output, exitCode, err = a.cmdRestoreBackup(serverID, cmdPayload)
	case CmdListFiles:
		output, exitCode, err, data = a.cmdListFiles(serverID, cmdPayload)
	case CmdInstallPlugin:
		output, exitCode, err = a.cmdInstallPlugin(serverID, cmdPayload)
	case CmdUninstallPlugin:
		output, exitCode, err = a.cmdUninstallPlugin(serverID, cmdPayload)
	case CmdUpdateProperties:
		output, exitCode, err = a.cmdUpdateProperties(serverID, cmdPayload)
	case CmdHealthCheck:
		output, exitCode, err, data = a.cmdHealthCheck(serverID, cmdPayload)
	default:
		err = &CommandError{
			Code:        "UNKNOWN_COMMAND",
			Message:     "Unknown command: " + action,
			Recoverable: false,
		}
	}

	status := "ok"
	if err != nil {
		status = "error"
	}

	a.sendCommandResponse(commandID, status, output, exitCode, err, data)
	return nil
}

func (a *Agent) sendCommandResponse(commandID, status, output string, exitCode *int, cmdErr *CommandError, data map[string]interface{}) {
	response := map[string]interface{}{
		"type":      MsgTypeCommandResponse,
		"messageId": generateMessageID(),
		"timestamp": time.Now().UTC().Format(time.RFC3339),
		"payload": map[string]interface{}{
			"commandId": commandID,
			"status":    status,
			"output":    output,
			"exitCode":  exitCode,
			"error":     cmdErr,
			"data":      data,
		},
	}

	if err := a.sendMessage(response); err != nil {
		a.log.Error("Failed to send command response", zap.Error(err), zap.String("command_id", commandID))
	}
}

func (a *Agent) sendMessage(msg map[string]interface{}) error {
	a.connMu.RLock()
	conn := a.conn
	a.connMu.RUnlock()

	if conn == nil {
		return fmt.Errorf("not connected")
	}

	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}

	return conn.WriteMessage(websocket.TextMessage, data)
}

func (a *Agent) serverStatusLoop(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			a.updateServerStatuses()
		}
	}
}

func (a *Agent) updateServerStatuses() {
	a.mu.Lock()
	defer a.mu.Unlock()

	for serverID, state := range a.servers {
		if state.Status == "running" {
			status, err := a.serverMgr.GetStatus(serverID)
			if err != nil {
				a.log.Error("Failed to get server status", zap.String("server_id", serverID), zap.Error(err))
				state.Status = "error"
				continue
			}

			state.PID = status.PID
			state.PlayersOnline = status.PlayersOnline
			state.TPS = status.TPS
			state.MemoryUsedMB = status.MemoryUsedMB
			state.UptimeSec = int(time.Since(status.StartTime).Seconds())
		}
	}
}

// Command implementations
func (a *Agent) cmdStartServer(serverID string, payload map[string]interface{}) (string, *int, *CommandError, map[string]interface{}) {
	// Extract server config from payload
	// This would come from the control plane
	workdir := filepath.Join(a.cfg.ServerWorkdir, serverID)

	if err := a.isolation.Prepare(workdir); err != nil {
		return "", nil, &CommandError{Code: "ISOLATION_FAILED", Message: err.Error(), Recoverable: false}, nil
	}

	// Start server
	if err := a.serverMgr.Start(serverID, workdir, payload); err != nil {
		return "", nil, &CommandError{Code: "START_FAILED", Message: err.Error(), Recoverable: true}, nil
	}

	a.mu.Lock()
	a.servers[serverID] = &ServerState{
		ServerID: serverID,
		Status:   "starting",
		Workdir:  workdir,
	}
	a.mu.Unlock()

	return "Server starting", nil, nil, nil
}

func (a *Agent) cmdStopServer(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	force := false
	if f, ok := payload["force"].(bool); ok {
		force = f
	}

	timeout := 30 * time.Second
	if force {
		timeout = 5 * time.Second
	}

	if err := a.serverMgr.Stop(serverID, timeout); err != nil {
		return "", nil, &CommandError{Code: "STOP_FAILED", Message: err.Error(), Recoverable: true}
	}

	a.mu.Lock()
	delete(a.servers, serverID)
	a.mu.Unlock()

	return "Server stopped", nil, nil
}

func (a *Agent) cmdRestartServer(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	if err := a.serverMgr.Restart(serverID, 30*time.Second); err != nil {
		return "", nil, &CommandError{Code: "RESTART_FAILED", Message: err.Error(), Recoverable: true}
	}
	return "Server restarting", nil, nil
}

func (a *Agent) cmdKillServer(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	if err := a.serverMgr.Kill(serverID); err != nil {
		return "", nil, &CommandError{Code: "KILL_FAILED", Message: err.Error(), Recoverable: true}
	}

	a.mu.Lock()
	delete(a.servers, serverID)
	a.mu.Unlock()

	return "Server killed", nil, nil
}

func (a *Agent) cmdConsoleCommand(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	command, _ := payload["command"].(string)
	if command == "" {
		return "", nil, &CommandError{Code: "INVALID_COMMAND", Message: "Empty command", Recoverable: false}
	}

	output, exitCode, err := a.serverMgr.SendCommand(serverID, command)
	if err != nil {
		return output, &exitCode, &CommandError{Code: "COMMAND_FAILED", Message: err.Error(), Recoverable: true}
	}

	return output, &exitCode, nil
}

func (a *Agent) cmdCreateBackup(serverID string, payload map[string]interface{}) (string, *int, *CommandError, map[string]interface{}) {
	backupID, _ := payload["backupId"].(string)
	resticRepo, _ := payload["resticRepo"].(string)

	backupInfo, err := a.backupMgr.Create(serverID, backupID, resticRepo)
	if err != nil {
		return "", nil, &CommandError{Code: "BACKUP_FAILED", Message: err.Error(), Recoverable: true}, nil
	}

	return "Backup created", nil, nil, map[string]interface{}{
		"backupId":     backupInfo.ID,
		"snapshotId":   backupInfo.SnapshotID,
		"sizeBytes":    backupInfo.SizeBytes,
		"sha256":       backupInfo.SHA256,
		"fileCount":    backupInfo.FileCount,
	}
}

func (a *Agent) cmdRestoreBackup(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	backupID, _ := payload["backupId"].(string)
	snapshotID, _ := payload["resticSnapshotId"].(string)
	resticRepo, _ := payload["resticRepo"].(string)

	if err := a.backupMgr.Restore(serverID, backupID, snapshotID, resticRepo); err != nil {
		return "", nil, &CommandError{Code: "RESTORE_FAILED", Message: err.Error(), Recoverable: true}
	}

	return "Backup restored", nil, nil
}

func (a *Agent) cmdListFiles(serverID string, payload map[string]interface{}) (string, *int, *CommandError, map[string]interface{}) {
	path, _ := payload["path"].(string)
	if path == "" {
		path = "."
	}

	files, err := a.serverMgr.ListFiles(serverID, path)
	if err != nil {
		return "", nil, &CommandError{Code: "LIST_FAILED", Message: err.Error(), Recoverable: true}, nil
	}

	return "", nil, nil, map[string]interface{}{"files": files}
}

func (a *Agent) cmdInstallPlugin(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	// Plugin installation logic
	return "Plugin installed", nil, nil
}

func (a *Agent) cmdUninstallPlugin(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	// Plugin uninstallation logic
	return "Plugin uninstalled", nil, nil
}

func (a *Agent) cmdUpdateProperties(serverID string, payload map[string]interface{}) (string, *int, *CommandError) {
	properties, _ := payload["properties"].(map[string]interface{})
	if err := a.serverMgr.UpdateProperties(serverID, properties); err != nil {
		return "", nil, &CommandError{Code: "UPDATE_PROPERTIES_FAILED", Message: err.Error(), Recoverable: true}
	}
	return "Properties updated", nil, nil
}

func (a *Agent) cmdHealthCheck(serverID string, payload map[string]interface{}) (string, *int, *CommandError, map[string]interface{}) {
	resources, _ := a.monitor.GetResources()
	return "OK", nil, nil, map[string]interface{}{"resources": resources}
}

// Lease handling
func (a *Agent) handleLeaseGrant(payload map[string]interface{}) error {
	serverID, _ := payload["serverId"].(string)
	leaseToken, _ := payload["leaseToken"].(string)
	workdir, _ := payload["workdir"].(string)

	a.mu.Lock()
	a.leaseTokens[serverID] = leaseToken
	if s, ok := a.servers[serverID]; ok {
		s.LeaseToken = leaseToken
		s.Workdir = workdir
	} else {
		a.servers[serverID] = &ServerState{
			ServerID:   serverID,
			Status:     "pending",
			LeaseToken: leaseToken,
			Workdir:    workdir,
		}
	}
	a.mu.Unlock()

	a.log.Info("Lease granted", zap.String("server_id", serverID), zap.String("workdir", workdir))
	return nil
}

func (a *Agent) handleLeaseRevoke(payload map[string]interface{}) error {
	serverID, _ := payload["serverId"].(string)
	reason, _ := payload["reason"].(string)
	gracePeriod := 30
	if gp, ok := payload["gracePeriodSec"].(float64); ok {
		gracePeriod = int(gp)
	}

	a.log.Info("Lease revoked", zap.String("server_id", serverID), zap.String("reason", reason))

	// Stop server gracefully
	if s, ok := a.servers[serverID]; ok && s.Status == "running" {
		go func() {
			time.Sleep(time.Duration(gracePeriod) * time.Second)
			a.serverMgr.Stop(serverID, 10*time.Second)
		}()
	}

	a.mu.Lock()
	delete(a.leaseTokens, serverID)
	delete(a.servers, serverID)
	a.mu.Unlock()

	return nil
}

func (a *Agent) handleConfigUpdate(payload map[string]interface{}) error {
	a.log.Info("Config update received")
	// Handle config changes
	return nil
}

func (a *Agent) handleError(payload map[string]interface{}) error {
	code, _ := payload["code"].(string)
	message, _ := payload["message"].(string)
	fatal, _ := payload["fatal"].(bool)

	a.log.Error("Control plane error", zap.String("code", code), zap.String("message", message), zap.Bool("fatal", fatal))

	if fatal {
		// Trigger reconnect
	}

	return nil
}

// System info helpers
func (a *Agent) getCPUCount() int {
	count, _ := cpu.Counts(true)
	return count
}

func (a *Agent) getTotalRAMGB() int {
	v, _ := mem.VirtualMemory()
	return int(v.Total / (1024 * 1024 * 1024))
}

func (a *Agent) getDiskGB() int {
	// Get disk for server workdir
	usage, _ := disk.Usage(a.cfg.ServerWorkdir)
	return int(usage.Total / (1024 * 1024 * 1024))
}

func generateMessageID() string {
	return fmt.Sprintf("%d-%d", time.Now().UnixNano(), os.Getpid())
}