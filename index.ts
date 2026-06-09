import express from "express";
import { execFile, spawn } from "node:child_process";
import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { resolve, join, basename } from "node:path";
import os from "node:os";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";

// --- Global config -----------------------------------------------------------
// Per spec: disable TLS verification globally (server) and propagate to every
// child subshell via CHILD_ENV below. NOTE: this turns off cert validation for
// any node/https in this process and its children. Intentional per request.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const PORT = Number(process.env.PORT ?? 3000);
const TOKEN = process.env.BASH_MCP_TOKEN;
if (!TOKEN) {
  console.error("Set BASH_MCP_TOKEN");
  process.exit(1);
}

const SAFE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const HARD_TIMEOUT = 60_000; // 60s hard cap per spec
const MAX_BUFFER = 10 * 1024 * 1024; // 10MB stdout cap
const MAX_READ = 1024 * 1024; // 1MB file read cap
const PROJECT_DIR = "/Users/caseymcdougal/local-bash-mcp";

const STARTED = Date.now();

function childEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: SAFE_PATH,
    HOME: process.env.HOME,
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
  };
}

// --- Shell helper ------------------------------------------------------------
// Runs in `zsh -f -c` (no rc files), sanitized env, hard timeout. Resolves with
// structured result even on non-zero exit — never throws on command failure.
interface ShResult {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
}

function sh(command: string, timeoutMs = HARD_TIMEOUT): Promise<ShResult> {
  const start = Date.now();
  return new Promise((res) => {
    execFile(
      "/bin/zsh",
      ["-f", "-c", command],
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, env: childEnv() },
      (err: any, stdout: string, stderr: string) => {
        const ms = Date.now() - start;
        if (err) {
          res({
            code: typeof err.code === "number" ? err.code : 1,
            stdout: stdout ?? "",
            stderr: stderr || err.message || "",
            ms,
            timedOut: Boolean(err.killed) && err.signal === "SIGTERM",
          });
        } else {
          res({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "", ms, timedOut: false });
        }
      }
    );
  });
}

// Pipe `input` to a command's stdin (for pbcopy etc.)
function pipeTo(cmd: string, args: string[], input: string): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { env: childEnv() });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", rej);
    p.on("close", (code) => (code === 0 ? res() : rej(new Error(err || `exit ${code}`))));
    p.stdin.end(input);
  });
}

// --- MCP response helpers ----------------------------------------------------
const json = (obj: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
});
const fail = (obj: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
});

// Minimal dependency-free unified-ish diff for patch_file.
function miniDiff(oldStr: string, newStr: string): string {
  const a = oldStr.split("\n");
  const b = newStr.split("\n");
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const ctx = 2;
  const startCtx = Math.max(0, p - ctx);
  const lines: string[] = [`@@ -${p + 1},${a.length - p - s} +${p + 1},${b.length - p - s} @@`];
  for (let i = startCtx; i < p; i++) lines.push(` ${a[i]}`);
  for (let i = p; i < a.length - s; i++) lines.push(`-${a[i]}`);
  for (let i = p; i < b.length - s; i++) lines.push(`+${b[i]}`);
  for (let i = a.length - s; i < Math.min(a.length, a.length - s + ctx); i++) lines.push(` ${a[i]}`);
  return lines.join("\n");
}

