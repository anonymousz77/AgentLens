import { ingest } from "../../src/handlers.js";
import { productionDeps } from "../../src/runtime.js";

export async function POST(request: Request): Promise<Response> {
  const { deps, monitor } = productionDeps();
  return monitor.trace("POST /api/v1/ingest", () => ingest(request, deps));
}
