package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

var runnerVersion = "0.2.0"

func binaryNameForCurrentOS() (string, error) {
	switch runtime.GOOS {
	case "darwin":
		return "su-runner-darwin-arm64", nil
	case "linux":
		return "su-runner-linux-amd64", nil
	case "windows":
		return "su-runner-windows-amd64.exe", nil
	default:
		return "", fmt.Errorf("unsupported OS for self-update: %s/%s", runtime.GOOS, runtime.GOARCH)
	}
}

func cleanupOldBinary() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	_ = os.Remove(exe + ".old")
}

func runSelfUpdate(ctx context.Context, baseURL, token string, logFn func(string)) (string, string, bool) {
	binName, err := binaryNameForCurrentOS()
	if err != nil {
		logFn(err.Error())
		return "failed", err.Error(), false
	}
	exePath, err := os.Executable()
	if err != nil {
		logFn("无法定位当前可执行文件路径: " + err.Error())
		return "failed", err.Error(), false
	}
	if resolved, rerr := filepath.EvalSymlinks(exePath); rerr == nil {
		exePath = resolved
	}

	url := strings.TrimRight(baseURL, "/") + "/api/runner-agent/download/" + binName
	logFn(fmt.Sprintf("当前版本 %s，开始从控制面下载最新版 %s…", runnerVersion, binName))

	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return "failed", err.Error(), false
	}
	req.Header.Set("Authorization", "Bearer "+token)
	hc := &http.Client{Timeout: 120 * time.Second}
	resp, err := hc.Do(req)
	if err != nil {
		logFn("下载失败: " + err.Error())
		return "failed", err.Error(), false
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		msg := fmt.Sprintf("下载返回 HTTP %d", resp.StatusCode)
		logFn(msg)
		return "failed", msg, false
	}

	expectedHash := strings.TrimSpace(resp.Header.Get("X-Su-Runner-Sha256"))
	tmpPath := exePath + ".new"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		logFn("创建临时文件失败: " + err.Error())
		return "failed", err.Error(), false
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(f, hasher), resp.Body)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		errMsg := fmt.Sprintf("写入失败: %v %v", copyErr, closeErr)
		logFn(errMsg)
		return "failed", errMsg, false
	}
	actualHash := hex.EncodeToString(hasher.Sum(nil))
	if expectedHash != "" && !strings.EqualFold(expectedHash, actualHash) {
		_ = os.Remove(tmpPath)
		msg := fmt.Sprintf("SHA-256 校验失败: expected=%s actual=%s", expectedHash, actualHash)
		logFn(msg)
		return "failed", msg, false
	}
	logFn(fmt.Sprintf("下载完成 (%d bytes, sha256=%s…)，准备原子替换并重启…", written, actualHash[:12]))

	if runtime.GOOS == "windows" {
		oldPath := exePath + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(exePath, oldPath); err != nil {
			_ = os.Remove(tmpPath)
			logFn("重命名旧版本失败: " + err.Error())
			return "failed", err.Error(), false
		}
		if err := os.Rename(tmpPath, exePath); err != nil {
			_ = os.Rename(oldPath, exePath)
			logFn("替换新版本失败: " + err.Error())
			return "failed", err.Error(), false
		}
	} else {
		_ = os.Chmod(tmpPath, 0755)
		if err := os.Rename(tmpPath, exePath); err != nil {
			_ = os.Remove(tmpPath)
			logFn("原子替换失败: " + err.Error())
			return "failed", err.Error(), false
		}
	}

	return "done", "updated_restarting", true
}

func spawnUpdatedSelf() error {
	exePath, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exePath, os.Args[1:]...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	return cmd.Start()
}
