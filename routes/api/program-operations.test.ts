import { describe, expect, it, mock } from "bun:test";
import type { ProgramOperationSnapshot } from "../../lib/application/ProgramOperationsService";
import type { ApprovalGate } from "../../lib/domain/program/lifecycle";
import {
  createProgramOperationsApi,
  type ProgramOperationsApiService,
} from "./program-operations";

const snapshot: ProgramOperationSnapshot = {
  programs: [],
  reports: [],
  pendingApprovals: [
    {
      programId: "program-1",
      title: "年末流行語大賞",
      gate: "plan",
      targetPhase: "preparing",
      headline: "承認してください",
    },
  ],
};

const createService = (approved: boolean): ProgramOperationsApiService => ({
  getSnapshot: () => snapshot,
  approve: mock(async (_: string, __: ApprovalGate) => approved),
  cancel: mock(async () => approved),
});

describe("program operations API", () => {
  it("returns the snapshot when the feature is enabled", async () => {
    const app = createProgramOperationsApi(() => createService(true));
    const response = await app.request("/api/program-operations");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(snapshot);
  });

  it("returns 404 when the feature is disabled", async () => {
    const app = createProgramOperationsApi(() => undefined);
    expect((await app.request("/api/program-operations")).status).toBe(404);
    expect(
      (
        await app.request("/api/program-operations/approve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ programId: "program-1", gate: "plan" }),
        })
      ).status,
    ).toBe(404);
  });

  it("approves a pending gate with a validated body", async () => {
    const service = createService(true);
    const app = createProgramOperationsApi(() => service);
    const response = await app.request("/api/program-operations/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ programId: "program-1", gate: "plan" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(service.approve).toHaveBeenCalledWith("program-1", "plan");
  });

  it("rejects an unknown gate and a missing programId", async () => {
    const service = createService(true);
    const app = createProgramOperationsApi(() => service);
    const badGate = await app.request("/api/program-operations/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ programId: "program-1", gate: "destroy" }),
    });
    expect(badGate.status).toBe(400);
    const missingProgram = await app.request("/api/program-operations/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(missingProgram.status).toBe(400);
    expect(service.approve).not.toHaveBeenCalled();
  });

  it("returns 404 when the gate is no longer pending", async () => {
    const app = createProgramOperationsApi(() => createService(false));
    const response = await app.request("/api/program-operations/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ programId: "program-1", gate: "report" }),
    });
    expect(response.status).toBe(404);
  });
});
