import {
  handleAgentConfig,
  handleAgentTimeline,
  handleGetAgent,
  handleListAgents,
  handleSetAgentStopped,
} from "./api/agents";
import type { UIServerDeps } from "../../types";

export async function routes(
  req: Request,
  pathname: string,
  deps?: UIServerDeps,
): Promise<Response | null> {
  if (pathname === "/api/agents" && req.method === "GET") {
    return handleListAgents(deps);
  }

  const stopMatch = pathname.match(/^\/api\/agents\/([^/]+)\/stop$/);
  if (stopMatch && req.method === "POST") {
    return handleSetAgentStopped(decodeURIComponent(stopMatch[1]!), true, deps);
  }

  const resumeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/resume$/);
  if (resumeMatch && req.method === "POST") {
    return handleSetAgentStopped(decodeURIComponent(resumeMatch[1]!), false, deps);
  }

  const configMatch = pathname.match(/^\/api\/agents\/([^/]+)\/config$/);
  if (configMatch && req.method === "POST") {
    return handleAgentConfig(req, decodeURIComponent(configMatch[1]!), deps);
  }

  const timelineMatch = pathname.match(/^\/api\/agents\/([^/]+)\/timeline$/);
  if (timelineMatch && req.method === "GET") {
    return handleAgentTimeline(req, decodeURIComponent(timelineMatch[1]!), deps);
  }

  const detailMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
  if (detailMatch && req.method === "GET") {
    return handleGetAgent(decodeURIComponent(detailMatch[1]!), deps);
  }

  return null;
}
