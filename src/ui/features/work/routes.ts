import { handleWork, handleWorkTelemetry } from "./api/work";
import type { UIServerDeps } from "../../types";

export async function routes(req: Request, pathname: string, _deps?: UIServerDeps): Promise<Response | null> {
  if (pathname === "/api/work" && req.method === "GET") return handleWork(req);
  if (pathname === "/api/work/telemetry" && req.method === "GET") return handleWorkTelemetry(req);
  return null;
}
