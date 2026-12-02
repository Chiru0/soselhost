package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/soselhost/agent/internal/agent"
	"github.com/soselhost/agent/internal/config"
	"github.com/soselhost/agent/internal/logger"
	"go.uber.org/zap"
)

var (
	version   = "dev"
	commit    = "unknown"
	buildTime = "unknown"
)

func main() {
	var (
		configFile = flag.String("config", "", "Path to config file")
		devMode    = flag.Bool("dev", false, "Run in development mode")
		showVersion = flag.Bool("version", false, "Show version info")
		install    = flag.Bool("install", false, "Install as system service")
		uninstall  = flag.Bool("uninstall", false, "Uninstall system service")
		start      = flag.Bool("start", false, "Start installed service")
		stop       = flag.Bool("stop", false, "Stop installed service")
	)
	flag.Parse()

	if *showVersion {
		fmt.Printf("SOSELHOST Host Agent\n")
		fmt.Printf("Version: %s\n", version)
		fmt.Printf("Commit: %s\n", commit)
		fmt.Printf("Build Time: %s\n", buildTime)
		os.Exit(0)
	}

	// Initialize logger
	log := logger.New(*devMode)
	defer log.Sync()

	log.Info("Starting SOSELHOST Host Agent",
		zap.String("version", version),
		zap.String("commit", commit),
		zap.Bool("dev", *devMode),
	)

	// Load configuration
	cfg, err := config.Load(*configFile, *devMode)
	if err != nil {
		log.Fatal("Failed to load config", zap.Error(err))
	}

	// Handle service commands
	if *install || *uninstall || *start || *stop {
		if err := handleServiceCommand(cfg, *install, *uninstall, *start, *stop); err != nil {
			log.Fatal("Service command failed", zap.Error(err))
		}
		return
	}

	// Create agent
	agt, err := agent.New(cfg, log)
	if err != nil {
		log.Fatal("Failed to create agent", zap.Error(err))
	}

	// Setup signal handling
	ctx, cancel := context.WithCancel(context.Background())
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		<-sigCh
		log.Info("Shutdown signal received")
		cancel()
	}()

	// Run agent
	if err := agt.Run(ctx); err != nil {
		log.Fatal("Agent error", zap.Error(err))
	}

	log.Info("Agent stopped gracefully")
}

func handleServiceCommand(cfg *config.Config, install, uninstall, start, stop bool) error {
	// Platform-specific service management
	// Windows: use windows service APIs
	// Linux: use systemd
	// This is a placeholder - real implementation would use golang.org/x/sys/windows/svc or similar
	return fmt.Errorf("service management not yet implemented")
}