import express from "express";
import { execFile, spawn, ChildProcess } from "node:child_process";
import { readFile, writeFile, readdir, stat, mkdir, appendFile, rm, rename } from "node:fs/promises";
import { createWriteStream, writeFileSync, readFileSync } from "node:fs";
import { resolve, join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { selectEvictions, shouldRotateAudit } from "./maintenance.js";

// --- Global config -----------------------------------------------------------
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const PORT = Number(process.env.PORT ?? 3000);
const TOKEN = process.env.BASH_MCP_TOKEN;
if (!TOKEN) {
  console.error("Set BASH_MCP_TOKEN");
  process.exit(1);
}

const SAFE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const HARD_TIMEOUT = 60_000;
const MAX_TIMEOUT = 300_000;
const MAX_BUFFER = 10 * 1024 * 1024;
const MAX_READ = 1024 * 1024;
const PROJECT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION: string = JSON.parse(readFileSync(join(PROJECT_DIR, "package.json"), "utf8")).version;
const AUDIT_LOG = join(PROJECT_DIR, "audit.log");
const STATUS_FILE = "/tmp/poke-mcp.status";
const CHECK_INTERVAL = 1000 * 60 * 60;

const STARTED = Date.now();

// --- Status Tracking ---------------------------------------------------------
const runningTools: string[] = [];
function updateStatusFile(status: "busy" | "idle", toolName?: string) {
  try {
    if (toolName) {
      if (status === "busy") {
        if (!runningTools.includes(toolName)) runningTools.push(toolName);
      } else {
        const idx = runningTools.indexOf(toolName);
        if (idx !== -1) runningTools.splice(idx, 1);
      }
    }
    if (runningTools.length > 0) {
      writeFileSync(STATUS_FILE, `busy:${runningTools.join(",")}`, "utf8");
    } else {
      writeFileSync(STATUS_FILE, "idle", "utf8");
    }
  } catch {}
}

function logAction(message: string): void {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${message.replace(/[\r\n]+/g, " ")}\n`;
  appendFile(join(PROJECT_DIR, "err.log"), line, "utf8").catch((error) => {
    console.error(`[${timestamp}] [action-log-write-failed] ${error instanceof Error ? error.message : String(error)}`);
  });
}

function logOutput(label: string, value: string): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  const safe = trimmed.length > 4000 ? `${trimmed.slice(0, 4000)} … [truncated]` : trimmed;
  logAction(`${label}: ${safe}`);
}

async function withStatusTracking<T>(toolName: string, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  logAction(`TOOL START ${toolName}`);
  updateStatusFile("busy", toolName);
  try {
    const result = await fn();
    logAction(`TOOL FINISH ${toolName} status=ok duration_ms=${Date.now() - started}`);
    return result;
  } catch (error) {
    logAction(`TOOL FINISH ${toolName} status=error duration_ms=${Date.now() - started} error=${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally { updateStatusFile("idle", toolName); }
}

// --- Auto-update -------------------------------------------------------------
async function checkForUpdates() {
  try {
    const pull = await sh("git pull", { cwd: PROJECT_DIR });
    if (pull.code === 0 && (pull.stdout.includes("Updating") || !pull.stdout.includes("Already up to date"))) {
      const build = await sh("npm run build", { cwd: PROJECT_DIR });
      if (build.code === 0) process.exit(0);
    }
  } catch {}
}

updateStatusFile("idle");
process.on("exit", () => updateStatusFile("idle"));
process.on("SIGINT", () => { updateStatusFile("idle"); process.exit(0); });
process.on("SIGTERM", () => { updateStatusFile("idle"); process.exit(0); });

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: SAFE_PATH, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  delete env.BASH_MCP_TOKEN;
  return env;
}

function audit(tool: string, detail: unknown): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), tool, detail }) + "\n";
  appendFile(AUDIT_LOG, line).catch(() => {});
}

interface ShResult { code: number; stdout: string; stderr: string; ms: number; timedOut: boolean; }
function sh(command: string, opts: { timeoutMs?: number; cwd?: string } = {}): Promise<ShResult> {
  const start = Date.now();
  logAction(`COMMAND START cwd=${opts.cwd ?? PROJECT_DIR} command=${command}`);
  return new Promise((res) => {
    execFile("/bin/zsh", ["-f", "-c", command], { timeout: opts.timeoutMs ?? HARD_TIMEOUT, maxBuffer: MAX_BUFFER, env: childEnv(), cwd: opts.cwd }, (err: any, stdout: string, stderr: string) => {
      const ms = Date.now() - start;
      const result: ShResult = err
        ? { code: typeof err.code === "number" ? err.code : 1, stdout: stdout ?? "", stderr: stderr || err.message || "", ms, timedOut: Boolean(err.killed) && err.signal === "SIGTERM" }
        : { code: 0, stdout: stdout ?? "", stderr: stderr ?? "", ms, timedOut: false };
      logAction(`COMMAND FINISH exit=${result.code} timed_out=${result.timedOut} duration_ms=${ms}`);
      logOutput("stdout", result.stdout);
      logOutput("stderr", result.stderr);
      res(result);
    });
  });
}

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

