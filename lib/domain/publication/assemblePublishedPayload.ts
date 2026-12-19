import { normalizePublishedStreamState } from "../../streamState";
import {
  normalizeProgramUrl,
  type WatchPageProgram,
} from "../broadcasting/watchPageProgram";
import type { DisplayedStatistics } from "../broadcasting/watchPageStatistics";
import type {
  PublishedStreamPayload,
  StreamerPublicationSnapshot,
} from "./types";

export const GENERATED_SPEECH_HISTORY_SSE_SIZE = 20;

export type AssemblePublishedPayloadInput = {
  lastPublished: unknown;
  agentStreamState: unknown;
  /**
   * 配信ページの統計行から今回読んだ値。数値がある項目だけ
   * `lastPublished`（わんコメの POST /api/meta）より優先する。
   * ページに値が無い項目は PUT / POST の値を消さない。
   */
  displayedStatistics?: DisplayedStatistics;
  /**
   * ページが `-` で、PUT / POST にも無い項目に残す、直前の自己収集値。
   */
  retainedStatistics?: DisplayedStatistics;
  streamer: StreamerPublicationSnapshot;
  speechState: unknown;
  history: unknown[];
  historySseSize?: number;
  /** Agent-owned program operation announcement (already TTL-gated). */
  programOperation?: PublishedStreamPayload["programOperation"];
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;

const definedNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const definedString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * ページの今回値 → PUT / POST にある値 → 直前の自己収集、の順で採る。
 * どれも無ければキーを出さない（無い値で上書きしない）。
 */
const pickProgramMetric = (
  current: number | undefined,
  fromPut: unknown,
  retained: number | undefined,
): number | undefined => current ?? definedNumber(fromPut) ?? retained;

const assignMetric = (
  total: Record<string, unknown>,
  key: string,
  value: number | undefined,
) => {
  if (value === undefined) {
    delete total[key];
    return;
  }
  total[key] = value;
};

/**
 * 配信ページが数値を出している統計だけ `niconama` に載せる。
 * タイトル / URL / 開始時刻 / 放送状態はページから取らないので触らない。
 * PUT / POST に無く、ページも `-` の項目は `retained` を残す。
 */
export const applyDisplayedStatistics = (
  niconama: unknown,
  statistics: DisplayedStatistics,
  retained?: DisplayedStatistics,
): unknown => {
  const base = asRecord(niconama) ?? {};
  const meta = asRecord(base.meta) ?? {};
  const total = { ...asRecord(meta.total) };
  assignMetric(
    total,
    "listeners",
    pickProgramMetric(statistics.viewers, total.listeners, retained?.viewers),
  );
  assignMetric(
    total,
    "gift",
    pickProgramMetric(statistics.giftPoints, total.gift, retained?.giftPoints),
  );
  assignMetric(
    total,
    "ad",
    pickProgramMetric(
      statistics.nicoadPoints,
      total.ad,
      retained?.nicoadPoints,
    ),
  );

  const next = {
    ...base,
    meta: {
      ...meta,
      total,
    },
  };
  if (
    Object.keys(base).length === 0 &&
    Object.keys(meta).length === 0 &&
    Object.keys(total).length === 0
  ) {
    return {};
  }
  return next;
};

const omitUndefined = (
  record: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  );

const mergeTotal = (previous: unknown, next: unknown): unknown => {
  const prev = asRecord(previous);
  const incoming = asRecord(next);
  if (incoming === undefined) {
    return previous;
  }
  const merged = { ...(prev ?? {}), ...omitUndefined(incoming) };
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const mergeNiconama = (previous: unknown, next: unknown): unknown => {
  const prev = asRecord(previous);
  const incoming = asRecord(next);
  if (incoming === undefined) {
    return previous;
  }
  if (prev === undefined) {
    return next;
  }
  const prevMeta = asRecord(prev.meta);
  const nextMeta = asRecord(incoming.meta);
  const meta =
    nextMeta === undefined
      ? prevMeta
      : {
          ...prevMeta,
          ...omitUndefined(nextMeta),
          total: mergeTotal(prevMeta?.total, nextMeta.total),
        };
  return {
    ...prev,
    ...omitUndefined(incoming),
    ...(meta === undefined ? {} : { meta }),
  };
};

/**
 * POST /api/meta が持っていない番組情報は消さない。
 * `niconama` が無い更新は直前の番組情報を残し、ある更新は定義された項目だけ上書きする。
 */
export const mergePublishedProgramInfo = (
  previous: unknown,
  next: unknown,
): unknown => {
  const prev = asRecord(previous);
  const incoming = asRecord(next);
  if (incoming === undefined) {
    return previous;
  }
  if (prev === undefined) {
    return next;
  }
  if (!("niconama" in incoming) || incoming.niconama === undefined) {
    return { ...incoming, niconama: prev.niconama };
  }
  return {
    ...incoming,
    niconama: mergeNiconama(prev.niconama, incoming.niconama),
  };
};

/**
 * 配信ページから読んだ番組情報を、公開ペイロードの `niconama` 更新へ変換する。
 * 数値統計（視聴者数など）は含めない。既存の `mergePublishedProgramInfo` と
 * 組み合わせて、POST /api/meta が持っていない項目だけを補う。
 */
export const watchPageProgramToPublished = (
  program: WatchPageProgram,
): unknown => {
  const meta: Record<string, unknown> = {};
  if (program.title.length > 0) {
    meta.title = program.title;
  }
  if (program.url.length > 0) {
    meta.url = program.url;
  }
  if (program.startTime !== undefined && program.startTime > 0) {
    meta.start = program.startTime;
  }
  if (program.isLive === false) {
    return { niconama: { type: "offline" } };
  }
  return {
    niconama: {
      ...(program.isLive === true ? { type: "live" } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    },
  };
};

/**
 * 配信ページから読んだ番組情報を、既存の公開ペイロードへ「持たない項目だけ」
 * 補う。POST /api/meta（わんコメ）が持つタイトル / URL / 開始時刻は上書き
 * しない。番組が切り替わった（URL が変わった）場合だけ、ページ側を新しい
 * 番組として反映する。
 *
 * status が読めない（isLive === undefined）周期では、既存の live / offline を
 * 維持する。明示的にオフラインと読めたときだけ offline へ落とす。
 */
export const mergeWatchPageProgramInfo = (
  previous: unknown,
  program: WatchPageProgram | undefined,
): unknown => {
  if (program === undefined) {
    return previous;
  }
  const prev = asRecord(previous);
  if (prev === undefined) {
    // 状態が読めない周期で空の lastPublished を作ると、base 選択が
    // lastPublished に切り替わって agent 側の niconama を落とす。何も
    // 公開していないときは undefined のままにして agent 側を土台にする。
    return program.isLive === undefined
      ? previous
      : watchPageProgramToPublished(program);
  }
  const prevNiconama = asRecord(prev.niconama);
  if (prevNiconama === undefined) {
    return {
      ...prev,
      ...(watchPageProgramToPublished(program) as Record<string, unknown>),
    };
  }

  const prevMeta = asRecord(prevNiconama.meta) ?? {};
  const prevUrl = definedString(prevMeta.url);
  const pageUrl = definedString(program.url);
  const programChanged =
    prevUrl !== undefined &&
    pageUrl !== undefined &&
    normalizeProgramUrl(prevUrl) !== normalizeProgramUrl(pageUrl);
  // Previous meta had no URL, so we cannot prove same-program by URL.
  // When the page reports a live program, prefer the page identity over stale
  // carried-over title/start from an unknown previous program.
  const shouldReplaceIdentity =
    programChanged ||
    (program.isLive === true && pageUrl !== undefined && prevUrl === undefined);

  // When explicitly offline, do not keep stale program identity fields.
  if (program.isLive === false) {
    const meta: Record<string, unknown> = { ...prevMeta };
    delete meta.title;
    delete meta.url;
    delete meta.start;
    const niconama: Record<string, unknown> = {
      ...prevNiconama,
      type: "offline",
    };
    if (Object.keys(meta).length > 0) {
      niconama.meta = meta;
    } else {
      delete niconama.meta;
    }
    return { ...prev, niconama };
  }

  const meta: Record<string, unknown> = { ...prevMeta };
  const isFilled = (value: unknown): boolean =>
    value !== undefined && value !== null && value !== "";
  const fillIfMissing = (
    key: "title" | "url" | "start",
    value: unknown,
  ): void => {
    if (value === undefined) {
      return;
    }
    if (shouldReplaceIdentity || !isFilled(meta[key])) {
      meta[key] = value;
    }
  };
  fillIfMissing("title", definedString(program.title));
  fillIfMissing("url", pageUrl);
  fillIfMissing(
    "start",
    program.startTime !== undefined && program.startTime > 0
      ? program.startTime
      : undefined,
  );

  let type = prevNiconama.type;
  if (
    program.isLive === true &&
    (type === undefined || type !== "live" || shouldReplaceIdentity)
  ) {
    type = "live";
  }

  const niconama: Record<string, unknown> = { ...prevNiconama };
  if (type !== undefined) {
    niconama.type = type;
  }
  if (Object.keys(meta).length > 0) {
    niconama.meta = meta;
  }
  return { ...prev, niconama };
};

/**
 * Assemble the public stream payload (legacy `getCurrentStreamPayload` contract).
 *
 * Base selection: when lastPublished is null/undefined use agentStreamState; otherwise lastPublished only
 * for niconama (no merge of agent niconama into base). replyTarget falls back to agentBase.
 */
export const assemblePublishedPayload = (
  input: AssemblePublishedPayloadInput,
): PublishedStreamPayload => {
  const historySseSize =
    input.historySseSize ?? GENERATED_SPEECH_HISTORY_SSE_SIZE;
  const streamStateForBase =
    input.lastPublished === undefined || input.lastPublished === null
      ? input.agentStreamState
      : input.lastPublished;

  const normalizedStreamState =
    normalizePublishedStreamState(streamStateForBase);
  const base =
    normalizedStreamState && typeof normalizedStreamState === "object"
      ? (normalizedStreamState as Record<string, unknown>)
      : {};
  const normalizedAgentStreamState = normalizePublishedStreamState(
    input.agentStreamState,
  );
  const agentBase =
    normalizedAgentStreamState && typeof normalizedAgentStreamState === "object"
      ? (normalizedAgentStreamState as Record<string, unknown>)
      : {};

  const replyTargetComment =
    base.replyTargetComment && typeof base.replyTargetComment === "object"
      ? base.replyTargetComment
      : agentBase.replyTargetComment &&
          typeof agentBase.replyTargetComment === "object"
        ? agentBase.replyTargetComment
        : undefined;

  const speechHistorySource = Array.isArray(base.speechHistory)
    ? base.speechHistory
    : input.history;

  return {
    niconama:
      input.displayedStatistics === undefined
        ? (base.niconama ?? {})
        : applyDisplayedStatistics(
            base.niconama,
            input.displayedStatistics,
            input.retainedStatistics,
          ),
    canSpeak: (base.canSpeak as boolean | undefined) ?? input.streamer.canSpeak,
    currentGame: base.currentGame ?? input.streamer.currentGame ?? null,
    // nGram is derived from the agent's observed comment number. The live
    // streamer value must win over a stale value carried in lastPublished,
    // otherwise the rainbow voltage bar freezes after the first publish.
    nGram: input.streamer.currentNGramSize,
    nGramRaw: input.streamer.currentNGramSizeRaw,
    speech: base.speech ?? input.speechState,
    speechHistory: speechHistorySource.slice(0, historySseSize),
    supportAnnouncements: (input.streamer.supportAnnouncements ?? []).slice(),
    ...(input.programOperation === undefined
      ? {}
      : { programOperation: input.programOperation }),
    replyTargetComment:
      replyTargetComment as PublishedStreamPayload["replyTargetComment"],
    commentCount:
      input.displayedStatistics === undefined
        ? ((base.commentCount as number | undefined) ??
          input.streamer.commentCount)
        : (pickProgramMetric(
            input.displayedStatistics.comments,
            base.commentCount,
            input.retainedStatistics?.comments,
          ) ?? input.streamer.commentCount),
    previousStreamCommentCount:
      (base.previousStreamCommentCount as number | undefined) ??
      input.streamer.previousStreamCommentCount,
  } as const;
};

/**
 * Extract replyTargetComment and unwrap POST /api/meta body before normalize
 * (steps 2–3 of the meta pipeline; publish/normalize/persist stay in host).
 */
export const extractMetaPostBody = (
  body: unknown,
): {
  replyTargetComment: unknown;
  published: unknown;
} => {
  const replyTargetComment = (() => {
    if (body && typeof body === "object" && "replyTargetComment" in body) {
      return (body as Record<string, unknown>).replyTargetComment;
    }
    const nestedData =
      body && typeof body === "object" && "data" in body
        ? (body as Record<string, unknown>).data
        : undefined;
    if (
      nestedData &&
      typeof nestedData === "object" &&
      nestedData !== null &&
      "replyTargetComment" in nestedData
    ) {
      return (nestedData as Record<string, unknown>).replyTargetComment;
    }
    return undefined;
  })();

  let published: unknown = body;
  if (
    published &&
    typeof published === "object" &&
    !("type" in published) &&
    "data" in published
  ) {
    published = (published as Record<string, unknown>).data;
  }

  return { replyTargetComment, published };
};

/** Apply replyTarget onto normalized published value (meta pipeline step 6). */
export const attachReplyTargetToPublished = (
  published: unknown,
  replyTargetComment: unknown,
): unknown => {
  if (replyTargetComment === undefined) {
    return published;
  }
  if (published && typeof published === "object") {
    return { ...(published as object), replyTargetComment };
  }
  return { replyTargetComment };
};
