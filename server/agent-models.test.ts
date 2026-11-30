import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_MODELS_PATH } from "../shared/agent-models.ts";
import { createAgentModelsHandler } from "./agent-models.ts";

function ask(handler: ReturnType<typeof createAgentModelsHandler>, query: string, method = "GET") {
  const url = new URL(`${AGENT_MODELS_PATH}${query}`, "http://localhost");
  return handler(new Request(url, { method }), url);
}

const NO_LIST = { error: { code: "no_model_list", message: expect.any(String) } };
const legacy = (modelId: string) => ({ session: { models: { availableModels: [{ modelId }] } } });

it("requires an agent parameter and does not accept POST", async () => {
  const handler = createAgentModelsHandler();
  expect((await ask(handler, "")).status).toBe(400);
  const post = await ask(handler, "?agent=codex", "POST");
  expect(post.status).toBe(405);
  expect(post.headers.get("allow")).toBe("GET");
});

// Executable Bun scripts with POSIX shebangs, not shell wrappers around the fake PID.
describe.skipIf(process.platform === "win32")("GET agent model lists", () => {
  let root: string, bin: string, log: string, fixture: string;
  const keys = ["PATH", "TMPDIR", "OVIS_MODEL_PROBE_FAKE_LOG", "OVIS_MODEL_PROBE_FAKE_RESULT"] as const;
  let previous: readonly (readonly [typeof keys[number], string | undefined])[];
  let handler: ReturnType<typeof createAgentModelsHandler>;
  const script = readFileSync(join(import.meta.dir, "agent-model-probe.fake.ts"), "utf8");
  const install = (name: string) => writeFileSync(join(bin, name), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const setResult = (result: object) => writeFileSync(fixture, JSON.stringify(result));
  const runs = (): { readonly pid: number; readonly cwd: string }[] => readFileSync(log, "utf8").trim().split("\n")
    .filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agent-model-test-"));
    bin = join(root, "bin");
    log = join(root, "runs");
    fixture = join(root, "result.json");
    mkdirSync(bin);
    writeFileSync(log, "");
    previous = keys.map((key) => [key, process.env[key]]);
    Object.assign(process.env, { PATH: bin, TMPDIR: root, OVIS_MODEL_PROBE_FAKE_LOG: log, OVIS_MODEL_PROBE_FAKE_RESULT: fixture });
    handler = createAgentModelsHandler();
  });

  afterEach(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("prefers Codex app-server and keeps visible models and their efforts across pages", async () => {
    install("codex");
    install("codex-acp");
    setResult({ pages: [
      { data: [{ id: "catalog-id", model: "fast", displayName: "Fast", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "low" }, { model: "internal", hidden: true }], nextCursor: "page-1" },
      { data: [{ model: "deep", displayName: "Deep" }], nextCursor: null },
    ] });

    const response = await ask(handler, "?agent=codex");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      models: [{ id: "fast", label: "Fast", efforts: [{ id: "low", label: "low", default: true }, { id: "high", label: "high" }] }, { id: "deep", label: "Deep", efforts: [] }],
      efforts: [],
    });
    const [run] = runs();
    if (run === undefined) throw new Error("Codex did not launch");
    expect(dirname(run.cwd)).toBe(root);
    expect(existsSync(run.cwd)).toBe(false);
    expect(() => process.kill(run.pid, 0)).toThrow(/ESRCH/);
  });

  it("reads model and global effort selects from an ACP session", async () => {
    install("gemini");
    setResult({ session: {
      models: { availableModels: [{ modelId: "legacy" }] },
      configOptions: [
        { type: "select", category: "model", id: "model", options: [{ group: "new", options: [{ value: "pro", name: "Pro" }] }] },
        { type: "select", category: "thought_level", id: "reasoning", options: [{ value: "deep", name: "Deep" }] },
        { type: "select", category: "mode", id: "mode", options: [{ value: "read", name: "Read" }] },
      ],
    } });

    const response = await ask(handler, "?agent=gemini");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ id: "pro", label: "Pro" }], efforts: [{ id: "deep", label: "Deep" }] });
  });

  it("prefers the CLI list to opening an ACP session and cleans up its child and directory", async () => {
    install("gemini");
    setResult({
      cli: { output: '[{"modelId":"auto","id":"auto","name":"Auto","displayName":"Auto"}]' },
      ...legacy("acp-only"),
    });

    const response = await ask(handler, "?agent=gemini");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ id: "auto", label: "Auto" }], efforts: [] });
    const children = runs();
    expect(children).toHaveLength(1);
    const [run] = children;
    if (run === undefined) throw new Error("The Gemini CLI did not launch");
    expect(dirname(run.cwd)).toBe(root);
    expect(existsSync(run.cwd)).toBe(false);
    expect(() => process.kill(run.pid, 0)).toThrow(/ESRCH/);
  });

  it.each([
    { reason: "a failing exit status", output: '[{"modelId":"ignored","displayName":"Ignored"}]', status: 1 },
    { reason: "an empty list", output: "[]", status: 0 },
    { reason: "over-limit stdout", output: "[]", status: 0, pad: 4 * 1024 * 1024 },
  ])("falls back to ACP when the CLI returns $reason", async ({ output, status, pad = 0 }) => {
    install("gemini");
    const list = pad === 0 ? output : '[{"modelId":"too-large"}]' + " ".repeat(pad);
    setResult({ cli: { output: list, status }, ...legacy("classic") });

    const response = await ask(handler, "?agent=gemini");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ id: "classic", label: "classic" }], efforts: [] });
  });

  it("reads the legacy ACP model list when there are no config options", async () => {
    install("gemini");
    setResult(legacy("classic"));

    const response = await ask(handler, "?agent=gemini");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ id: "classic", label: "classic" }], efforts: [] });
  });

  it("returns 404 after the Codex model/list deadline and reaps the exact child", async () => {
    install("codex");
    setResult({ stall: true });

    const response = await ask(handler, "?agent=codex");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NO_LIST);
    expect(readFileSync(log, "utf8").trim().split("\n").at(-1)).toBe("waiting");
    const [run] = runs();
    if (run === undefined) throw new Error("Codex did not reach model/list");
    expect(() => process.kill(run.pid, 0)).toThrow(/ESRCH/);
    expect(existsSync(run.cwd)).toBe(false);
  }, 22_000);

  it("keeps a successful list until again=1 and then caches the refreshed list", async () => {
    install("gemini");
    setResult(legacy("old"));
    expect((await ask(handler, "?agent=gemini")).status).toBe(200);
    setResult(legacy("new"));

    const models = async (query: string) => (await ask(handler, query)).json();
    expect(await models("?agent=gemini")).toEqual({ models: [{ id: "old", label: "old" }], efforts: [] });
    expect(await models("?agent=gemini&again=1")).toEqual({ models: [{ id: "new", label: "new" }], efforts: [] });
    expect(await models("?agent=gemini")).toEqual({ models: [{ id: "new", label: "new" }], efforts: [] });
    expect(runs()).toHaveLength(4); // CLI and ACP for each of the two uncached probes.
  });

  it("shares one probe when ordinary and refresh requests overlap", async () => {
    install("gemini");
    setResult(legacy("classic"));

    const responses = await Promise.all([ask(handler, "?agent=gemini"), ask(handler, "?agent=gemini&again=1")]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(runs()).toHaveLength(2); // One CLI attempt and one ACP fallback.
  });

  it("does not cache a failed probe", async () => {
    install("gemini");
    setResult({ session: {} });
    expect((await ask(handler, "?agent=gemini")).status).toBe(404);
    setResult(legacy("recovered"));

    const response = await ask(handler, "?agent=gemini");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ id: "recovered", label: "recovered" }], efforts: [] });
  });

  it.each(["unknown-agent", "gemini"])("returns 404 when %s has no installed probe", async (agent) => {
    const response = await ask(handler, `?agent=${agent}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NO_LIST);
    expect(runs()).toHaveLength(0);
  });
});
