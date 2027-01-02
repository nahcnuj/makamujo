import { buildBroadcastingUrl } from "../../../lib/console-proxy";

const PROGRAM_OPERATIONS_TIMEOUT_MS = 5_000;

/**
 * Forward an authenticated console request to the broadcasting API.
 * Lifecycle and approval decisions stay inside MakaMujo; this module only
 * relays HTTP requests to the agent-owned endpoints.
 */
const forwardProgramOperationsRequest = async (
  pathname: string,
  init: RequestInit = {},
): Promise<Response> => {
  const abortController = new AbortController();
  const timeoutId = setTimeout(() => {
    abortController.abort();
  }, PROGRAM_OPERATIONS_TIMEOUT_MS);

  try {
    const response = await fetch(buildBroadcastingUrl(pathname), {
      ...init,
      signal: abortController.signal,
    });
    const body = await response.text();
    return new Response(body, {
      status: response.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  } catch (error) {
    return Response.json(
      {
        error: `failed to fetch ${pathname}: ${error instanceof Error ? error.message : String(error)}`,
      },
      { status: 502 },
    );
  } finally {
    clearTimeout(timeoutId);
  }
};

export const GET = () =>
  forwardProgramOperationsRequest("/api/program-operations");

export const approve = (
  programId: string,
  gate: unknown,
): Promise<Response> => {
  if (gate !== "plan" && gate !== "announcement" && gate !== "report") {
    return Promise.resolve(
      Response.json({ ok: false, error: "invalid gate" }, { status: 400 }),
    );
  }
  return forwardProgramOperationsRequest(
    `/api/program-operations/${encodeURIComponent(programId)}/approve`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ gate }),
    },
  );
};

export const cancel = (programId: string, note: unknown): Promise<Response> =>
  forwardProgramOperationsRequest(
    `/api/program-operations/${encodeURIComponent(programId)}/cancel`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        typeof note === "string" && note.length > 0 ? { note } : {},
      ),
    },
  );
