# 🌉 Poke Mac Bridge

The **Poke Mac Bridge** is a developer superpower that grants Poke (and its agents) secure, programmatic access to your local macOS environment. It bridges the gap between cloud-based intelligence and your local workstation, enabling a new class of "Local-to-Cloud" automations.

## 🚀 Why this is a Superpower

Imagine Poke being able to:
- **Run local build scripts** when a GitHub PR is opened.
- **Search your local codebase** to answer context-heavy technical questions.
- **Manipulate local files** or your clipboard based on instructions from your mobile device.
- **Control local applications** to automate repetitive GUI tasks.

The Mac Bridge makes your local machine an extension of Poke's brain.

## 🛠 Custom Tools

The bridge exposes **17 tools** to the Poke environment (v0.3.0):

**Core**
1.  **run_command**: Execute a shell command in a clean `zsh -f` subshell. Optional `cwd` and `timeoutMs` (max 300s). Non-zero exit is returned normally — it is NOT treated as a tool error.
2.  **healthcheck**: Uptime, disk, memory, version, and live background-job count.

**Files & git**
3.  **read_file**: Read a UTF-8 text file (max 1MB, binary refused).
4.  **write_file**: Create or overwrite a file. Refuses to clobber unless `overwrite=true`; `makeDirs` creates parents.
5.  **patch_file**: Surgical unique search/replace edit, returns a diff.
6.  **list_dir**: List a directory with metadata, newest first.
7.  **git_status**: Branch, ahead/behind, staged/unstaged/untracked, clean flag.

**System & app control**
8.  **clipboard_op**: Read/write the macOS clipboard (pbpaste/pbcopy).
9.  **control_app**: Open, quit, or focus a macOS app.
10. **notify**: Post a macOS desktop notification (title/subtitle/sound).
11. **say**: Speak text aloud (`say`, optional voice/rate).
12. **screen_capture**: Capture the screen and return a PNG. *Requires Screen Recording permission for the node binary.*
13. **tail_logs**: Tail a file, or the project err.log + out.log.

**Background jobs** (for builds, installs, servers — no 60s cap)
14. **run_background**: Start a detached command, returns a `jobId` immediately.
15. **job_status**: Status of one job, or list all.
16. **job_output**: Tail stdout/stderr of a job.
17. **job_kill**: SIGTERM (then SIGKILL after 5s) a running job.

### Security notes
- The bearer token is **stripped from every child env** — subprocesses (and prompt-injected `echo $BASH_MCP_TOKEN`) cannot read it.
- Every state-changing tool call is appended to `audit.log` (JSONL, git-ignored).
- `GET /health` is an unauthenticated liveness probe (no secrets) for uptime monitors; everything else requires the bearer.

## ⚙️ Configuration

### Installation
Simply run the setup script to compile the project and set up the background agent:
\`\`\`bash
./setup.sh
\`\`\`

### Background Service
The setup script creates a macOS `LaunchAgent` at \`~/Library/LaunchAgents/com.poke.macbridge.plist\`. This ensures the bridge starts automatically when you log in.

### Security
- **BASH_MCP_TOKEN**: All requests must include a valid Bearer token generated during setup.
- **Local-Only**: By default, it listens on `localhost:3000`. 
- **Tunnels**: To expose it to Poke, we recommend using a secure `cloudflared` tunnel.

## 🌐 Linking to Poke

1.  Ensure the bridge is running locally.
2.  Start a Cloudflare tunnel pointing to `http://localhost:3000`.
3.  In Poke, add a new MCP connection using your tunnel URL and the `BASH_MCP_TOKEN` found in your setup logs.

---
*Built for the Interaction Company of California.*
