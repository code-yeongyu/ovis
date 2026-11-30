import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAP_CONTRACT, FAP_FACE, type HarnessToolSetting } from "../../shared/harness-tool.ts";
import type { PaneModelState } from "../../shared/pane-model.ts";
import type { Terminal } from "../herdr-core/hc-api.generated.ts";
import { AcpChildren } from "../acp/children.ts";
import { lineCall } from "../line-call.ts";
import { LineStream } from "./connections.ts";
import type { FapCore } from "./drivers/core.ts";
import type { ModelControl } from "./drivers/driver.ts";
import { faceEvents, type FacePort } from "./fap-face.ts";
import { AgentToolHub } from "./hub.ts";

/** The FAP calls as the Sisyphus Labs spec names them, answered by Ovis's own (docs/fap.md). */
let dir: string, hub: AgentToolHub, token: string, runId: string, setting: HarnessToolSetting;
let offered: PaneModelState;
const terminals = new Map<string, Partial<Terminal>>();
const sent: string[] = [];
const core: FapCore = {
  run: async spec => {
    const t = { address: `t${20 + terminals.size}`, labels: spec.labels ?? {}, reported: true, status: { state: "idle" }, turn: 0, finished_ms: null } as Partial<Terminal>;
    terminals.set(t.address!, t);
    return t as Terminal;
  },
  get: async address => (terminals.get(address) as Terminal | undefined) ?? null,
  send: async (_terminal, text) => { sent.push(text); return { turn: 0, status: "idle", started: true }; },
  interrupt: async () => { throw new Error("not in this test"); },
  kill: async address => { const t = terminals.get(address); if (t) terminals.set(address, { ...t, finished_ms: 1 }); },
  events: () => () => {},
};
const control: ModelControl = {
  read: async () => offered,
  change: async change => { offered = { ...offered, current: { ...offered.current, ..."model" in change ? { model: change.model } : { effort: change.effort } } }; },
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fap-face-"));
  setting = { level: "start", depth: 1, harnesses: ["omo"] };
  offered = { via: "omo", models: [{ id: "anthropic/claude-haiku-4-5", label: "Haiku" }], efforts: [{ id: "low", label: "low" }, { id: "high", label: "high" }],
    current: { model: "anthropic/claude-haiku-4-5", effort: "low" } };
  sent.length = 0; terminals.clear();
  terminals.set("t1", { address: "t1", labels: { "herdr.space": "w1", "herdr.tab": "tab1" }, reported: true, status: { state: "idle" }, turn: 0, finished_ms: null });
  terminals.set("t5", { address: "t5", labels: { "ovis.fap": "c5" }, reported: true, status: { state: "idle" }, turn: 0, finished_ms: null });
  const acp = new AcpChildren(join(dir, "acp"));
  acp.versionOutput = async () => "omo 5.1.86 (engine: senpi 2026.11.23)";
  const make = () => new AgentToolHub({ dir, setting: () => setting, acp, core, which: binary => binary === "omo" ? "/bin/omo" : null, modelControl: async pane => pane === "t5" ? control : null });
  const seed = make();
  const key = seed.runs.reserve();
  key.bind({ self: "t1", root: key.id, started_by: null, depth: 0, harness: "fixture" });
  token = readFileSync(key.tokenFile, "utf8"); runId = key.id;
  seed.close();
  writeFileSync(join(dir, "children.json"), JSON.stringify([
    { id: "c5", terminal: "t5", harness: "omo", parent: "t1", starter: runId, run: "r5", created: Date.now(), held: false, drive: "terminal", turns: [] },
    { id: "c6", terminal: "t6", harness: "omo", parent: "t9", starter: "someone-else", run: "r6", created: Date.now(), held: false, drive: "terminal", turns: [] },
  ]));
  hub = make();
  hub.listen();
});
afterEach(() => { hub.close(); rmSync(dir, { recursive: true, force: true }); });
const face = (verb: string, args: object = {}) => lineCall(hub.address, { contract: FAP_FACE, id: 1, token, verb, args }, 5000) as Promise<Record<string, any>>;

