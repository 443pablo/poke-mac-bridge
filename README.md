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

The bridge exposes 9 powerful tools to the Poke environment:

1.  **run_command**: Execute any shell command in a clean `zsh` subshell.
2.  **list_dir**: List directory contents with detailed metadata (size, mtime).
3.  **read_file**: Read the contents of any local file.
4.  **patch_file**: Apply intelligent edits to files using search/replace patterns.
5.  **git_status**: Check the git state of any local repository.
6.  **clipboard_op**: Read from or write to the macOS system clipboard.
7.  **control_app**: Open, close, or focus macOS applications.
8.  **tail_logs**: Stream the last few lines of any log file.
9.  **healthcheck**: Verify the bridge is alive and well.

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
