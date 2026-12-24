package main

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

type Capabilities struct {
	RunnerVersion  string   `json:"runner_version"`
	Hostname       string   `json:"hostname"`
	OS             string   `json:"os"`
	Arch           string   `json:"arch"`
	DockerReady    bool     `json:"docker_ready"`
	DockerVersion  string   `json:"docker_version"`
	DockerRuntime  string   `json:"docker_runtime"`
	ComposeReady   bool     `json:"compose_ready"`
	GitReady       bool     `json:"git_ready"`
	DiskFreeGB     int      `json:"disk_free_gb"`
	CanAutoInstall bool     `json:"can_auto_install"`
	Blocker        string   `json:"blocker,omitempty"`
	Provides       []string `json:"provides"`
}

var declaredCapabilities string

const maxProvidedCapabilities = 32

func runCmd(ctx context.Context, dir string, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func detectDiskFreeGB() int {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if runtime.GOOS == "windows" {
		out, err := runCmd(ctx, "", "powershell", "-NoProfile", "-Command",
			"(Get-PSDrive -Name C).Free / 1GB | ForEach-Object { [int]$_ }")
		if err == nil {
			if n, err := strconv.Atoi(strings.TrimSpace(out)); err == nil {
				return n
			}
		}
		return -1
	}
	out, err := runCmd(ctx, "", "df", "-k", ".")
	if err != nil {
		return -1
	}
	lines := strings.Split(out, "\n")
	if len(lines) < 2 {
		return -1
	}
	fields := strings.Fields(lines[len(lines)-1])
	if len(fields) < 4 {
		return -1
	}
	kb, err := strconv.ParseInt(fields[3], 10, 64)
	if err != nil {
		return -1
	}
	return int(kb / (1024 * 1024))
}

func probeCapabilities() Capabilities {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	host, _ := os.Hostname()
	cap := Capabilities{
		RunnerVersion: runnerVersion,
		Hostname:      host,
		OS:            runtime.GOOS,
		Arch:          runtime.GOARCH,
		DiskFreeGB:    detectDiskFreeGB(),
	}

	if _, err := exec.LookPath("git"); err == nil {
		cap.GitReady = true
	}

	if out, err := runCmd(ctx, "", "docker", "info", "--format", "{{.ServerVersion}}|{{.OperatingSystem}}"); err == nil && out != "" {
		cap.DockerReady = true
		parts := strings.SplitN(out, "|", 2)
		cap.DockerVersion = strings.TrimSpace(parts[0])
		if len(parts) > 1 {
			cap.DockerRuntime = strings.TrimSpace(parts[1])
		}
	} else if runtime.GOOS == "windows" {
		// On Windows, Docker may live inside WSL2 natively.
		if wout, werr := runCmd(ctx, "", "wsl", "-e", "sh", "-lc", "docker info --format '{{.ServerVersion}}|WSL2'"); werr == nil && wout != "" {
			cap.DockerReady = true
			parts := strings.SplitN(wout, "|", 2)
			cap.DockerVersion = strings.TrimSpace(parts[0])
			cap.DockerRuntime = "WSL2 Docker Engine"
		}
	}

	if _, err := runCmd(ctx, "", "docker", "compose", "version"); err == nil {
		cap.ComposeReady = true
	} else if runtime.GOOS == "windows" {
		if _, werr := runCmd(ctx, "", "wsl", "-e", "sh", "-lc", "docker compose version"); werr == nil {
			cap.ComposeReady = true
		}
	}

	auto := make([]string, 0, 8)
	if cap.GitReady {
		auto = append(auto, "git")
	}
	if cap.DockerReady {
		auto = append(auto, "docker")
	}
	if cap.ComposeReady {
		auto = append(auto, "compose")
	}
	for _, bin := range []string{"java", "mvn", "node"} {
		if _, err := exec.LookPath(bin); err == nil {
			auto = append(auto, bin)
		}
	}
	cap.Provides = mergeCapabilities(auto, declaredCapabilities)

	if !cap.DockerReady {
		switch runtime.GOOS {
		case "linux":
			cap.CanAutoInstall = true
		case "darwin":
			if _, err := exec.LookPath("brew"); err == nil {
				cap.CanAutoInstall = true
			} else {
				cap.Blocker = "未检测到 Homebrew，请先安装 Homebrew（https://brew.sh）或手动安装 OrbStack / Docker Desktop。"
			}
		case "windows":
			if out, err := runCmd(ctx, "", "wsl", "--status"); err == nil && out != "" {
				cap.CanAutoInstall = true
			} else {
				cap.Blocker = "未启用 WSL2：请以管理员身份打开 PowerShell 运行 `wsl --install` 并重启系统后再重试。"
			}
		default:
			cap.Blocker = "不支持自动安装 Docker 的操作系统: " + runtime.GOOS
		}
	}
	return cap
}

func validCapabilityName(name string) bool {
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			continue
		}
		return false
	}
	return true
}

// normalizeProvides trims, lowercases, filters to [a-z0-9._-]{1,32}, dedupes, sorts and caps at 32 names.
func normalizeProvides(names []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(names))
	for _, raw := range names {
		name := strings.ToLower(strings.TrimSpace(raw))
		if name == "" || len(name) > 32 || !validCapabilityName(name) || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	sort.Strings(out)
	if len(out) > maxProvidedCapabilities {
		out = out[:maxProvidedCapabilities]
	}
	return out
}

// mergeCapabilities joins auto-detected names with comma-separated declarations and normalizes the result.
func mergeCapabilities(auto []string, declared string) []string {
	names := append([]string{}, auto...)
	names = append(names, strings.Split(declared, ",")...)
	return normalizeProvides(names)
}
