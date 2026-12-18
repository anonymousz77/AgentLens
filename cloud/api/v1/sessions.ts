import { sessions } from "../../src/handlers.js";
import { productionDeps } from "../../src/runtime.js";

export async function GET(request: Request): Promise<Response> {
  const { deps, monitor } = productionDeps();
  return monitor.trace("GET /api/v1/sessions", () => sessions(request, deps));
}
