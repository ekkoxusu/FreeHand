package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type Job struct {
	ID          string `json:"id"`
	Type        string `json:"type"` // install_docker | deploy | exec | prune
	Command     string `json:"command,omitempty"`
	Workdir     string `json:"workdir,omitempty"`
	RepoURL     string `json:"repo_url,omitempty"`
	Branch      string `json:"branch,omitempty"`
	LocalPath   string `json:"local_path,omitempty"`
	ProjectName string `json:"project_name,omitempty"`
	ComposeFile string `json:"compose_file,omitempty"`
	Dockerfile  string `json:"dockerfile,omitempty"`
	Image       string `json:"image,omitempty"`
	Container   string `json:"container,omitempty"`
	PortMap     string `json:"port_map,omitempty"`
	HealthURL   string `json:"health_url,omitempty"`
}

type PollResp struct {
	Job       *Job     `json:"job,omitempty"`
	CancelIDs []string `json:"cancel_ids,omitempty"`
}

type Agent struct {
	baseURL string
	token   string
	http    *http.Client
	mu      sync.Mutex
	cancels map[string]context.CancelFunc
}

func (a *Agent) postJSON(path string, payload any) (int, []byte, error) {
	b, _ := json.Marshal(payload)
	req, err := http.NewRequest("POST", a.baseURL+path, bytes.NewReader(b))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, body, nil
}

func (a *Agent) sendLog(jobID, line string) {
	_, _, _ = a.postJSON("/api/runner-agent/jobs/"+jobID+"/log", map[string]string{"line": line})
}

func (a *Agent) finishJob(jobID, status, detail string) {
	_, _, _ = a.postJSON("/api/runner-agent/jobs/"+jobID+"/finish", map[string]any{
		"status":       status,
		"detail":       detail,
		"capabilities": probeCapabilities(),
	})
}

func (a *Agent) runJob(job Job) {
	ctx, cancel := context.WithCancel(context.Background())
	a.mu.Lock()
	a.cancels[job.ID] = cancel
	a.mu.Unlock()
	defer func() {
		cancel()
		a.mu.Lock()
		delete(a.cancels, job.ID)
		a.mu.Unlock()
	}()

	logFn := func(line string) {
		fmt.Printf("[%s] %s\n", job.ID, line)
		a.sendLog(job.ID, line)
	}

	switch job.Type {
	case "install_docker":
		st, detail := runInstallDocker(ctx, logFn)
		a.finishJob(job.ID, st, detail)
	case "deploy":
		st, detail := runDeployJob(ctx, job, logFn)
		a.finishJob(job.ID, st, detail)
	case "exec":
		st, detail := runExecJob(ctx, job, logFn)
		a.finishJob(job.ID, st, detail)
	case "self_update":
		st, detail, shouldRestart := runSelfUpdate(ctx, a.baseURL, a.token, logFn)
		a.finishJob(job.ID, st, detail)
		if shouldRestart {
			time.Sleep(300 * time.Millisecond)
			if err := spawnUpdatedSelf(); err != nil {
				fmt.Fprintf(os.Stderr, "failed to respawn updated runner: %v\n", err)
			} else {
				os.Exit(0)
			}
		}
	case "prune":
		if err := streamCommand(ctx, "", logFn, "docker", "builder", "prune", "-f"); err != nil {
			a.finishJob(job.ID, "failed", err.Error())
		} else {
			a.finishJob(job.ID, "done", "pruned")
		}
	default:
		a.finishJob(job.ID, "failed", "unknown job type: "+job.Type)
	}
}

func main() {
	cleanupOldBinary()
	server := flag.String("server", os.Getenv("SU_RUNNER_SERVER"), "Su control plane URL (e.g. http://10.8.0.1:18098)")
	token := flag.String("token", os.Getenv("SU_RUNNER_TOKEN"), "Runner registration token")
	probeOnly := flag.Bool("probe", false, "Print local machine capabilities JSON and exit")
	capabilities := flag.String("capabilities", os.Getenv("SU_RUNNER_CAPABILITIES"),
		"Comma-separated node capabilities (e.g. git,jenkins,devops); overrides SU_RUNNER_CAPABILITIES")
	flag.Parse()
	declaredCapabilities = *capabilities

	if *probeOnly {
		b, _ := json.MarshalIndent(probeCapabilities(), "", "  ")
		fmt.Println(string(b))
		return
	}
	if strings.TrimSpace(*server) == "" || strings.TrimSpace(*token) == "" {
		fmt.Fprintln(os.Stderr, "usage: su-runner -server http://10.8.0.1:18098 -token <runner-token>")
		os.Exit(1)
	}

	agent := &Agent{
		baseURL: strings.TrimRight(strings.TrimSpace(*server), "/"),
		token:   strings.TrimSpace(*token),
		http:    &http.Client{Timeout: 45 * time.Second},
		cancels: map[string]context.CancelFunc{},
	}

	fmt.Printf("su-runner connecting to %s ...\n", agent.baseURL)
	connected := false
	backoff := 2 * time.Second
	for {
		status, body, err := agent.postJSON("/api/runner-agent/poll", map[string]any{
			"capabilities": probeCapabilities(),
		})
		if err != nil {
			if connected {
				fmt.Fprintf(os.Stderr, "connection lost (%v), retrying...\n", err)
				connected = false
			}
			time.Sleep(backoff)
			if backoff < 15*time.Second {
				backoff += 2 * time.Second
			}
			continue
		}
		if status == 401 || status == 403 {
			fmt.Fprintf(os.Stderr, "runner token rejected or revoked (HTTP %d); exiting.\n", status)
			os.Exit(2)
		}
		if status == 200 {
			if !connected {
				fmt.Println("su-runner connected and ready.")
				connected = true
			}
			backoff = 2 * time.Second
			var pr PollResp
			if len(body) > 0 && json.Unmarshal(body, &pr) == nil {
				for _, cid := range pr.CancelIDs {
					agent.mu.Lock()
					if fn, ok := agent.cancels[cid]; ok {
						fn()
					}
					agent.mu.Unlock()
				}
				if pr.Job != nil {
					go agent.runJob(*pr.Job)
				}
			}
		} else {
			time.Sleep(2 * time.Second)
		}
	}
}
