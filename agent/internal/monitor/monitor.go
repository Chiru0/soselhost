package monitor

import (
	"github.com/shirou/gopsutil/v3/cpu"
	"github.com/shirou/gopsutil/v3/disk"
	"github.com/shirou/gopsutil/v3/host"
	"github.com/shirou/gopsutil/v3/mem"
	"github.com/shirou/gopsutil/v3/net"
	"github.com/soselhost/agent/internal/logger"
	"go.uber.org/zap"
)

type Monitor struct {
	log *zap.Logger
}

type Resources struct {
	CPUPercent    float64 `json:"cpu_percent"`
	RAMPercent    float64 `json:"ram_percent"`
	DiskPercent   float64 `json:"disk_percent"`
	NetRxBytes    uint64  `json:"net_rx_bytes"`
	NetTxBytes    uint64  `json:"net_tx_bytes"`
	UptimeSeconds uint64  `json:"uptime_seconds"`
}

func New(log *zap.Logger) *Monitor {
	return &Monitor{
		log: log.Named("monitor"),
	}
}

func (m *Monitor) GetResources() (map[string]interface{}, error) {
	// CPU
	cpuPercent, err := cpu.Percent(0, false)
	var cpuPct float64
	if err == nil && len(cpuPercent) > 0 {
		cpuPct = cpuPercent[0]
	} else {
		m.log.Error("Failed to get CPU percent", zap.Error(err))
	}

	// Memory
	v, err := mem.VirtualMemory()
	var ramPct float64
	if err == nil {
		ramPct = v.UsedPercent
	} else {
		m.log.Error("Failed to get memory info", zap.Error(err))
	}

	// Disk
	du, err := disk.Usage("/")
	var diskPct float64
	if err == nil {
		diskPct = du.UsedPercent
	} else {
		m.log.Error("Failed to get disk info", zap.Error(err))
	}

	// Network
	netIO, err := net.IOCounters(false)
	var rxBytes, txBytes uint64
	if err == nil && len(netIO) > 0 {
		rxBytes = netIO[0].BytesRecv
		txBytes = netIO[0].BytesSent
	} else {
		m.log.Error("Failed to get network info", zap.Error(err))
	}

	// Host uptime
	uptime, err := host.Uptime()
	if err != nil {
		m.log.Error("Failed to get uptime", zap.Error(err))
		uptime = 0
	}

	return map[string]interface{}{
		"cpu_percent":     cpuPct,
		"ram_percent":     ramPct,
		"disk_percent":    diskPct,
		"net_rx_bytes":    rxBytes,
		"net_tx_bytes":    txBytes,
		"uptime_seconds":  uptime,
	}, nil
}

func (m *Monitor) GetDetailedResources() (map[string]interface{}, error) {
	resources, err := m.GetResources()
	if err != nil {
		return nil, err
	}

	// Add more detailed info
	cpuInfo, _ := cpu.Info()
	memInfo, _ := mem.VirtualMemory()
	diskInfo, _ := disk.Usage("/")
	hostInfo, _ := host.Info()

	resources["cpu_cores"] = len(cpuInfo)
	resources["cpu_model"] = ""
	if len(cpuInfo) > 0 {
		resources["cpu_model"] = cpuInfo[0].ModelName
	}
	resources["ram_total_gb"] = memInfo.Total / (1024 * 1024 * 1024)
	resources["ram_available_gb"] = memInfo.Available / (1024 * 1024 * 1024)
	resources["disk_total_gb"] = diskInfo.Total / (1024 * 1024 * 1024)
	resources["disk_free_gb"] = diskInfo.Free / (1024 * 1024 * 1024)
	resources["os"] = hostInfo.OS
	resources["platform"] = hostInfo.Platform
	resources["platform_version"] = hostInfo.PlatformVersion
	resources["kernel_version"] = hostInfo.KernelVersion
	resources["hostname"] = hostInfo.Hostname

	return resources, nil
}