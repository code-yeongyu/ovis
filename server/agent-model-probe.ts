import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentModelChoice, AgentModels } from "../shared/agent-models.ts";
import { record } from "./acp/messages.ts";
import { listedModels, modelSelects } from "./acp/model-choices.ts";
import { resolveHarness, type HarnessCommand } from "./agent-tools/harnesses.ts";
import { modelPage } from "./approvals/codex-models.ts";
import { cliModelList } from "./agent-model-cli.ts";

export const AGENT_MODEL_PROBE_MS = 15_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const ownGroup = process.platform !== "win32";

type Wire = "codex" | "acp";
type Json = Record<string, unknown>;
interface Rpc {
  readonly request: (method: string, params: Json) => Promise<Json | null>;
  readonly notify: (method: string) => Promise<void>;
}

async function codexModels(rpc: Rpc): Promise<AgentModels | null> {
  if (await rpc.request("initialize", { clientInfo: { name: "ovis", title: "Ovis", version: "0" }, capabilities: { experimentalApi: true } }) === null) return null;
  await rpc.notify("initialized");
  const models: AgentModelChoice[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 8; page++) {
    const result = modelPage(await rpc.request("model/list", cursor === null ? {} : { cursor }));
    if (result === null) return null;
    models.push(...result.models);
    if (result.next === null) return { models, efforts: [] };
    cursor = result.next;
  }
  return null;
}

async function acpModels(rpc: Rpc, cwd: string): Promise<AgentModels | null> {
  const initialized = await rpc.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "ovis", version: "0" },
  });
  if (initialized?.protocolVersion !== 1) return null;
  const session = await rpc.request("session/new", { cwd, mcpServers: [] });
  const { model, effort } = modelSelects(Array.isArray(session?.configOptions) ? session.configOptions : null);
  const available = record(session?.models)?.availableModels;
  if (model === undefined && !Array.isArray(available)) return null;
  return { models: model?.choices ?? listedModels(Array.isArray(available) ? available : null), efforts: effort?.choices ?? [] };
}

function parseMessage(line: string): Json | null {
  try {
    return record(JSON.parse(line));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function withinDeadline(signal: AbortSignal, run: () => Promise<AgentModels | null>): Promise<AgentModels | null> {
  if (signal.aborted) return null;
  const timeout = Promise.withResolvers<null>();
  const expire = () => timeout.resolve(null);
  signal.addEventListener("abort", expire, { once: true });
  try {
    return await Promise.race([run(), timeout.promise]);
  } finally {
    signal.removeEventListener("abort", expire);
  }
}

async function stopProbe(child: Pick<Bun.Subprocess, "pid" | "kill" | "exited">, reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    // Direct argv still allows an npm launcher to start a native child in its process group.
    if (ownGroup) process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  } finally {
    child.kill("SIGKILL");
    await Promise.all([reader.cancel(), child.exited]);
  }
}

async function askAgent(wire: Wire, command: HarnessCommand, cwd: string, signal: AbortSignal): Promise<AgentModels | null> {
  const child = Bun.spawn([...command.argv], {
    cwd, env: { ...process.env, ...command.env }, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true,
    detached: ownGroup, signal, killSignal: "SIGKILL",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "", bytes = 0, nextId = 0;
  const send = (message: Json) => {
    if (signal.aborted) return;
    child.stdin.write(`${JSON.stringify(wire === "acp" ? { jsonrpc: "2.0", ...message } : message)}\n`);
    return child.stdin.flush();
  };
  const rpc: Rpc = {
    notify: async (method) => { await send({ method }); },
    request: async (method, params) => {
      const id = ++nextId;
      await send({ id, method, params });
      while (!signal.aborted) {
        const end = buffered.indexOf("\n");
        if (end >= 0) {
          const answer = parseMessage(buffered.slice(0, end));
          buffered = buffered.slice(end + 1);
          if (answer?.id === id && !("method" in answer)) return "error" in answer ? null : record(answer.result);
          continue;
        }
        const { done, value } = await reader.read();
        if (done) return null;
        bytes += value.byteLength;
        if (bytes > MAX_STDOUT_BYTES) return null;
        buffered += decoder.decode(value, { stream: true });
      }
      return null;
    },
  };
  try {
    return await withinDeadline(signal, () => wire === "codex" ? codexModels(rpc) : acpModels(rpc, cwd));
  } finally {
    await stopProbe(child, reader);
  }
}

const probeDirectory = () => mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "models-"));

async function probeCli(agent: string, signal: AbortSignal): Promise<AgentModels | null> {
  const list = cliModelList(agent);
  if (list === undefined) return null;
  const [binary, ...args] = list.args;
  // On Windows, PATH can resolve cmd.exe, not the Command Code CLI.
  if (binary === "cmd" && process.platform === "win32") return null;
  const executable = Bun.which(binary, { PATH: process.env["PATH"] });
  if (executable === null) return null;
  const cwd = probeDirectory();
  try {
    const child = Bun.spawn([executable, ...args], {
      cwd, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true,
      detached: ownGroup, signal, killSignal: "SIGKILL",
    });
    const reader = child.stdout.getReader();
    try {
      return await withinDeadline(signal, async () => {
        const decoder = new TextDecoder();
        let output = "", bytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_STDOUT_BYTES) return null;
          output += decoder.decode(value, { stream: true });
        }
        if (await child.exited !== 0 || signal.aborted) return null;
        const models = list.parse(output + decoder.decode());
        return models.length === 0 ? null : { models, efforts: [] };
      });
    } finally {
      await stopProbe(child, reader);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function probeRpc(wire: Wire, command: HarnessCommand, signal: AbortSignal): Promise<AgentModels | null> {
  const cwd = probeDirectory();
  const own = command.ownDaemon;
  const socket = join(cwd, "pa.sock");
  const daemonEnv = own && { [own.socketEnv]: socket, [own.folderEnv]: cwd };
  const launch = own ? { argv: [...command.argv, own.socketArg, socket], env: { ...command.env, ...daemonEnv } } : command;
  const remove = () => rmSync(cwd, { recursive: true, force: true });
  try {
    return await askAgent(wire, launch, cwd, signal);
  } finally {
    if (own) {
      // The ACP client can exit before its daemon. Stop only the one on this probe's private socket,
      // independently of the HTTP deadline, and leave its folder in place until shutdown returns.
      void (async () => {
        try {
          const stop = Bun.spawn([...own.stop], { cwd, env: { ...process.env, ...command.env, ...daemonEnv },
            stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 20_000, killSignal: "SIGKILL", windowsHide: true });
          if (await stop.exited !== 0) console.warn("agent model probe: private ACP daemon shutdown failed");
        } finally { remove(); }
      })().catch(() => { console.warn("agent model probe: private ACP daemon cleanup failed"); });
    } else remove();
  }
}

export async function probeAgentModels(agent: string): Promise<AgentModels | null> {
  const signal = AbortSignal.timeout(AGENT_MODEL_PROBE_MS);
  const codex = agent === "codex" ? Bun.which("codex", { PATH: process.env["PATH"] }) : null;
  if (codex !== null) {
    const models = await probeRpc("codex", { argv: [codex, "app-server"] }, signal);
    if (models !== null || signal.aborted) return models;
  }
  const models = await probeCli(agent, signal);
  if (models !== null || signal.aborted) return models;
  const command = resolveHarness(agent);
  return command === null ? null : probeRpc("acp", command, signal);
}