describe("the calls", () => {
  it("lists the spec's calls for what the run may do, and still answers fap/1 in its own envelope", async () => {
    expect(await face("scope")).toEqual({ kind: "ok", calls: ["harnesses", "devices", "thread_list", "thread_read", "thread_create", "thread_send", "thread_rename",
      "thread_interrupt", "thread_close", "thread_set_model", "thread_set_reasoning"], stream: ["events"] });
    expect(await lineCall(hub.address, { contract: FAP_CONTRACT, id: 1, token, verb: "scope", args: {} }, 5000)).toMatchObject({ contract: "fap/1", kind: "scope" });
  });
  it("answers every refusal as the spec's error, with what to do next and Ovis's own code", async () => {
    expect(await face("thread_send", { thread: "t6", message: "x" })).toEqual({ kind: "error", error: { code: "scope_denied", message: "Not your child.",
      next_action: "Address a thread you created (thread_list).", details: { ovis_code: "not_owner" } } });
    expect(await face("thread_close", { thread: "t9" })).toMatchObject({ kind: "error", error: { code: "not_found", details: { ovis_code: "unknown_session" } } });
    expect(await face("thread_send", { thread: "t5" })).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
    expect(await face("thread_send", { thread: "t5", message: "x", nope: 1 })).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
    expect(await face("thread_send", { thread: "t5", message: "x".repeat(32_769) })).toMatchObject({ kind: "error", error: { code: "message_too_large" } });
    expect(await face("thread_send", { thread: "t5", message: "x", expected_turn_id: "c5.1" })).toMatchObject({ kind: "error", error: { code: "unsupported" } });
    expect(await face("thread_send", { thread: "t5", message: "x", delivery: "steer" })).toMatchObject({ kind: "error", error: { code: "unsupported", details: { ovis_code: "unsupported" } } });
    expect(await face("thread_create", { harness: "omo", permission_preset: "auto" })).toMatchObject({ kind: "error", error: { code: "unsupported" } });
    setting = { ...setting, level: "off" };
    hub.settingsChanged();
    expect(await face("thread_list")).toMatchObject({ kind: "error", error: { code: "scope_denied", details: { ovis_code: "tools_off" } } });
  });
  it("creates a thread whose prompt receipt wakes the caller, names it, and addresses it by that name", async () => {
    const made = await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, prompt: "Reply with exactly: pong", name: "pinger", idempotency_key: "k1" });
    expect(made).toMatchObject({ kind: "ok", thread: { name: "pinger", harness: "omo", permission_preset: "read-only", ovis: { session: { harness: "omo", drive: "terminal" } } } });
    const thread = made.thread.thread as string;
    expect(made.prompt).toMatchObject({ thread, delivery: "new_turn", ovis: { key: "k1", duplicate: false } });
    expect(made.prompt.watch_command).toBe(`ovis agent call events --params '${JSON.stringify({ thread, until_idle: true, from_turn: made.prompt.turn_id })}'`);
    expect(made.prompt.result_path).toStartWith(join(dir, "fap", thread));
    expect(sent).toEqual(["Reply with exactly: pong"]);
    expect(await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, name: "pinger" })).toMatchObject({ kind: "error", error: { code: "name_conflict" } });
    expect(await face("thread_rename", { thread: "pinger", name: "ponger" })).toEqual({ kind: "ok", thread, name: "ponger" });
    expect(await face("thread_rename", { thread: "t5", name: "ponger" })).toMatchObject({ kind: "error", error: { code: "name_conflict" } });
    expect(await face("thread_rename", { thread: "t6", name: "mine" })).toMatchObject({ kind: "error", error: { code: "scope_denied" } });
    expect(await face("thread_close", { thread: "ponger" })).toMatchObject({ kind: "ok", thread, closed: true, reason: "closed" });
    expect(existsSync(join(dir, "fap", thread))).toBe(false);
  });
  it("switches a child's model and reasoning level to ones its agent offers, and says which it does not", async () => {
    expect(await face("thread_set_model", { thread: "t5", model: "claude-haiku-4-5", provider: "anthropic" })).toMatchObject({ kind: "ok", thread: "t5", model: "anthropic/claude-haiku-4-5" });
    expect(await face("thread_set_model", { thread: "t5", model: "made-up" })).toMatchObject({ kind: "error", error: { code: "model_not_found" } });
    expect(await face("thread_set_reasoning", { thread: "t5", level: "high" })).toMatchObject({ kind: "ok", reasoning: "high", ovis: { current: { effort: "high" } } });
    expect(await face("thread_set_reasoning", { thread: "t5", level: "max" })).toMatchObject({ kind: "error", error: { code: "thinking_level_unsupported" } });
  });
  it("keeps a child's events in its events file, and drops the file with the child", async () => {
    hub.events.emit({ session: "t5", type: "turn_started", turn_id: "c5.1" });
    const events = join(dir, "fap", "t5", "events.ndjson");
    expect(readFileSync(events, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([expect.objectContaining({ kind: "turn_started", thread: "t5", turn_id: "c5.1" })]);
    hub.events.emit({ session: "t6", type: "turn_started", turn_id: "c6.1" });
    expect(existsSync(join(dir, "fap", "t6", "events.ndjson"))).toBe(true);
    expect(await face("thread_close", { thread: "t5" })).toMatchObject({ kind: "ok" });
    expect(existsSync(join(dir, "fap", "t5"))).toBe(false);
  });
});

