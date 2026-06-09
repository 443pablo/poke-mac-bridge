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
// Per spec: disable TLS verification globally (server) and propagate to every
// child subshell via childEnv() below. NOTE: this turns off cert validation for
// any node/https in this process and its children. Intentional per request.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const PORT = Number(process.env.PORT ?? 3000);
const TOKEN = process.env.BASH_MCP_TOKEN;
if (!TOKEN) {
  console.error("Set BASH_MCP_TOKEN");
  process.exit(1);
}

const SAFE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const HARD_TIMEOUT = 60_000; // 60s default cap
const MAX_TIMEOUT = 300_000; // 5min ceiling for foreground run_command override
const MAX_BUFFER = 10 * 1024 * 1024; // 10MB stdout cap
const MAX_READ = 1024 * 1024; // 1MB file read cap
// Repo root, derived from this file's location (dist/index.js → up one) so a
// stranger's `git clone && ./setup.sh` works without editing a hardcoded path.
const PROJECT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION: string = JSON.parse(readFileSync(join(PROJECT_DIR, "package.json"), "utf8")).version;
const AUDIT_LOG = join(PROJECT_DIR, "audit.log");
const STATUS_FILE = "/tmp/poke-mcp.status";
const CHECK_INTERVAL = 1000 * 60 * 60; // 1 hour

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

async function withStatusTracking<T>(toolName: string, fn: () => Promise<T>): Promise<T> {
  updateStatusFile("busy", toolName);
  try {
    return await fn();
  } finally {
    updateStatusFile("idle", toolName);
  }
}

// --- Auto-update -------------------------------------------------------------
async function checkForUpdates() {
  try {
    console.error("[update] Checking for updates...");
    const pull = await sh("git pull", { cwd: PROJECT_DIR });
    if (pull.code === 0 && (pull.stdout.includes("Updating") || !pull.stdout.includes("Already up to date"))) {
      console.error("[update] Changes detected, building and restarting...");
      audit("auto_update", { action: "pull", stdout: pull.stdout });
      const build = await sh("npm run build", { cwd: PROJECT_DIR });
      if (build.code === 0) {
        console.error("[update] Build successful, exiting for LaunchAgent restart");
        process.exit(0);
      } else {
        console.error("[update] Build failed", build.stderr);
        audit("auto_update", { action: "build_failed", stderr: build.stderr });
      }
    }
  } catch (e: any) {
    console.error("[update] Error:", e.message);
  }
}

// Initial status
updateStatusFile("idle");

// Cleanup on exit
process.on("exit", () => updateStatusFile("idle"));
process.on("SIGINT", () => { updateStatusFile("idle"); process.exit(0); });
process.on("SIGTERM", () => { updateStatusFile("idle"); process.exit(0); });

// Child env: inherit, force a clean PATH, and STRIP the bearer token so no
// subprocess (or prompt-injected `echo $BASH_MCP_TOKEN`, `ps eww`, third-party
// CLI) can read or leak it. Spread-then-delete keeps LANG/TMPDIR/etc.
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: SAFE_PATH, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  delete env.BASH_MCP_TOKEN;
  return env;
}

// Append-only audit trail. Fire-and-forget; this box is full RCE so we always
// want a record of what ran. Never throws into a handler.
function audit(tool: string, detail: unknown): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), tool, detail }) + "\n";
  appendFile(AUDIT_LOG, line).catch(() => {});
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

