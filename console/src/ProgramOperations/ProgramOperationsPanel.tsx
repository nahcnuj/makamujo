/** @jsxImportSource hono/jsx */
import { useCallback, useEffect, useState } from "hono/jsx";
import type { ProgramOperationSnapshot } from "../../../lib/application/ProgramOperationsService";
import type { ApprovalGate } from "../../../lib/domain/program/lifecycle";

export const PROGRAM_OPERATIONS_REFRESH_INTERVAL_MS = 30_000;

export const APPROVAL_GATE_LABEL: Record<ApprovalGate, string> = {
  plan: "企画",
  announcement: "告知",
  report: "振り返り",
};

export type ProgramOperationsPanelProps = {
  snapshot?: ProgramOperationSnapshot;
  error?: string;
  onApprove?: (programId: string, gate: ApprovalGate) => void;
  onCancel?: (programId: string) => void;
};

/** 承認待ち・直近の報告だけをコンソールに出す純粋な表示部分。 */
export function ProgramOperationsPanel({
  snapshot,
  error,
  onApprove,
  onCancel,
}: ProgramOperationsPanelProps) {
  const pending = snapshot?.pendingApprovals ?? [];
  const reports = (snapshot?.reports ?? []).slice(0, 3);

  return (
    <section
      data-program-operations
      className="rounded-md border border-emerald-300/40 p-2"
    >
      <h2 className="mb-1 text-sm text-emerald-200">番組運営</h2>
      {error !== undefined && (
        <p className="text-sm text-red-300" role="alert">
          {error}
        </p>
      )}
      {pending.length === 0 && reports.length === 0 && error === undefined && (
        <p className="text-sm text-emerald-100/70">承認待ちはありません。</p>
      )}
      {pending.length > 0 && (
        <ul className="space-y-1">
          {pending.map((approval) => (
            <li
              key={`${approval.programId}:${approval.gate}`}
              className="flex flex-wrap items-center gap-2 rounded bg-emerald-900/40 px-2 py-1 text-sm"
            >
              <span className="min-w-0 flex-auto truncate">
                {approval.title} / {APPROVAL_GATE_LABEL[approval.gate]}の承認
                {approval.announcementDraft !== undefined && (
                  <span className="block text-xs text-emerald-100/70">
                    {approval.announcementDraft.headline}
                  </span>
                )}
              </span>
              <button
                type="button"
                data-approve={`${approval.programId}:${approval.gate}`}
                onClick={() => onApprove?.(approval.programId, approval.gate)}
                className="rounded bg-emerald-300 px-2 py-0.5 text-emerald-950"
              >
                承認
              </button>
              <button
                type="button"
                data-cancel={approval.programId}
                onClick={() => onCancel?.(approval.programId)}
                className="rounded border border-emerald-200/50 px-2 py-0.5"
              >
                中止
              </button>
            </li>
          ))}
        </ul>
      )}
      {reports.length > 0 && (
        <ul className="mt-1 space-y-1">
          {reports.map((report) => (
            <li key={report.id} className="text-xs text-emerald-100/80">
              <span aria-hidden="true">
                {report.outcome === "needsAttention" ? "⚠️" : "✅"}
              </span>{" "}
              {report.headline}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** HTTP とタイマーをつなぐラッパー。テストは上の純粋な面板を使う。 */
export function ProgramOperationsSection() {
  const [snapshot, setSnapshot] = useState<ProgramOperationSnapshot>();
  const [error, setError] = useState<string>();
  const [enabled, setEnabled] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/console/api/program-operations");
      if (!response.ok) {
        if (response.status === 404) {
          // 機能が無効のときは何も出さず、既定のコンソールを壊さない。
          setEnabled(false);
          setSnapshot(undefined);
          setError(undefined);
        } else {
          setEnabled(true);
          setError("番組運営の状態を取得できませんでした。");
        }
        return;
      }
      setEnabled(true);
      setSnapshot(await response.json());
      setError(undefined);
    } catch {
      setEnabled(true);
      setError("番組運営の状態を取得できませんでした。");
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    void refresh();
    const timer = window.setInterval(
      () => void refresh(),
      PROGRAM_OPERATIONS_REFRESH_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [refresh]);

  const submit = useCallback(
    async (path: string, body: unknown) => {
      try {
        const response = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          setError("操作が受理されませんでした。");
        }
        await refresh();
      } catch {
        setError("操作に失敗しました。");
      }
    },
    [refresh],
  );

  if (!enabled) return null;

  return (
    <ProgramOperationsPanel
      snapshot={snapshot}
      error={error}
      onApprove={(programId, gate) =>
        void submit("/console/api/program-operations/approve", {
          programId,
          gate,
        })
      }
      onCancel={(programId) =>
        void submit("/console/api/program-operations/cancel", { programId })
      }
    />
  );
}
