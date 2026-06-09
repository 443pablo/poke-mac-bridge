#!/bin/bash

# Poke Mac Bridge Setup Script
# This script automates the installation and background process setup.

set -e

echo "🚀 Starting Poke Mac Bridge setup..."

# 1. Generate a secure random token if not already present
if [ -z "$BASH_MCP_TOKEN" ]; then
    BASH_MCP_TOKEN=$(openssl rand -hex 32)
    echo "🔑 Generated new BASH_MCP_TOKEN: $BASH_MCP_TOKEN"
else
    echo "🔑 Using existing BASH_MCP_TOKEN from environment."
fi

# 2. Install dependencies
echo "📦 Installing npm packages..."
npm install

# 3. Compile TypeScript
echo "🛠️ Compiling TypeScript..."
npm run build

# 4. Create LaunchAgent plist
PLIST_PATH="$HOME/Library/LaunchAgents/com.poke.macbridge.plist"
WORKING_DIR=$(pwd)

echo "📝 Creating LaunchAgent at $PLIST_PATH..."

cat <<EOPLIST > "$PLIST_PATH"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.poke.macbridge</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(which node)</string>
        <string>$WORKING_DIR/dist/index.js</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>BASH_MCP_TOKEN</key>
        <string>$BASH_MCP_TOKEN</string>
        <key>NODE_TLS_REJECT_UNAUTHORIZED</key>
        <string>0</string>
        <key>PATH</key>
        <string>$PATH</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>WorkingDirectory</key>
    <string>$WORKING_DIR</string>
    <key>StandardOutPath</key>
    <string>$WORKING_DIR/out.log</string>
    <key>StandardErrorPath</key>
    <string>$WORKING_DIR/err.log</string>
</dict>
</plist>
EOPLIST

# 5. Load the LaunchAgent
echo "🚀 Loading LaunchAgent..."
launchctl unload "$PLIST_PATH" 2>/dev/null || true
launchctl load "$PLIST_PATH"

echo "✅ Poke Mac Bridge is now running in the background!"
echo "📄 Logs can be found in $WORKING_DIR/out.log and $WORKING_DIR/err.log"

# 6. Cloudflared Tunnel Guide
echo ""
echo "🌐 To link this to Poke via a Cloudflare Tunnel:"
echo "1. Install cloudflared: 'brew install cloudflared'"
echo "2. Authenticate: 'cloudflared tunnel login'"
echo "3. Create a tunnel: 'cloudflared tunnel create poke-bridge'"
echo "4. Route to a domain: 'cloudflared tunnel route dns poke-bridge bridge.yourdomain.com'"
echo "5. Run the tunnel: 'cloudflared tunnel run --url http://localhost:3000 poke-bridge'"
echo ""
echo "Finally, add the URL to your Poke account with the BASH_MCP_TOKEN."
