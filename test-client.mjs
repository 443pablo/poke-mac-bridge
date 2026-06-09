// E2E: through the auth proxy, run a tools/call and read the result off the SSE channel.
const BASE = process.env.BASE ?? "http://127.0.0.1:3002";
const TOKEN = process.env.BASH_MCP_TOKEN;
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

// pump SSE
(async () => {
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    parse(dec.decode(value, { stream: true }));
  }
})();

// wait for endpoint
for (let i = 0; i < 50 && !endpoint; i++) await new Promise((r) => setTimeout(r, 50));
if (!endpoint) throw new Error("no endpoint event");
const post = (body) =>
  fetch(`${BASE}${endpoint}`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify(body) });

await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_command", arguments: { command: "echo PROXY_OK && id -un" } } });

// wait for the id:2 result on SSE
for (let i = 0; i < 100; i++) {
  const hit = results.find((r) => r.id === 2);
  if (hit) { console.log("RESULT:", JSON.stringify(hit.result?.content ?? hit)); process.exit(0); }
  await new Promise((r) => setTimeout(r, 50));
}
throw new Error("no tools/call result received over SSE");
