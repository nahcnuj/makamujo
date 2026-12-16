/**
 * 人間が承認ゲートを操作する HTTP 口。番組運営が無効のときは 404 を返し、
 * 画面・API のどちらからも承認できないようにする。
 */

import { Hono } from "hono";
import type { ProgramOperationSnapshot } from "../../lib/application/ProgramOperationsService";
import {
  APPROVAL_GATES,
  type ApprovalGate,
} from "../../lib/domain/program/lifecycle";

export type ProgramOperationsApiService = {
  getSnapshot: () => ProgramOperationSnapshot;
  approve: (programId: string, gate: ApprovalGate) => Promise<boolean>;
  cancel?: (programId: string, note?: string) => Promise<boolean>;
};

const isApprovalGate = (value: unknown): value is ApprovalGate =>
  typeof value === "string" &&
  (APPROVAL_GATES as readonly string[]).includes(value);

const readObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;

const disabledResponse = () =>
  Response.json({ error: "program operations are disabled" }, { status: 404 });

export const createProgramOperationsApi = (
  getService: () => ProgramOperationsApiService | undefined,
): Hono =>
  new Hono()
    .get("/api/program-operations", () => {
      const service = getService();
      if (service === undefined) return disabledResponse();
      return Response.json(service.getSnapshot());
    })
    .post("/api/program-operations/approve", async (c) => {
      const service = getService();
      if (service === undefined) return disabledResponse();
      const body = readObject(await c.req.json().catch(() => undefined));
      const programId =
        typeof body?.programId === "string" && body.programId.length > 0
          ? body.programId
          : undefined;
      const gate = body?.gate;
      if (programId === undefined || !isApprovalGate(gate)) {
        return Response.json(
          { error: "programId and a valid gate are required" },
          { status: 400 },
        );
      }
      const approved = await service.approve(programId, gate);
      return Response.json(
        approved ? { ok: true } : { error: "approval is not pending" },
        { status: approved ? 200 : 404 },
      );
    })
    .post("/api/program-operations/cancel", async (c) => {
      const service = getService();
      if (service === undefined || service.cancel === undefined) {
        return disabledResponse();
      }
      const body = readObject(await c.req.json().catch(() => undefined));
      const programId =
        typeof body?.programId === "string" && body.programId.length > 0
          ? body.programId
          : undefined;
      if (programId === undefined) {
        return Response.json(
          { error: "programId is required" },
          { status: 400 },
        );
      }
      const note = typeof body?.note === "string" ? body.note : undefined;
      const cancelled = await service.cancel(programId, note);
      return Response.json(
        cancelled ? { ok: true } : { error: "program is not cancellable" },
        { status: cancelled ? 200 : 404 },
      );
    });
