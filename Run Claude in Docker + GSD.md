---
tags:
  - guide/claude
---
## One-Time Setup Per Repo

### 1. Create `Dockerfile`

```dockerfile
FROM node:20
RUN npm install -g @anthropic-ai/claude-code@latest
USER node
WORKDIR /workspace
# GSD will be installed locally in the repo's .claude folder on first run
```

### 2. Build Image

```powershell
docker build -t claude-dev .
```

Wait 2-3 minutes for build to complete.

### 3. Install GSD (First Time Only)

After starting the container for the first time, install GSD locally:

```bash
npx get-shit-done-cc@latest --claude --local
```

This creates a `.claude/` folder in your repo that persists across container restarts.

## Daily Usage

### Start Container

```powershell
docker run -it --rm -p 3000:3000 -v "${PWD}:/workspace" -v "${HOME}/.gitconfig:/home/node/.gitconfig:ro" -v "${HOME}/.gnupg:/home/node/.gnupg:ro" claude-dev bash
```

**What the flags do:**
- `--rm` - Container auto-deletes when you exit
- `-v "${PWD}:/workspace"` - Mounts your repo
- `-v "${HOME}/.gitconfig:/home/node/.gitconfig:ro"` - Mounts your Git config (name, email, signing settings)
- `-v "${HOME}/.gnupg:/home/node/.gnupg:ro"` - Mounts your GPG keys for commit signing
- `:ro` - Read-only mounts for security

This ensures commits are properly signed and attributed to you.

- Restart container
    1. Exit this session (your work is saved in git commits)
    2. Find your container: docker ps
    3. Stop it: docker stop <container_id>
    4. Restart with port forwarding:

    ```PowerShell
    docker run -it --rm -p 3000:3000 -v "${PWD}:/workspace" <image_name> bash
    ```

### Run Claude Code

```bash
claude --dangerously-skip-permissions
```

## Why This Docker Setup?

**Security Isolation**: GSD runs Claude with `--dangerously-skip-permissions` for full automation. Running in Docker containers this, protecting your main system while allowing GSD to work freely within the isolated environment.

**How it works:**
- Container = disposable sandbox (deleted after each session with `--rm`)
- Your repo files = persistent (mounted from your D: drive)
- `.claude/` folder in repo = persists GSD installation across sessions
- Git config & GPG keys = mounted read-only for proper commit signing

## Notes

- Your repo files are at `/workspace` inside container
- Changes persist because repo is mounted
- Container deleted on exit (`-rm`)
- System files outside repo are protected

**Here's the daily workflow:**

**Day 1, Day 2, Day 3... every time you work:**

1. Open PowerShell in your repo directory
2. Run: `docker run -it --rm -p 3000:3000 -v "${PWD}:/workspace" -v "${HOME}/.gitconfig:/home/node/.gitconfig:ro" -v "${HOME}/.gnupg:/home/node/.gnupg:ro" claude-dev bash`
3. Work with Claude Code
4. When done, type: `exit` (or press Ctrl+D)

**What happens when you exit:**

- Container is deleted (because of `-rm` flag)
- Your repo files are **saved** (they're on your actual drive, not in the container)
- Next time you run `docker run...`, you get a fresh container but see all your previous work

**Think of it like:**

- Container = temporary workspace (thrown away each day)
- Your repo files = permanent (always there on your D: drive)
- The container just "looks at" your files through the mount

So yes, run `docker run...` every session, type `exit` when done. Simple as that.