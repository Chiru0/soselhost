package config

import (
	"os"
	"path/filepath"
	"runtime"

	"github.com/spf13/viper"
)

type Config struct {
	ControlPlaneURL   string `mapstructure:"control_plane_url"`
	HostID            string `mapstructure:"host_id"`
	AgentToken        string `mapstructure:"agent_token"`
	ServerWorkdir     string `mapstructure:"server_workdir"`
	HeartbeatInterval int    `mapstructure:"heartbeat_interval_sec"`
	LeaseRenewalInterval int   `mapstructure:"lease_renewal_interval_sec"`
	LogLevel          string `mapstructure:"log_level"`
	DevMode           bool   `mapstructure:"dev_mode"`

	// Derived/Computed
	OS   string
	Arch string
}

func Load(configFile string, devMode bool) (*Config, error) {
	v := viper.New()

	// Set defaults
	setDefaults(v)

	// Config file
	if configFile != "" {
		v.SetConfigFile(configFile)
	} else {
		v.SetConfigName("agent")
		v.SetConfigType("yaml")
		v.AddConfigPath(".")
		v.AddConfigPath("./configs")
		v.AddConfigPath("/etc/soselhost")
		if home, err := os.UserHomeDir(); err == nil {
			v.AddConfigPath(filepath.Join(home, ".soselhost"))
		}
	}

	// Environment variables
	v.SetEnvPrefix("SOSELHOST")
	v.AutomaticEnv()

	// Read config file (optional)
	if err := v.ReadInConfig(); err != nil {
		if _, ok := err.(viper.ConfigFileNotFoundError); !ok {
			return nil, err
		}
		// Config file not found is OK - we'll use defaults/env
	}

	var cfg Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, err
	}

	cfg.DevMode = devMode
	cfg.OS = runtime.GOOS
	cfg.Arch = runtime.GOARCH

	// Validate required fields
	if cfg.ControlPlaneURL == "" {
		return nil, ErrMissingConfig("control_plane_url")
	}
	if cfg.HostID == "" {
		return nil, ErrMissingConfig("host_id")
	}
	if cfg.AgentToken == "" {
		return nil, ErrMissingConfig("agent_token")
	}
	if cfg.ServerWorkdir == "" {
		return nil, ErrMissingConfig("server_workdir")
	}

	// Ensure workdir exists
	if err := os.MkdirAll(cfg.ServerWorkdir, 0750); err != nil {
		return nil, err
	}

	return &cfg, nil
}

func setDefaults(v *viper.Viper) {
	v.SetDefault("heartbeat_interval_sec", 10)
	v.SetDefault("lease_renewal_interval_sec", 10)
	v.SetDefault("log_level", "info")
	v.SetDefault("server_workdir", defaultWorkdir())
}

func defaultWorkdir() string {
	if runtime.GOOS == "windows" {
		return `C:\SOSELHOST\server`
	}
	return "/opt/soselhost/server"
}

type ConfigError struct {
	Field string
}

func (e ConfigError) Error() string {
	return "missing required config: " + e.Field
}

func ErrMissingConfig(field string) error {
	return ConfigError{Field: field}
}