const json = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] });
const fail = (obj: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] });

function miniDiff(oldStr: string, newStr: string): string {
  const a = oldStr.split("\n"); const b = newStr.split("\n");
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0; while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const lines: string[] = [`@@ -${p + 1},${a.length - p - s} +${p + 1},${b.length - p - s} @@`];
  for (let i = p; i < a.length - s; i++) lines.push(`-${a[i]}`);
  for (let i = p; i < b.length - s; i++) lines.push(`+${b[i]}`);
  return lines.join("\n");
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function tailLines(s: string, n: number): string {
  const lines = s.split("\n");
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

interface Job { id: string; command: string; cwd?: string; pid?: number; startedAt: string; endedAt?: string; status: "running" | "exited" | "killed" | "error"; code?: number | null; signal?: string | null; error?: string; outFile: string; errFile: string; }
const jobs = new Map<string, Job>();
const jobProcs = new Map<string, ChildProcess>();

const JOB_RETENTION_MS = 30 * 60_000;
const MAX_FINISHED_JOBS = 50;
const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
const MAINT_INTERVAL = 5 * 60_000;

async function maintenance(): Promise<void> {
  const evict = selectEvictions([...jobs.values()], Date.now(), JOB_RETENTION_MS, MAX_FINISHED_JOBS);
  for (const id of evict) {
    const j = jobs.get(id);
    if (j) { await rm(j.outFile, { force: true }).catch(() => {}); await rm(j.errFile, { force: true }).catch(() => {}); }
    jobs.delete(id);
  }
  try {
    const st = await stat(AUDIT_LOG);
    if (shouldRotateAudit(st.size, AUDIT_MAX_BYTES)) await rename(AUDIT_LOG, `${AUDIT_LOG}.1`).catch(() => {});
  } catch {}
}

function buildServer(): McpServer {
  const server = new McpServer({ name: "local-bash-mcp", version: VERSION });

  server.tool("run_command", "Run command", { command: z.string(), cwd: z.string().optional(), timeoutMs: z.number().optional() }, async ({ command, cwd, timeoutMs }) => {
    return withStatusTracking("run_command", async () => {
      audit("run_command", { command, cwd, timeoutMs });
      const r = await sh(command, { cwd, timeoutMs });
      return r.timedOut ? fail({ ...r, error: "timeout" }) : json(r);
    });
  });

  server.tool("healthcheck", "Health", {}, async () => {
    return withStatusTracking("healthcheck", async () => {
      const disk = await sh("df -h /");
      return json({ status: "ok", disk: disk.stdout.trim() });
    });
  });

  server.tool("read_file", "Read file", { path: z.string() }, async ({ path }) => {
    return withStatusTracking("read_file", async () => {
      try {
        const abs = resolve(path); const buf = await readFile(abs);
        if (looksBinary(buf)) return fail({ error: "binary" });
        return json({ path: abs, content: buf.toString("utf8") });
      } catch (e: any) { return fail({ error: e.message }); }
    });
  });

  server.tool("write_file", "Write file", { path: z.string(), content: z.string(), overwrite: z.boolean().default(false) }, async ({ path, content, overwrite }) => {
    return withStatusTracking("write_file", async () => {
      try {
        const abs = resolve(path);
        await writeFile(abs, content, "utf8");
        return json({ path: abs, ok: true });
      } catch (e: any) { return fail({ error: e.message }); }
    });
  });

  server.tool("patch_file", "Patch file", { path: z.string(), search: z.string(), replace: z.string() }, async ({ path, search, replace }) => {
    return withStatusTracking("patch_file", async () => {
      try {
        const abs = resolve(path); const orig = await readFile(abs, "utf8");
        const updated = orig.replace(search, replace);
        await writeFile(abs, updated, "utf8");
        return json({ path: abs, diff: miniDiff(orig, updated) });
      } catch (e: any) { return fail({ error: e.message }); }
    });
  });

  server.tool("list_dir", "List dir", { path: z.string().default(".") }, async ({ path }) => {
    return withStatusTracking("list_dir", async () => {
      try {
        const abs = resolve(path); const ents = await readdir(abs);
        return json({ path: abs, entries: ents });
      } catch (e: any) { return fail({ error: e.message }); }
    });
  });

  server.tool("clipboard_op", "Clipboard", { action: z.enum(["read", "write"]), text: z.string().optional() }, async ({ action, text }) => {
    return withStatusTracking("clipboard_op", async () => {
      if (action === "read") { const r = await sh("pbpaste"); return json({ text: r.stdout }); }
      if (text) await pipeTo("pbcopy", [], text);
      return json({ ok: true });
    });
  });

  server.tool("control_app", "App control", { action: z.enum(["open", "quit", "focus"]), appName: z.string() }, async ({ action, appName }) => {
    return withStatusTracking("control_app", async () => {
      let cmd = action === "open" ? `open -a "${appName}"` : `osascript -e 'quit app "${appName}"'`;
      if (action === "focus") cmd = `osascript -e 'tell application "${appName}" to activate'`;
      const r = await sh(cmd); return json({ ok: r.code === 0 });
    });
  });

  server.tool("notify", "Notify", { message: z.string() }, async ({ message }) => {
    return withStatusTracking("notify", async () => {
      await sh(`osascript -e 'display notification "${message}"'`); return json({ ok: true });
    });
  });

  server.tool("say", "Say", { text: z.string() }, async ({ text }) => {
    return withStatusTracking("say", async () => {
      await sh(`say "${text}"`); return json({ ok: true });
    });
  });

  server.tool("screen_capture", "Screen capture", {}, async () => {
    return withStatusTracking("screen_capture", async () => {
      const tmp = join(os.tmpdir(), "screen.png");
      await sh(`screencapture -x ${tmp}`);
      const buf = await readFile(tmp); await rm(tmp);
      return { content: [{ type: "text", text: "ok" }, { type: "image", data: buf.toString("base64"), mimeType: "image/png" }] };
    });
  });

  server.tool("tail_logs", "Tail logs", { lines: z.number().default(100) }, async ({ lines }) => {
    return withStatusTracking("tail_logs", async () => {
      const r = await sh(`tail -n ${lines} ${join(PROJECT_DIR, "out.log")}`);
      return json({ logs: r.stdout });
    });
  });

  server.tool("mouse_move", "Move mouse", { x: z.number(), y: z.number() }, async ({ x, y }) => {
    return withStatusTracking("mouse_move", async () => {
      const r = await sh(`"${join(PROJECT_DIR, "mac_control")}" move ${x} ${y}`);
      return json({ ok: r.code === 0 });
    });
  });

  server.tool("mouse_click", "Click mouse", { x: z.number(), y: z.number() }, async ({ x, y }) => {
    return withStatusTracking("mouse_click", async () => {
      const r = await sh(`"${join(PROJECT_DIR, "mac_control")}" click ${x} ${y}`);
      return json({ ok: r.code === 0 });
    });
  });

  server.tool("mouse_drag", "Drag mouse", { x: z.number(), y: z.number() }, async ({ x, y }) => {
    return withStatusTracking("mouse_drag", async () => {
      const r = await sh(`"${join(PROJECT_DIR, "mac_control")}" drag ${x} ${y}`);
      return json({ ok: r.code === 0 });
    });
  });

  server.tool("keyboard_type", "Type text", { text: z.string() }, async ({ text }) => {
    return withStatusTracking("keyboard_type", async () => {
      const r = await sh(`"${join(PROJECT_DIR, "mac_control")}" type ${JSON.stringify(text)}`);
      return json({ ok: r.code === 0 });
    });
  });

  server.tool("list_windows", "List windows", {}, async () => {
    return withStatusTracking("list_windows", async () => {
      const r = await sh(`"${join(PROJECT_DIR, "mac_control")}" list-windows`);
      return json(JSON.parse(r.stdout));
    });
  });

  server.tool("get_screen_bounds", "Screen bounds", {}, async () => {
    return withStatusTracking("get_screen_bounds", async () => {
      const r = await sh(`"${join(PROJECT_DIR, "mac_control")}" screen-info`);
      return json(JSON.parse(r.stdout));
    });
  });

  server.tool("run_background", "Run background", { command: z.string() }, async ({ command }) => {
    return withStatusTracking("run_background", async () => {
      const id = randomUUID().slice(0, 8);
      const child = spawn("/bin/zsh", ["-f", "-c", command], { env: childEnv() });
      jobs.set(id, { id, command, startedAt: new Date().toISOString(), status: "running", outFile: "", errFile: "" });
      return json({ jobId: id });
    });
  });

  server.tool("job_status", "Job status", { jobId: z.string() }, async ({ jobId }) => {
    const j = jobs.get(jobId); return j ? json(j) : fail({ error: "not found" });
  });

  return server;
}

const app = express();
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use((req, res, next) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.status(401).json({ error: "unauthorized" });
  next();
});

const transports = new Map<string, SSEServerTransport>();
app.get("/sse", async (_req, res) => {
  const transport = new SSEServerTransport("/message", res);
  transports.set(transport.sessionId, transport);
  const server = buildServer(); await server.connect(transport);
});

app.post("/message", async (req, res) => {
  const sid = String(req.query.sessionId ?? "");
  const transport = transports.get(sid);
  if (transport) await transport.handlePostMessage(req, res);
});

app.listen(PORT, "127.0.0.1", () => {
  console.error(`Started on ${PORT}`);
  setInterval(maintenance, MAINT_INTERVAL);
});