// Detect binary by null byte in a sniff buffer.
function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// --- Server ------------------------------------------------------------------
function buildServer(): McpServer {
  const server = new McpServer({ name: "local-bash-mcp", version: "0.2.0" });

  // A. Core ------------------------------------------------------------------
  server.tool(
    "run_command",
    "Run a raw shell command in a clean `zsh -f` subshell (60s hard timeout). Returns {code, stdout, stderr, ms}.",
    { command: z.string().describe("Shell command to execute") },
    async ({ command }) => {
      const r = await sh(command);
      return r.code === 0 ? json(r) : fail(r);
    }
  );

  server.tool(
    "healthcheck",
    "Quick server health: uptime, disk (df -h /), and memory state.",
    {},
    async () => {
      const [disk, mem] = await Promise.all([
        sh("df -h /"),
        sh("top -l 1 -n 0 | grep -i PhysMem"),
      ]);
      return json({
        status: "ok",
        serverUptimeSec: Math.round((Date.now() - STARTED) / 1000),
        hostUptimeSec: Math.round(os.uptime()),
        loadAvg: os.loadavg(),
        disk: disk.stdout.trim(),
        memory: mem.stdout.trim() || `${Math.round(os.freemem() / 1e6)}MB free / ${Math.round(os.totalmem() / 1e6)}MB`,
      });
    }
  );

  // B. Safe file & git -------------------------------------------------------
  server.tool(
    "read_file",
    "Read a UTF-8 text file (max 1MB). Refuses binary files. Returns {path, size, truncated, content}.",
    { path: z.string().describe("Absolute or relative file path") },
    async ({ path }) => {
      try {
        const abs = resolve(path);
        const st = await stat(abs);
        if (!st.isFile()) return fail({ error: "not a file", path: abs });
        const buf = await readFile(abs);
        if (looksBinary(buf)) return fail({ error: "binary file refused", path: abs, size: st.size });
        const truncated = buf.length > MAX_READ;
        const content = buf.subarray(0, MAX_READ).toString("utf8");
        return json({ path: abs, size: st.size, truncated, content });
      } catch (e: any) {
        return fail({ error: e.message, path });
      }
    }
  );

  server.tool(
    "patch_file",
    "Surgically edit a file. `search` must occur EXACTLY once; it is replaced by `replace`. Returns a diff. Avoids full rewrites.",
    {
      path: z.string().describe("File to edit"),
      search: z.string().describe("Exact text to find (must be unique in file)"),
      replace: z.string().describe("Replacement text"),
    },
    async ({ path, search, replace }) => {
      try {
        const abs = resolve(path);
        const orig = await readFile(abs, "utf8");
        const parts = orig.split(search);
        const count = parts.length - 1;
        if (count === 0) return fail({ error: "search string not found", path: abs });
        if (count > 1) return fail({ error: `search string not unique (${count} matches)`, path: abs });
        const updated = parts.join(replace);
        await writeFile(abs, updated, "utf8");
        return json({
          path: abs,
          replaced: 1,
          bytesBefore: Buffer.byteLength(orig),
          bytesAfter: Buffer.byteLength(updated),
          diff: miniDiff(orig, updated),
        });
      } catch (e: any) {
        return fail({ error: e.message, path });
      }
    }
  );

  server.tool(
    "list_dir",
    "List a directory with metadata (size, mtime, isDirectory), sorted newest first.",
    { path: z.string().default(".").describe("Directory path") },
    async ({ path }) => {
      try {
        const abs = resolve(path);
        const ents = await readdir(abs, { withFileTypes: true });
        const rows = await Promise.all(
          ents.map(async (e) => {
            try {
              const st = await stat(join(abs, e.name));
              return {
                name: e.name,
                isDirectory: e.isDirectory(),
                size: st.size,
                mtime: st.mtime.toISOString(),
                mtimeMs: st.mtimeMs,
              };
            } catch {
              return { name: e.name, isDirectory: e.isDirectory(), size: 0, mtime: null, mtimeMs: 0 };
            }
          })
        );
        rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return json({ path: abs, count: rows.length, entries: rows.map(({ mtimeMs, ...r }) => r) });
      } catch (e: any) {
        return fail({ error: e.message, path });
      }
    }
  );

  server.tool(
    "git_status",
    "High-level git status for a repo: branch, ahead/behind, staged/unstaged/untracked, clean flag.",
    { path: z.string().default(PROJECT_DIR).describe("Repo path") },
    async ({ path }) => {
      const abs = resolve(path);
      const r = await sh(`git -C ${JSON.stringify(abs)} status --porcelain=v2 --branch`);
      if (r.code !== 0) return fail({ error: r.stderr.trim() || "git failed", path: abs });
      let branch = "";
      let ahead = 0;
      let behind = 0;
      const staged: string[] = [];
      const unstaged: string[] = [];
      const untracked: string[] = [];
      for (const line of r.stdout.split("\n")) {
        if (!line) continue;
        if (line.startsWith("# branch.head")) branch = line.split(" ")[2] ?? "";
        else if (line.startsWith("# branch.ab")) {
          const m = line.match(/\+(\d+) -(\d+)/);
          if (m) {
            ahead = Number(m[1]);
            behind = Number(m[2]);
          }
        } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
          const xy = line.split(" ")[1] ?? "..";
          const name = line.split(" ").slice(8).join(" ");
          if (xy[0] !== ".") staged.push(name);
          if (xy[1] !== ".") unstaged.push(name);
        } else if (line.startsWith("? ")) {
          untracked.push(line.slice(2));
        }
      }
      return json({
        path: abs,
        branch,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        clean: staged.length === 0 && unstaged.length === 0 && untracked.length === 0,
      });
    }
  );

  // C. System & app control --------------------------------------------------
  server.tool(
    "clipboard_op",
    "Read or write the macOS clipboard (pbpaste/pbcopy).",
    {
      action: z.enum(["read", "write"]).describe("read = pbpaste, write = pbcopy"),
      text: z.string().optional().describe("Text to write (required for write)"),
    },
    async ({ action, text }) => {
      try {
        if (action === "read") {
          const r = await sh("pbpaste");
          return json({ action, text: r.stdout });
        }
        if (text === undefined) return fail({ error: "text required for write" });
        await pipeTo("pbcopy", [], text);
        return json({ action, bytes: Buffer.byteLength(text) });
      } catch (e: any) {
        return fail({ error: e.message });
      }
    }
  );

  server.tool(
    "control_app",
    "Control a macOS app: open, quit, or focus by name.",
    {
      action: z.enum(["open", "quit", "focus"]),
      appName: z.string().describe("Application name, e.g. 'Safari'"),
    },
    async ({ action, appName }) => {
      const name = JSON.stringify(appName);
      let cmd: string;
      if (action === "open") cmd = `open -a ${name}`;
      else if (action === "quit") cmd = `osascript -e 'quit app ${name}'`;
      else cmd = `osascript -e 'tell application ${name} to activate'`;
      const r = await sh(cmd);
      return r.code === 0
        ? json({ action, appName, ok: true })
        : fail({ action, appName, ok: false, error: r.stderr.trim() });
    }
  );

  server.tool(
    "tail_logs",
    "Tail last N lines of a file, or the project err.log + out.log if no path given.",
    {
      path: z.string().optional().describe("Log file path; omit for project err.log + out.log"),
      lines: z.number().int().positive().max(2000).default(100).describe("Lines from end"),
    },
    async ({ path, lines }) => {
      try {
        const targets = path
          ? [resolve(path)]
          : [join(PROJECT_DIR, "err.log"), join(PROJECT_DIR, "out.log")];
        const out: Record<string, string> = {};
        for (const t of targets) {
          const r = await sh(`tail -n ${lines} ${JSON.stringify(t)}`);
          out[basename(t)] = r.code === 0 ? r.stdout : `<error: ${r.stderr.trim()}>`;
        }
        return json({ lines, logs: out });
      } catch (e: any) {
        return fail({ error: e.message });
      }
    }
  );

  return server;
}

// --- Transport (SSE + bearer auth) ------------------------------------------
const app = express();

// Bearer gate on everything. NOTE: no express.json() — SSEServerTransport reads
// the raw POST body itself; pre-parsing would break /message.
app.use((req, res, next) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
});

// One transport + one McpServer PER connection — no shared Server, no crash.
const transports = new Map<string, SSEServerTransport>();

app.get("/sse", async (_req, res) => {
  const transport = new SSEServerTransport("/message", res);
  transports.set(transport.sessionId, transport);
  res.on("close", () => transports.delete(transport.sessionId));
  const server = buildServer();
  await server.connect(transport);
});

app.post("/message", async (req, res) => {
  const sid = String(req.query.sessionId ?? "");
  const transport = transports.get(sid);
  if (!transport) {
    res.status(400).json({ error: "no active session" });
    return;
  }
  await transport.handlePostMessage(req, res);
});

app.listen(PORT, "127.0.0.1", () =>
  console.error(`local-bash-mcp (SSE) v0.2.0 on 127.0.0.1:${PORT} — 9 tools`)
);
