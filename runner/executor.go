package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

var safeNameRe = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

func sanitizeName(s string) string {
	s = strings.TrimSpace(s)
	s = safeNameRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-.")
	if s == "" {
		return "project"
	}
	return s
}

func defaultProjectsRoot() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), "su-runner-projects")
	}
	return filepath.Join(home, ".su-runner", "projects")
}

func runDockerCmd(ctx context.Context, dir string, useWSL bool, logFn func(string), args ...string) error {
	if useWSL {
		quoted := make([]string, 0, len(args)+1)
		quoted = append(quoted, "docker")
		for _, a := range args {
			quoted = append(quoted, "'"+strings.ReplaceAll(a, "'", `'\''`)+"'")
		}
		return streamCommand(ctx, dir, logFn, "wsl", "-e", "sh", "-lc", strings.Join(quoted, " "))
	}
	return streamCommand(ctx, dir, logFn, "docker", args...)
}

func runDeployJob(ctx context.Context, job Job, logFn func(string)) (string, string) {
	cap := probeCapabilities()
	if !cap.DockerReady {
		msg := "目标机器未就绪 Docker 环境，请先执行「安装环境」。"
		if cap.Blocker != "" {
			msg += " " + cap.Blocker
		}
		logFn(msg)
		return "blocked", msg
	}
	useWSL := runtime.GOOS == "windows" && strings.Contains(cap.DockerRuntime, "WSL2")

	// 1. Resolve project working directory (local_path or git clone/pull)
	workDir := strings.TrimSpace(job.LocalPath)
	if workDir != "" {
		if strings.HasPrefix(workDir, "~/") {
			if home, err := os.UserHomeDir(); err == nil {
				workDir = filepath.Join(home, workDir[2:])
			}
		}
		st, err := os.Stat(workDir)
		if err != nil || !st.IsDir() {
			msg := "指定的本地目录不存在: " + workDir
			logFn(msg)
			return "failed", msg
		}
		logFn("使用客户机本地代码目录: " + workDir)
		if job.RepoURL != "" && cap.GitReady {
			if _, err := os.Stat(filepath.Join(workDir, ".git")); err == nil {
				_ = streamCommand(ctx, workDir, logFn, "git", "pull", "--ff-only")
			}
		}
	} else if strings.TrimSpace(job.RepoURL) != "" {
		if !cap.GitReady {
			msg := "目标机器未安装 git，无法拉取仓库。"
			logFn(msg)
			return "blocked", msg
		}
		name := job.ProjectName
		if name == "" {
			base := filepath.Base(strings.TrimRight(job.RepoURL, "/"))
			name = strings.TrimSuffix(base, ".git")
		}
		workDir = filepath.Join(defaultProjectsRoot(), sanitizeName(name))
		if err := os.MkdirAll(filepath.Dir(workDir), 0755); err != nil {
			return "failed", err.Error()
		}
		if _, err := os.Stat(filepath.Join(workDir, ".git")); err == nil {
			logFn("更新已有 Git 仓库: " + workDir)
			if err := streamCommand(ctx, workDir, logFn, "git", "fetch", "--all", "--prune"); err != nil {
				if ctx.Err() == context.Canceled {
					return "canceled", "canceled_by_server"
				}
				return "failed", "git fetch failed: " + err.Error()
			}
			if job.Branch != "" {
				_ = streamCommand(ctx, workDir, logFn, "git", "checkout", job.Branch)
				if err := streamCommand(ctx, workDir, logFn, "git", "pull", "--ff-only", "origin", job.Branch); err != nil {
					if ctx.Err() == context.Canceled {
						return "canceled", "canceled_by_server"
					}
					return "failed", "git pull failed: " + err.Error()
				}
			} else {
				if err := streamCommand(ctx, workDir, logFn, "git", "pull", "--ff-only"); err != nil {
					if ctx.Err() == context.Canceled {
						return "canceled", "canceled_by_server"
					}
					return "failed", "git pull failed: " + err.Error()
				}
			}
		} else {
			logFn("克隆 Git 仓库到: " + workDir)
			cloneArgs := []string{"clone"}
			if job.Branch != "" {
				cloneArgs = append(cloneArgs, "-b", job.Branch)
			}
			cloneArgs = append(cloneArgs, job.RepoURL, workDir)
			if err := streamCommand(ctx, "", logFn, "git", cloneArgs...); err != nil {
				if ctx.Err() == context.Canceled {
					return "canceled", "canceled_by_server"
				}
				return "failed", "git clone failed: " + err.Error()
			}
		}
	} else {
		return "failed", "请提供 repo_url 或客户机 local_path。"
	}

	// 2. Build & deploy via Docker Compose or Dockerfile
	composeFile := strings.TrimSpace(job.ComposeFile)
	if composeFile == "" {
		for _, cand := range []string{"docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"} {
			if _, err := os.Stat(filepath.Join(workDir, cand)); err == nil {
				composeFile = cand
				break
			}
		}
	}

	if composeFile != "" && cap.ComposeReady {
		logFn("使用 Docker Compose 构建并启动: " + composeFile)
		if err := runDockerCmd(ctx, workDir, useWSL, logFn, "compose", "-f", composeFile, "up", "-d", "--build"); err != nil {
			if ctx.Err() == context.Canceled {
				return "canceled", "canceled_by_server"
			}
			return "failed", "docker compose up failed: " + err.Error()
		}
	} else {
		df := strings.TrimSpace(job.Dockerfile)
		if df == "" {
			df = "Dockerfile"
		}
		if _, err := os.Stat(filepath.Join(workDir, df)); err != nil {
			msg := fmt.Sprintf("目录 %s 中未找到 docker-compose.yml 或 %s", workDir, df)
			logFn(msg)
			return "failed", msg
		}
		image := strings.TrimSpace(job.Image)
		if image == "" {
			image = strings.ToLower(sanitizeName(filepath.Base(workDir))) + ":latest"
		}
		logFn(fmt.Sprintf("使用 Dockerfile (%s) 构建镜像 %s…", df, image))
		if err := runDockerCmd(ctx, workDir, useWSL, logFn, "build", "--progress=plain", "-f", df, "-t", image, "."); err != nil {
			if ctx.Err() == context.Canceled {
				return "canceled", "canceled_by_server"
			}
			return "failed", "docker build failed: " + err.Error()
		}
		container := strings.TrimSpace(job.Container)
		if container == "" {
			container = strings.ToLower(sanitizeName(filepath.Base(workDir)))
		}
		_ = runDockerCmd(context.Background(), workDir, useWSL, logFn, "rm", "-f", container)
		runArgs := []string{"run", "-d", "--restart", "unless-stopped", "--name", container}
		if strings.TrimSpace(job.PortMap) != "" {
			runArgs = append(runArgs, "-p", strings.TrimSpace(job.PortMap))
		}
		runArgs = append(runArgs, image)
		if err := runDockerCmd(ctx, workDir, useWSL, logFn, runArgs...); err != nil {
			if ctx.Err() == context.Canceled {
				return "canceled", "canceled_by_server"
			}
			return "failed", "docker run failed: " + err.Error()
		}
	}

	// 3. Optional HTTP 200 health check
	if strings.TrimSpace(job.HealthURL) != "" {
		logFn("开始健康检查: " + job.HealthURL)
		hc := &http.Client{Timeout: 3 * time.Second}
		ok := false
		for i := 0; i < 20; i++ {
			if ctx.Err() != nil {
				return "canceled", "canceled_by_server"
			}
			resp, err := hc.Get(job.HealthURL)
			if err == nil {
				resp.Body.Close()
				if resp.StatusCode >= 200 && resp.StatusCode < 400 {
					ok = true
					break
				}
			}
			time.Sleep(500 * time.Millisecond)
		}
		if !ok {
			msg := "健康检查未通过: " + job.HealthURL
			logFn(msg)
			return "failed", msg
		}
		logFn("健康检查通过 (HTTP 2xx/3xx)")
	}

	return "done", "deployed"
}

func runExecJob(ctx context.Context, job Job, logFn func(string)) (string, string) {
	cmdText := strings.TrimSpace(job.Command)
	if cmdText == "" {
		return "failed", "command is required"
	}
	dir := strings.TrimSpace(job.Workdir)
	if dir == "" {
		dir = strings.TrimSpace(job.LocalPath)
	}
	if dir == "" {
		dir = defaultProjectsRoot()
		_ = os.MkdirAll(dir, 0755)
	} else if strings.HasPrefix(dir, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			dir = filepath.Join(home, dir[2:])
		}
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		msg := "工作目录不存在: " + dir
		logFn(msg)
		return "failed", msg
	}
	var err error
	if runtime.GOOS == "windows" {
		err = streamCommand(ctx, dir, logFn, "powershell", "-NoProfile", "-Command", cmdText)
	} else {
		err = streamCommand(ctx, dir, logFn, "sh", "-lc", cmdText)
	}
	if err != nil {
		if ctx.Err() == context.Canceled {
			logFn("命令已被服务端取消。")
			return "canceled", "canceled_by_server"
		}
		return "failed", err.Error()
	}
	return "done", "ok"
}
