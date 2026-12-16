import { afterEach, describe, expect, it, mock } from "bun:test";
import type { ProgramOperationSnapshot } from "../../lib/application/ProgramOperationsService";
import type { ApprovalGate } from "../../lib/domain/program/lifecycle";
import { app, setProgramOperationsApiService } from "./index";

const snapshot: ProgramOperationSnapshot = {
  programs: [],
  pendingApprovals: [
    {
      programId: "program-1",
      title: "年末流行語大賞",
      gate: "plan",
      targetPhase: "preparing",
      headline: "企画の承認をお願いします",
    },
  ],
  reports: [],
};

afterEach(() => {
  setProgramOperationsApiService(() => undefined);
});

describe("console program operations routes", () => {
  it("returns 404 until a service is injected", async () => {
    const response = await app.request("/console/api/program-operations");
    expect(response.status).toBe(404);
  });

  it("exposes the snapshot and approval only through the console path", async () => {
    const approve = mock(async (_: string, __: ApprovalGate) => true);
    setProgramOperationsApiService(() => ({
      getSnapshot: () => snapshot,
      approve,
    }));

    const snapshotResponse = await app.request(
      "/console/api/program-operations",
    );
    expect(snapshotResponse.status).toBe(200);
    expect(await snapshotResponse.json()).toEqual(snapshot);

    const approveResponse = await app.request(
      "/console/api/program-operations/approve",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ programId: "program-1", gate: "plan" }),
      },
    );
    expect(approveResponse.status).toBe(200);
    expect(approve).toHaveBeenCalledWith("program-1", "plan");

    const broadcastingResponse = await app.request("/api/program-operations");
    expect(broadcastingResponse.status).toBe(404);
  });
});