describe("events until idle", () => {
  /** a port whose stream writes `lines`, and whose result read says whether the turn already ended */
  const port = (lines: object[], ended: boolean): FacePort => ({
    exec: async () => ended ? { contract: "fap/1", kind: "result", turn_id: "c5.1", stop_reason: "end_turn", end_from: "hook", turn_end: "strong" } : { contract: "fap/1", kind: "state", state: { state: "working", turn: 1 } },
    resolve: thread => thread, child: () => null, named: () => null, rename: () => null, files: () => null, epoch: () => "e1",
    stream: () => new LineStream(async (write, signal) => {
      for (const line of lines) write(line);
      if (!signal.aborted) await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }));
    }),
  });
  const collect = async (params: Record<string, unknown>, p: FacePort) => {
    const stream = await faceEvents(params, p);
    if (!(stream instanceof LineStream)) throw new Error(JSON.stringify(stream));
    const out: Record<string, unknown>[] = [];
    await stream.run(line => out.push(line as Record<string, unknown>), new AbortController().signal);
    return out;
  };
  const missed = { contract: "fap/1", kind: "missed", epoch: "e1", seq: 3, sessions: [{ session: "t5", state: { state: "working", turn: 1 }, turn_id: "c5.1" }] };
  it("ends at the named turn's end, with its status", async () => {
    const lines = await collect({ thread: "t5", until_idle: true, from_turn: "c5.1" }, port([missed,
      { contract: "fap/1", kind: "event", type: "turn_ended", session: "t5", turn_id: "c5.0", seq: 4, epoch: "e1", at: "x", stop_reason: "end_turn" },
      { contract: "fap/1", kind: "event", type: "turn_ended", session: "t5", turn_id: "c5.1", seq: 5, epoch: "e1", at: "x", stop_reason: "cancelled" }], false));
    expect(lines.map(line => [line.kind, line.turn_id, line.status])).toEqual([["missed", undefined, undefined], ["turn_ended", "c5.0", "success"], ["turn_ended", "c5.1", "interrupted"], ["idle", undefined, undefined]]);
  });
  it("ends at once when armed after the turn ended", async () => {
    const lines = await collect({ thread: "t5", until_idle: true, from_turn: "c5.1" }, port([missed], true));
    expect(lines.map(line => line.kind)).toEqual(["missed", "turn_ended", "idle"]);
    expect(lines[1]).toMatchObject({ thread: "t5", turn_id: "c5.1", status: "success" });
  });
  it("wakes the caller when the child waits on a person", async () => {
    const lines = await collect({ thread: "t5", until_idle: true, from_turn: "c5.1" }, port([missed,
      { contract: "fap/1", kind: "event", type: "state", session: "t5", seq: 4, epoch: "e1", at: "x", state: { state: "waiting_human", on: "approval", turn: 1 } }], false));
    expect(lines.at(-1)).toEqual({ kind: "idle", thread: "t5", ovis: { state: { state: "waiting_human", on: "approval", turn: 1 } } });
  });
  it("needs a thread to end at its idle, and counts from_seq in the hub's epoch", async () => {
    expect(await faceEvents({ until_idle: true }, port([], false))).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
    let asked: unknown;
    const p = { ...port([], false), stream: (args: Record<string, unknown>) => { asked = args; return { contract: "fap/1", kind: "refusal", error: { code: "rate_limited", message: "Too many open event streams." } }; } };
    expect(await faceEvents({ thread: "t5", from_seq: 7 }, p)).toMatchObject({ kind: "error", error: { code: "scope_denied", details: { ovis_code: "rate_limited" } } });
    expect(asked).toEqual({ session: "t5", after: { epoch: "e1", seq: 7 } });
  });
});
