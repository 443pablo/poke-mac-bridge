// E2E verify v0.3.0: drives every new/changed tool over the live SSE channel.
const BASE = process.env.BASE ?? "http://127.0.0.1:3000";
const TOKEN = process.env.BASH_MCP_TOKEN;
if (!TOKEN) throw new Error("set BASH_MCP_TOKEN");
const H = { Authorization: `Bearer ${TOKEN}` };

const sseRes = await fetch(`${BASE}/sse`, { headers: H });
if (!sseRes.ok) throw new Error(`SSE GET failed: ${sseRes.status}`);
const reader = sseRes.body.getReader();
const dec = new TextDecoder();
let buf = "";
let endpoint = null;
const results = [];
function parse(chunk) {
  buf += chunk;
  const frames = buf.split("\n\n");
  buf = frames.pop();
  for (const f of frames) {
    const ev = /event: (.*)/.exec(f)?.[1];
    const data = /data: (.*)/s.exec(f)?.[1];
    if (ev === "endpoint") endpoint = data.trim();
    else if (data) { try { results.push(JSON.parse(data)); } catch {} }
  }
}
(async () => {
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    parse(dec.decode(value, { stream: true }));
  }
})();
for (let i = 0; i < 50 && !endpoint; i++) await new Promise((r) => setTimeout(r, 50));
if (!endpoint) throw new Error("no endpoint event");
const post = (body) =>
  fetch(`${BASE}${endpoint}`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify(body) });

let ID = 10;
async function call(name, args) {
  const id = ++ID;
  await post({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  for (let i = 0; i < 200; i++) {
    const hit = results.find((r) => r.id === id);
    if (hit) {
      const c = hit.result?.content ?? [];
      const text = c.find((x) => x.type === "text")?.text;
      const hasImage = c.some((x) => x.type === "image");
      return { isError: hit.result?.isError ?? false, text, hasImage, raw: hit };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no result for ${name}`);
}

await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify", version: "0" } } });
await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
await new Promise((r) => setTimeout(r, 200));

const checks = [];
const ok = (label, cond, extra = "") => checks.push(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);

// 1. token leak fix
let r = await call("run_command", { command: "echo TOKEN=[$BASH_MCP_TOKEN]" });
ok("token stripped from child env", r.text.includes("TOKEN=[]"), r.text.match(/TOKEN=\[.*?\]/)?.[0]);

// 2. non-zero exit not flagged as error
r = await call("run_command", { command: "echo hi | grep nomatch" });
ok("non-zero grep is NOT isError", r.isError === false, `isError=${r.isError} code=${JSON.parse(r.text).code}`);

// 3. cwd param
r = await call("run_command", { command: "pwd", cwd: "/tmp" });
ok("cwd honored", JSON.parse(r.text).stdout.trim().includes("tmp"), JSON.parse(r.text).stdout.trim());

// 4. write_file create + refuse clobber + overwrite
const tf = "/tmp/bashmcp-verify-write.txt";
await call("run_command", { command: `rm -f ${tf}` });
r = await call("write_file", { path: tf, content: "v1" });
ok("write_file creates", !r.isError && JSON.parse(r.text).created === true);
r = await call("write_file", { path: tf, content: "v2" });
ok("write_file refuses clobber", r.isError === true);
r = await call("write_file", { path: tf, content: "v2", overwrite: true });
ok("write_file overwrite=true", !r.isError && JSON.parse(r.text).overwritten === true);

// 5. notify
r = await call("notify", { message: "verify run", title: "poke-mac-bridge", sound: "Glass" });
ok("notify", !r.isError);

// 6. screen_capture returns image
r = await call("screen_capture", {});
ok("screen_capture returns image", r.hasImage === true, r.isError ? r.text : "image block present");

// 7. background job lifecycle
r = await call("run_background", { command: "for i in 1 2 3; do echo line$i; sleep 1; done" });
const jobId = JSON.parse(r.text).jobId;
ok("run_background starts", !r.isError && !!jobId, `jobId=${jobId}`);
await new Promise((res) => setTimeout(res, 1500));
r = await call("job_status", { jobId });
ok("job_status running", JSON.parse(r.text).status === "running");
r = await call("job_output", { jobId });
ok("job_output streaming", JSON.parse(r.text).stdout.includes("line1"));
await new Promise((res) => setTimeout(res, 2500));
r = await call("job_status", { jobId });
ok("job_status exited", JSON.parse(r.text).status === "exited", `code=${JSON.parse(r.text).code}`);

// 8. job_kill on a long sleeper
r = await call("run_background", { command: "sleep 300" });
const killId = JSON.parse(r.text).jobId;
await new Promise((res) => setTimeout(res, 500));
r = await call("job_kill", { jobId: killId });
ok("job_kill sends signal", !r.isError);
await new Promise((res) => setTimeout(res, 800));
r = await call("job_status", { jobId: killId });
ok("job_kill stops job", JSON.parse(r.text).status === "killed", JSON.parse(r.text).status);

// 9. healthcheck includes jobs
r = await call("healthcheck", {});
ok("healthcheck reports jobs + version", JSON.parse(r.text).version === "0.3.0" && "jobs" in JSON.parse(r.text));

console.log("\n" + checks.join("\n"));
const failed = checks.filter((c) => c.startsWith("FAIL")).length;
console.log(`\n${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);
