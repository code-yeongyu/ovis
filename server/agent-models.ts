import { AGENT_MODELS_PATH, type AgentModels } from "../shared/agent-models.ts";
import { probeAgentModels } from "./agent-model-probe.ts";
import { badRequest, jsonResponse, setRequestRoute } from "./http.ts";

export function createAgentModelsHandler() {
  const cached = new Map<string, AgentModels>();
  const probing = new Map<string, Promise<AgentModels | null>>();

  async function modelsFor(agent: string, again: boolean): Promise<AgentModels | null> {
    const pending = probing.get(agent);
    if (pending) return pending;
    const previous = cached.get(agent);
    if (!again && previous) return previous;

    const probe = probeAgentModels(agent).then((models) => {
      if (models !== null) cached.set(agent, models);
      return models;
    }).finally(() => { probing.delete(agent); });
    probing.set(agent, probe);
    return probe;
  }

  return async (request: Request, url: URL): Promise<Response> => {
    setRequestRoute(AGENT_MODELS_PATH);
    if (request.method !== "GET") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET." } }, 405, { allow: "GET" });
    }
    const agent = url.searchParams.get("agent");
    if (!agent) return badRequest("missing_agent", "agent query parameter is required");
    const headers = { "cache-control": "no-store" };
    const models = await modelsFor(agent, url.searchParams.get("again") === "1").catch((error: unknown) => {
      if (!(error instanceof Error)) throw error;
      console.warn(`agent model probe for ${agent} failed: ${error.message}`);
      return null;
    });
    if (models === null) {
      return jsonResponse({ error: { code: "no_model_list", message: "This agent has no model list available." } }, 404, headers);
    }
    return jsonResponse(models, 200, headers);
  };
}

export const handleAgentModelsRequest = createAgentModelsHandler();
