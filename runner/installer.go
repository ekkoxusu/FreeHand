package main

import (
	"bufio"
	"context"
	"fmt"
	"os/exec"
	"runtime"
	"strings"
)

func streamCommand(ctx context.Context, dir string, logFn func(string), name string, args ...string) error {
	logFn(fmt.Sprintf("$ %s %s", name, strings.Join(args, " ")))
	cmd := exec.CommandContext(ctx, name, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		return err
	}
	sc := bufio.NewScanner(stdout)
	buf := make([]byte, 0, 64*1024)
	sc.Buffer(buf, 1024*1024)
	for sc.Scan() {
		logFn(sc.Text())
	}
	return cmd.Wait()
}

func runInstallDocker(ctx context.Context, logFn func(string)) (status string, detail string) {
	cap := probeCapabilities()
	if cap.DockerReady {
		msg := fmt.Sprintf("Docker 已就绪 (%s, %s)，幂等跳过安装。", cap.DockerVersion, cap.DockerRuntime)
		logFn(msg)
		return "done", "already_ready"
	}
	if !cap.CanAutoInstall {
		logFn("环境引导受阻: " + cap.Blocker)
		return "blocked", cap.Blocker
	}

	var err error
	switch runtime.GOOS {
	case "linux":
		logFn("检测到 Linux，开始使用官方脚本幂等安装 Docker Engine 与 Compose 插件…")
		script := "curl -fsSL https://get.docker.com | sh && (sudo systemctl enable --now docker || systemctl enable --now docker || true)"
		err = streamCommand(ctx, "", logFn, "sh", "-lc", script)
	case "darwin":
		logFn("检测到 macOS + Homebrew，开始安装无 GUI 容器运行时 Colima + Docker CLI…")
		script := "brew install colima docker docker-compose && colima start --cpu 2 --memory 4"
		err = streamCommand(ctx, "", logFn, "sh", "-lc", script)
	case "windows":
		logFn("检测到 Windows WSL2 就绪，开始在 WSL2 内安装原生 Linux Docker Engine…")
		script := "curl -fsSL https://get.docker.com | sudo sh && (sudo service docker start || sudo systemctl enable --now docker || true)"
		err = streamCommand(ctx, "", logFn, "wsl", "-e", "sh", "-lc", script)
	default:
		return "blocked", "unsupported OS: " + runtime.GOOS
	}

	if err != nil {
		if ctx.Err() == context.Canceled {
			logFn("安装已被服务端取消。")
			return "canceled", "canceled_by_server"
		}
		logFn("安装过程出错: " + err.Error())
		return "failed", err.Error()
	}

	after := probeCapabilities()
	if !after.DockerReady {
		msg := "安装命令已完成，但 `docker info` 仍未就绪（可能需要重新登录刷新 docker 组权限或启动服务）。"
		logFn(msg)
		return "blocked", msg
	}
	logFn(fmt.Sprintf("Docker 安装并验证成功: %s (%s)", after.DockerVersion, after.DockerRuntime))
	return "done", "installed"
}
