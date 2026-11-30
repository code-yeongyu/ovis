import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env["OVIS_MODEL_PROBE_FAKE_LOG"];
const fixture = process.env["OVIS_MODEL_PROBE_FAKE_RESULT"];
if (log === undefined || fixture === undefined || readdirSync(process.cwd()).length !== 0) process.exit(1);

const args = process.argv.slice(2);
const codex = args.join(" ") === "app-server";
const acp = args.join(" ") === "--acp";
const cli = args.join(" ") === "--list-models --output-format json";
if (!codex && !acp && !cli) process.exit(1);
appendFileSync(log, `${JSON.stringify({ pid: process.pid, cwd: process.cwd() })}\n`);

const configured: {
  readonly pages?: readonly object[];
  readonly session?: object;
  readonly stall?: boolean;
  readonly cli?: { readonly output: string; readonly status?: number };
} = JSON.parse(readFileSync(fixture, "utf8"));
if (cli) {
  if (configured.cli === undefined) process.exit(1);
  await Bun.write(Bun.stdout, configured.cli.output);
  process.exit(configured.cli.status ?? 0);
}
if (configured.stall) process.on("SIGTERM", () => { /* an agent that does not stop while waiting on its provider */ });

let initialized = false, notified = false, page = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const request: { readonly id?: number; readonly method: string; readonly jsonrpc?: string; readonly params?: Record<string, unknown> } = JSON.parse(line);
  const reply = (result: object) => console.log(JSON.stringify({ ...(acp && { jsonrpc: "2.0" }), id: request.id, result }));
  if (acp && request.jsonrpc !== "2.0") process.exit(1);
  switch (request.method) {
    case "initialize":
      if (codex && JSON.stringify(request.params?.capabilities) !== '{"experimentalApi":true}') process.exit(1);
      if (acp && (request.params?.protocolVersion !== 1 || JSON.stringify(request.params.clientCapabilities) !== '{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}')) process.exit(1);
      initialized = true;
      reply(codex ? { userAgent: "ovis/0.171.0 (test)" } : { protocolVersion: 1 });
      break;
    case "initialized":
      if (!codex || !initialized || request.id !== undefined) process.exit(1);
      notified = true;
      break;
    case "model/list": {
      if (!notified || request.params?.cursor !== (page === 0 ? undefined : `page-${page}`)) process.exit(1);
      if (configured.stall) {
        appendFileSync(log, "waiting\n");
        break;
      }
      const result = configured.pages?.[page++];
      if (result === undefined) process.exit(1);
      reply(result);
      break;
    }
    case "session/new":
      if (!acp || !initialized || request.params?.cwd !== process.cwd() || JSON.stringify(request.params.mcpServers) !== "[]" || configured.session === undefined) process.exit(1);
      reply(configured.session);
      break;
    default:
      process.exit(1);
  }
}