function sh(
  command: string,
  opts: { timeoutMs?: number; cwd?: string } = {}
): Promise<ShResult> {
  const start = Date.now();
  return new Promise((res) => {
    execFile(
      "/bin/zsh",
      ["-f", "-c", command],
      {
        timeout: opts.timeoutMs ?? HARD_TIMEOUT,
        maxBuffer: MAX_BUFFER,
        env: childEnv(),
        cwd: opts.cwd,
      },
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

// Last N lines of a (possibly large) string.
function tailLines(s: string, n: number): string {
  const lines = s.split("\n");
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

// --- Background jobs (module-scope so they survive SSE reconnects) -----------
interface Job {
  id: string;
  command: string;
  cwd?: string;
  pid?: number;
  startedAt: string;
  endedAt?: string;
  status: "running" | "exited" | "killed" | "error";
  code?: number | null;
  signal?: string | null;
  error?: string;
  outFile: string;
  errFile: string;
}
const jobs = new Map<string, Job>();
const jobProcs = new Map<string, ChildProcess>(); // live handles, not serialized

// --- Maintenance: bound memory + disk over long uptime ----------------------
const JOB_RETENTION_MS = 30 * 60_000; // keep finished job records + /tmp output 30min
const MAX_FINISHED_JOBS = 50; // hard cap on retained finished jobs
const AUDIT_MAX_BYTES = 5 * 1024 * 1024; // rotate audit.log past 5MB
const MAINT_INTERVAL = 5 * 60_000;

async function maintenance(): Promise<void> {
  // Evict finished jobs by age, then by count (oldest first), deleting their
  // /tmp output files so neither the Map nor /tmp grows without bound.
  const evict = selectEvictions([...jobs.values()], Date.now(), JOB_RETENTION_MS, MAX_FINISHED_JOBS);
  for (const id of evict) {
    const j = jobs.get(id);
    if (j) {
      await rm(j.outFile, { force: true }).catch(() => {});
      await rm(j.errFile, { force: true }).catch(() => {});
    }
    jobs.delete(id);
  }
  // Rotate the audit log if it has grown large (single backup, overwritten).
  try {
    const st = await stat(AUDIT_LOG);
    if (shouldRotateAudit(st.size, AUDIT_MAX_BYTES)) await rename(AUDIT_LOG, `${AUDIT_LOG}.1`).catch(() => {});
  } catch {}
}

// --- Server ------------------------------------------------------------------
function buildServer(): McpServer {
  const server = new McpServer({ name: "local-bash-mcp", version: VERSION });

  // A. Core ------------------------------------------------------------------
  server.tool(
    "run_command",
    "Run a shell command in a clean `zsh -f` subshell. Any exit code is returned (non-zero is NOT an error — grep/test/diff exit non-zero normally). Returns {code, stdout, stderr, ms, timedOut}.",
    {
      command: z.string().describe("Shell command to execute"),
      cwd: z.string().optional().describe("Working directory (default: server root /). Pass an absolute path; relative paths resolve against /"),
      timeoutMs: z.number().int().positive().max(MAX_TIMEOUT).optional().describe(`Timeout in ms (default 60000, max ${MAX_TIMEOUT}). For tasks longer than this use run_background.`),
    },
    async ({ command, cwd, timeoutMs }) => {
      return withStatusTracking("run_command", async () => {
        audit("run_command", { command, cwd, timeoutMs });
        const r = await sh(command, { cwd, timeoutMs });
        // Success on any clean exit OR ordinary non-zero. Only flag genuine
        // failures (timeout / buffer overflow) so the model doesn't misread
        // a normal non-zero `grep`/`diff` as a tool error.
        if (r.timedOut) return fail({ ...r, error: "command timed out" });
        return json(r);
      });
    }
  );

  server.tool(
    "healthcheck",
    "Quick server health: uptime, disk (df -h /), memory, and live background-job count.",
    {},
    async () => {
      return withStatusTracking("healthcheck", async () => {
        const [disk, mem] = await Promise.all([
          sh("df -h /"),
          sh("top -l 1 -n 0 | grep -i PhysMem"),
        ]);
        const running = [...jobs.values()].filter((j) => j.status === "running").length;
        return json({
          status: "ok",
          version: VERSION,
          serverUptimeSec: Math.round((Date.now() - STARTED) / 1000),
          hostUptimeSec: Math.round(os.uptime()),
          loadAvg: os.loadavg(),
          disk: disk.stdout.trim(),
          memory: mem.stdout.trim() || `${Math.round(os.freemem() / 1e6)}MB free / ${Math.round(os.totalmem() / 1e6)}MB`,
          jobs: { total: jobs.size, running },
        });
      });
    }
  );

  // B. Safe file & git -------------------------------------------------------
  server.tool(
    "read_file",
    "Read a UTF-8 text file (max 1MB). Refuses binary files. Returns {path, size, truncated, content}.",
    { path: z.string().describe("Absolute or relative file path") },
    async ({ path }) => {
      return withStatusTracking("read_file", async () => {
        audit("read_file", { path });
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
      });
    }
  );

  server.tool(
    "write_file",
    "Create or overwrite a file with exact content. Refuses to clobber an existing file unless overwrite=true. Set makeDirs=true to create missing parent directories.",
    {
      path: z.string().describe("File path to write"),
      content: z.string().describe("Full file content"),
      overwrite: z.boolean().default(false).describe("Allow replacing an existing file"),
      makeDirs: z.boolean().default(false).describe("Create missing parent directories"),
    },
    async ({ path, content, overwrite, makeDirs }) => {
      return withStatusTracking("write_file", async () => {
        audit("write_file", { path, bytes: Buffer.byteLength(content), overwrite, makeDirs });
        try {
          const abs = resolve(path);
          let existed = false;
          try {
            await stat(abs);
            existed = true;
          } catch {}
          if (existed && !overwrite) return fail({ error: "file exists; pass overwrite=true to replace", path: abs });
          if (makeDirs) await mkdir(dirname(abs), { recursive: true });
          await writeFile(abs, content, "utf8");
          return json({ path: abs, bytes: Buffer.byteLength(content), created: !existed, overwritten: existed });
        } catch (e: any) {
          return fail({ error: e.message, path });
        }
      });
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
      return withStatusTracking("patch_file", async () => {
        audit("patch_file", { path });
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
      });
    }
  );

  server.tool(
    "list_dir",
    "List a directory with metadata (size, mtime, isDirectory), sorted newest first.",
    { path: z.string().default(".").describe("Directory path") },
    async ({ path }) => {
      return withStatusTracking("list_dir", async () => {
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
      });
    }
  );

  server.tool(
    "git_status",
    "High-level git status for a repo: branch, ahead/behind, staged/unstaged/untracked, clean flag.",
    { path: z.string().default(PROJECT_DIR).describe("Repo path") },
    async ({ path }) => {
      return withStatusTracking("git_status", async () => {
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
      return withStatusTracking("clipboard_op", async () => {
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
      });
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
      return withStatusTracking("control_app", async () => {
        audit("control_app", { action, appName });
        const name = JSON.stringify(appName);
        let cmd: string;
        if (action === "open") cmd = `open -a ${name}`;
        else if (action === "quit") cmd = `osascript -e 'quit app ${name}'`;
        else cmd = `osascript -e 'tell application ${name} to activate'`;
        const r = await sh(cmd);
        return r.code === 0
          ? json({ action, appName, ok: true })
          : fail({ action, appName, ok: false, error: r.stderr.trim() });
      });
    }
  );

  server.tool(
    "notify",
    "Post a macOS desktop notification (Notification Center).",
    {
      message: z.string().describe("Notification body"),
      title: z.string().default("Poke").describe("Notification title"),
      subtitle: z.string().optional().describe("Optional subtitle"),
      sound: z.string().optional().describe("Sound name, e.g. 'Glass', 'Ping', 'Submarine'"),
    },
    async ({ message, title, subtitle, sound }) => {
      return withStatusTracking("notify", async () => {
        audit("notify", { title, message });
        const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        let body = `display notification "${esc(message)}" with title "${esc(title)}"`;
        if (subtitle) body += ` subtitle "${esc(subtitle)}"`;
        if (sound) body += ` sound name "${esc(sound)}"`;
        const r = await sh(`osascript -e ${JSON.stringify(body)}`);
        return r.code === 0 ? json({ ok: true, title, message }) : fail({ ok: false, error: r.stderr.trim() });
      });
    }
  );

  server.tool(
    "say",
    "Speak text aloud through the Mac speakers (macOS `say`).",
    {
      text: z.string().describe("Text to speak"),
      voice: z.string().optional().describe("Voice name, e.g. 'Samantha', 'Daniel'"),
      rate: z.number().int().positive().max(500).optional().describe("Words per minute"),
    },
    async ({ text, voice, rate }) => {
      return withStatusTracking("say", async () => {
        audit("say", { text, voice, rate });
        const args = ["say"];
        if (voice) args.push("-v", JSON.stringify(voice));
        if (rate) args.push("-r", String(rate));
        args.push(JSON.stringify(text));
        const r = await sh(args.join(" "));
        return r.code === 0 ? json({ ok: true, spoke: text }) : fail({ ok: false, error: r.stderr.trim() });
      });
    }
  );

  server.tool(
    "screen_capture",
    "Capture the Mac screen and return it as a PNG image. Captures the full main display by default.",
    {
      display: z.number().int().positive().optional().describe("Display number (1 = main). Omit for main."),
    },
    async ({ display }) => {
      return withStatusTracking("screen_capture", async () => {
        audit("screen_capture", { display });
        const tmp = join(os.tmpdir(), `bashmcp-screen-${randomUUID().slice(0, 8)}.png`);
        const dflag = display ? `-D ${display}` : "";
        const r = await sh(`screencapture -x ${dflag} ${JSON.stringify(tmp)}`);
        if (r.code !== 0) return fail({ ok: false, error: r.stderr.trim() || "screencapture failed (check Screen Recording permission for node)" });
        try {
          const buf = await readFile(tmp);
          await sh(`rm -f ${JSON.stringify(tmp)}`);
          return {
            content: [
              { type: "text" as const, text: JSON.stringify({ ok: true, bytes: buf.length }) },
              { type: "image" as const, data: buf.toString("base64"), mimeType: "image/png" },
            ],
          };
        } catch (e: any) {
          return fail({ ok: false, error: e.message });
        }
      });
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
      return withStatusTracking("tail_logs", async () => {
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
      });
    }
  );

  // D. Background jobs -------------------------------------------------------
  server.tool(
    "run_background",
    "Start a long-running command in the background (no 60s cap). Returns a jobId immediately. Poll with job_status / job_output, stop with job_kill. Use this instead of run_command for builds, installs, servers.",
    {
      command: z.string().describe("Shell command to run detached"),
      cwd: z.string().optional().describe("Working directory (absolute path)"),
    },
    async ({ command, cwd }) => {
      return withStatusTracking("run_background", async () => {
        audit("run_background", { command, cwd });
        const id = randomUUID().slice(0, 8);
        const outFile = join(os.tmpdir(), `bashmcp-job-${id}.out`);
        const errFile = join(os.tmpdir(), `bashmcp-job-${id}.err`);
        const job: Job = {
          id,
          command,
          cwd,
          startedAt: new Date().toISOString(),
          status: "running",
          outFile,
          errFile,
        };
        try {
          const child = spawn("/bin/zsh", ["-f", "-c", command], { env: childEnv(), cwd });
          job.pid = child.pid;
          const o = createWriteStream(outFile);
          const e = createWriteStream(errFile);
          child.stdout.pipe(o);
          child.stderr.pipe(e);
          child.on("exit", (code, signal) => {
            job.status = signal ? "killed" : "exited";
            job.code = code;
            job.signal = signal;
            job.endedAt = new Date().toISOString();
            jobProcs.delete(id);
          });
          child.on("error", (err) => {
            job.status = "error";
            job.error = err.message;
            job.endedAt = new Date().toISOString();
            jobProcs.delete(id);
          });
          jobs.set(id, job);
          jobProcs.set(id, child);
          return json({ jobId: id, pid: child.pid, status: "running" });
        } catch (err: any) {
          job.status = "error";
          job.error = err.message;
          jobs.set(id, job);
          return fail({ jobId: id, error: err.message });
        }
      });
    }
  );

  server.tool(
    "job_status",
    "Status of one background job, or list all jobs if no id given.",
    { jobId: z.string().optional().describe("Job id; omit to list all") },
    async ({ jobId }) => {
      return withStatusTracking("job_status", async () => {
        if (!jobId) {
          return json({
            jobs: [...jobs.values()].map((j) => ({
              jobId: j.id,
              status: j.status,
              command: j.command,
              pid: j.pid,
              startedAt: j.startedAt,
              endedAt: j.endedAt,
              code: j.code,
            })),
          });
        }
        const j = jobs.get(jobId);
        if (!j) return fail({ error: "no such job", jobId });
        return json({
          jobId: j.id,
          status: j.status,
          command: j.command,
          cwd: j.cwd,
          pid: j.pid,
          startedAt: j.startedAt,
          endedAt: j.endedAt,
          code: j.code,
          signal: j.signal,
          error: j.error,
        });
      });
    }
  );

  server.tool(
    "job_output",
    "Tail stdout/stderr of a background job.",
    {
      jobId: z.string().describe("Job id"),
      lines: z.number().int().positive().max(5000).default(200).describe("Lines from end of each stream"),
    },
    async ({ jobId, lines }) => {
      return withStatusTracking("job_output", async () => {
        const j = jobs.get(jobId);
        if (!j) return fail({ error: "no such job", jobId });
        const readTail = async (f: string) => {
          try {
            const buf = await readFile(f, "utf8");
            return tailLines(buf, lines);
          } catch {
            return "";
          }
        };
        const [stdout, stderr] = await Promise.all([readTail(j.outFile), readTail(j.errFile)]);
        return json({ jobId: j.id, status: j.status, code: j.code, stdout, stderr });
      });
    }
  );

  server.tool(
    "job_kill",
    "Stop a running background job (SIGTERM, then SIGKILL if it ignores it).",
    {
      jobId: z.string().describe("Job id"),
      signal: z.enum(["SIGTERM", "SIGKILL", "SIGINT"]).default("SIGTERM").describe("Signal to send"),
    },
    async ({ jobId, signal }) => {
      return withStatusTracking("job_kill", async () => {
        audit("job_kill", { jobId, signal });
        const j = jobs.get(jobId);
        if (!j) return fail({ error: "no such job", jobId });
        const child = jobProcs.get(jobId);
        if (!child || j.status !== "running") return json({ jobId, status: j.status, note: "not running" });
        try {
          child.kill(signal);
          // Escalate to SIGKILL after 5s grace if still alive.
          if (signal !== "SIGKILL") {
            setTimeout(() => {
              if (jobProcs.has(jobId)) {
                try {
                  jobProcs.get(jobId)!.kill("SIGKILL");
                } catch {}
              }
            }, 5000);
          }
          return json({ jobId, sent: signal, ok: true });
        } catch (e: any) {
          return fail({ jobId, error: e.message });
        }
      });
    }
  );

  return server;
}

// --- Transport (SSE + bearer auth) ------------------------------------------
const app = express();

// Unauthenticated liveness probe — no token, no secrets. For tunnel/uptime
// monitors so they don't have to hold the bearer.
app.get("/health", (_req, res) => {
  res.json({ ok: true, version: VERSION, uptimeSec: Math.round((Date.now() - STARTED) / 1000) });
});

// Bearer gate on everything else. NOTE: no express.json() — SSEServerTransport
// reads the raw POST body itself; pre-parsing would break /message.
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

app.listen(PORT, "127.0.0.1", () => {
  console.error(`local-bash-mcp (SSE) v${VERSION} on 127.0.0.1:${PORT} — 17 tools`);
  checkForUpdates();
  setInterval(checkForUpdates, CHECK_INTERVAL);
  setInterval(maintenance, MAINT_INTERVAL);
});
