# Deploying to vm118

`scripts/deploy-vm118.sh` deploys the current branch to the production host (`vm118`, `/home/ubuntu/freehand`).

```bash
scripts/deploy-vm118.sh --check      # read-only: preflight, rsync dry-run, current health
scripts/deploy-vm118.sh              # voice assets -> tests -> build -> backup -> sync -> rebuild -> verify
scripts/deploy-vm118.sh --skip-tests # same without frontend tests
skills/delivery-guard/check.sh url https://su.46666666.xyz/
```

The script refuses a dirty tracked tree and detached HEAD, checks remote layout, tooling and compose config, then runs
`scripts/voice-assets.py` and builds `frontend/` (Vite copies `frontend/public/voice/` into `src/freehand/web/voice/`).
Before any remote change it archives `app`, `docker-compose.yml` and `Dockerfile` under
`/home/ubuntu/freehand/backups/`. It mirrors the checkout into `app/` except `.git`, `node_modules`, `__pycache__`,
`*.egg-info`, `home`, `backups`, `.env*`, `*.bak*`, `*.log` and `Dockerfile`, so `home/`, `.env` and
`docker-compose.yml` stay untouched, then syncs the repository root `Dockerfile` to `/home/ubuntu/freehand/Dockerfile`.
It rebuilds/restarts the container with `docker compose`, then checks `http://127.0.0.1:18799/` and
`https://su.46666666.xyz/` including the referenced bundle name and every `/voice/` Content-Length. A failure restores
the backup (app, compose and Dockerfile) and rebuilds the old image. The script never reads or prints tokens.
