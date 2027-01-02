/**
 * 配信ページを描画したブラウザ実体の契約。統計行を読む責務だけを持つ。
 *
 * Playwright の実装は `composition/chromiumWatchPageBrowser.ts` にある。採取周期
 * （何秒ごとに読むか）や作り直しの判定は `composition/watchPageStatisticsSource.ts`
 * 側の責務で、ここでは「いま画面に表示されている値を 1 回読む」だけを行う。
 */

import {
  type DisplayedStatistics,
  type DisplayedStatisticsTexts,
  parseDisplayedStatistics,
} from "../lib/domain/broadcasting/watchPageStatistics";

/** 差し替え口。`composition/chromiumWatchPageBrowser.ts` が実装。 */
export type WatchPageBrowser = {
  /** 配信ページを開き、統計行が描画されるまで待つ。 */
  open: (watchPageUrl: string) => Promise<void>;
  /** いま画面に表示されている値を採取する。 */
  read: () => Promise<DisplayedStatistics>;
  /**
   * 配信映像が 1 窓の間にどれだけ動いたかを測る。省略可: 実装が測れない場合
   * （古い差し替え実装など）はメソッドごと省いてよく、呼び出し側
   * （`watchPageStatisticsSource`）はその場合測定不可として扱う。
   */
  measurePictureMotion?: () => Promise<PictureMotion>;
  /**
   * ブラウザ実体（プロセス / ページ）が生きているか。統計行があるか等のページの
   * 表示状態とは無関係で、source が作り直すべきとき（実体が落ちた）だけ false。
   * `open` に失敗した実体は source 側が破棄する。
   */
  isAlive: () => boolean;
  /** ブラウザ実体を捨てる。捨てたあとは再利用してはならない。 */
  discard: () => Promise<void>;
};

/** `page.evaluate` が返す、生の表示テキスト一式。 */
export type WatchPageRawReading = {
  statistics: DisplayedStatisticsTexts;
  /** 統計行が DOM に並んでいるか。 */
  hasStatisticsRow: boolean;
};

/**
 * ページが配信ページとして読めたか。`false` は空ページ / エラーページ /
 * JS 実行前で、統計行を一度も見ていない状態。
 */
export const isWatchPageReadable = (raw: WatchPageRawReading): boolean =>
  raw.hasStatisticsRow;

/** 生サンプル → ドメイン値。ブラウザ無しで単体テストできる。 */
export const toDisplayedStatistics = (
  raw: WatchPageRawReading,
): DisplayedStatistics => parseDisplayedStatistics(raw.statistics);

/**
 * 本番で読む配信ページ。**固定値**。ここを変える必要があるなら
 * 環境変数 `NICONAMA_WATCH_PAGE_URL`（テスト専用の差し替え口）を使う。
 */
export const DEFAULT_NICONAMA_WATCH_PAGE_URL =
  "https://live.nicovideo.jp/watch/user/14171889";

/** ページが更新する仕組みが 30〜60 秒粒度なので、デフォルトは 30 秒。 */
export const WATCH_PAGE_READ_INTERVAL_MS = 30_000;

/** 配信ページの `<video>` が 1 窓の間 提示した画面の動きの測定。 */
export interface PictureMotion {
  /** 隣接フレームの比較回数。 */
  comparedFrames: number;
  /** 差があった隣接フレームの組の数。 */
  changedFrames: number;
  /** サンプラーが動いた実時間（ミリ秒）。 */
  windowMs: number;
  /** 描画に失敗して（tainted canvas）比較ができなかった。 */
  tainted: boolean;
  /** 窓の間に広告が流れた。測れた動きは番組のものではない。 */
  sawAdvertisement: boolean;
  /**
   * 窓の間に対象 `<video>` の media clock（`currentTime`）が進んだ秒数。
   * 配信が放映中なら `0` より大きい。番組が終わって一枚絵が提示されている /
   * `<video>` が無い / paused のままなら `0`。
   */
  clockAdvancedSeconds: number;
  /**
   * 窓の間に実際に描画して比較したフレーム数。`comparedFrames` は 2 枚目
   * 以降しか数えないので、真っ黒な 1 枚目の提示を見逃さないために別に持つ。
   * 古い差し替え実装は省略してよい。
   */
  sampledFrames?: number;
  /**
   * ほぼ真っ黒だったフレーム数。黒画面はフレーム間の差が 0 になるので
   * 通常は `judgePictureMotion` が静止と判定するが、エンコードノイズで
   * わずかに差が出ると 24fps 未満の「微動」に見えて静止から外れる。黒は
   * 動きの有無に関係なく配信の異常なので、独立した根拠として数える。
   */
  blackFrames?: number;
}

/** この changed fps 未満で配信画面を「静止」とみなす。 */
export const PICTURE_STILL_FPS_THRESHOLD = 8; // 2027-01-01: 24fps threshold judged a moving 10fps picture still under load, looping full-stack restarts

/**
 * 非黒の窓で「正当な静止画」と見なせる changed fps の上限。
 *
 * メニュー / タイトル / リザルト待ちのような本当に止まった画面でも、エンコード
 * ノイズや点滅するカーソルで 1 fps 前後の微動が出ることがある。いっぽう
 * 2026-12-30 の #1863 では、配信映像が 2〜23 fps でゆっくり動き続ける
 * 「劣化した絵」がほぼ終日続き、やがて真っ黒に崩れた。外部の健康チェックは
 * 24 fps 未満を異常として検知し続けていたのに、watchdog は非黒かつわずかに
 * 動く窓をすべて「曖昧なメニュー静止」とみなして回復を差し控えていた。
 * ここを 2 fps に分けることで、ノイズ程度の微動は従来どおり守りつつ、
 * はっきり動いているのに遅い劣化映像は「曖昧なメニュー静止」から切り分ける
 * （2027-01-02 #1956 以降、劣化は警告ログのみで再起動しない）。
 */
export const AMBIGUOUS_STILL_MAX_CHANGED_FPS = 2;

/**
 * この平均輝度（0–255）以下のフレームを「真っ黒」とみなす。黒画面でも
 * エンコードノイズで数値が 0 にならないため、完全な 0 ではなく余裕を持たせる。
 */
export const PICTURE_BLACK_LUMINANCE_THRESHOLD = 16;
/** 窓のうちこの割合以上が黒なら、配信画面全体が黒いとみなす。 */
export const PICTURE_BLACK_FRAME_RATIO = 0.9;

/**
 * 測定した窓がほぼ丸ごと真っ黒か。
 *
 * 黒画面は「静止」と判定されるべきだが、黒にもかかわらずエンコードノイズが
 * 乗ると隣接フレームの差がゼロにならず、`changedFps` が 24 未満の微動として
 * 扱われる。微動は media clock が止まっていると放映外とみなされるため、
 * 真っ黒なのに回復対象から外れる（2026-12-14 朝の配信）。そこで黒フレームの
 * 割合を独立した静止の根拠にする。
 */
export const isPictureBlack = (motion: PictureMotion): boolean => {
  const sampledFrames = motion.sampledFrames ?? 0;
  const blackFrames = motion.blackFrames ?? 0;
  if (sampledFrames < 2 || blackFrames <= 0) {
    return false;
  }
  return blackFrames / sampledFrames >= PICTURE_BLACK_FRAME_RATIO;
};

/**
 * この秒数より media clock が進んでいれば「放映中」とみなす。判定は
 * `clockAdvancedSeconds > CLOCK_ADVANCE_MIN_SECONDS`（厳密に超える）。
 * media clock は hls.js がセグメントを再生している限り進むので、合成出力が
 * 固まっていても放映中と分かる。
 */
export const CLOCK_ADVANCE_MIN_SECONDS = 1;

/**
 * 測定から「番組が放映中か」を導く。
 *
 * 放映中の根拠をわんコメの `POST /api/meta` が張ったセッション
 * （`streamState`）にすると、cron の再起動直後やわんコメの切断時に毎周期が
 * 放映外とみなされ、`broadcastFreezeWatchdog` が測定すら行わず本物の合成出力
 * の停止を放置する（issue #929/#933: 音声と media clock は進み続け、外からの
 * 健康チェックだけが停止を繰り返し検知していた）。
 *
 * そこで放映中の根拠を、監視対象そのものである配信ページの `<video>` の
 * media clock の前進に置く。番組が終わって一枚絵になると clock は進まないので、
 * 放映外の静止は回復の対象にならない。
 *
 * `undefined`（測定不能・広告・tainted）は放映中か判断できないため
 * `undefined` を返し、呼び出し側は `unknown` として扱う。
 */
export const isOnAirFromClock = (
  motion: PictureMotion | undefined,
): boolean | undefined => {
  if (motion === undefined) {
    return undefined;
  }
  // 真っ黒な絵は、放映中かどうかを media clock に委ねない。配信側の合成出力
  // が黒いまま止まると hls.js のセグメント再生も止まり clock が進まないため、
  // clock だけを根拠にすると「放映外の一枚絵」と区別できず、まさに回復したい
  // 状態を観測から外してしまう（2026-12-14 朝）。黒は番組終了の一枚絵でも
  // 起こりうるが、放映中の黒を放置する方が被害が大きい。
  if (isPictureBlack(motion)) {
    return true;
  }
  if (motion.clockAdvancedSeconds > CLOCK_ADVANCE_MIN_SECONDS) {
    return true;
  }
  // A totally frozen picture (no changed frames at all) counts as on-air even
  // when the media clock stopped advancing (e.g. the HLS stalled behind the
  // freeze): otherwise the recovery streak never accumulates for exactly the
  // freezes that need it. A picture with any motion (including a trickle at
  // ~0.1 fps) is still gated by the clock so legitimate still screens stay
  // excluded and a sub-24-fps trickle is not treated as on-air.
  if (motion.comparedFrames > 0 && motion.changedFrames === 0) {
    return true;
  }
  return false;
};

/**
 * 以前は計測できていたプレイヤーが、窓の間まったく描画も再生もできなかったことを表す。
 *
 * 2026-12-15 朝のように `<video>` 要素は残るがフレームが 1 枚も出ず media clock も
 * 進まない（黒画面・無音で LIVE 表示と経過時間だけ進む）状態は、純粋なピクセル/clock
 * 判定では「測定不能/放映外」に落ちて watchdog が回復を走らせられない。呼び出し側は
 * 「以前に計測できていた」文脈と組み合わせて、この状態を静止として扱う。
 * ended-program の静止一枚絵は sampledFrames/comparedFrames が残るので該当しない。
 */
export const isUnresponsivePlaybackMotion = (motion: PictureMotion): boolean =>
  motion.windowMs >= 1000 &&
  !motion.tainted &&
  !motion.sawAdvertisement &&
  (motion.sampledFrames ?? 0) === 0 &&
  motion.comparedFrames === 0 &&
  motion.clockAdvancedSeconds <= CLOCK_ADVANCE_MIN_SECONDS;

/**
 * 静止画だが「正常に描画・再生できているのに内容が動いていないだけ」か。
 *
 * タイトル/メニュー/チュートリアル/リザルト待機のような正当な静止画面も、
 * 合成出力が非黒フレームで固まった本物の停止も、見た目は同じ（フレームは
 * 描画される・非黒・clock は進む・ピクセル差分なし）で、watch ページの映像
 * だけでは区別できない。後者を回復しようとして obs/xorg/browser/配信サーバを
 * 再起動すると、前者（メニュー静止）で破壊的な再起動ループになり、配信は黒画面
 * とメニュー往復を繰り返してゲームが進まなくなる（2026-12-16）。
 *
 * そのため、この「曖昧な静止」は自動回復の根拠にしない（ログのみ）。一方、
 * 黒画面・フレーム未描画・再生無応答など描画/再生自体が壊れている静止は曖昧で
 * なく、従来どおり回復対象にする。さらに、非黒でも 2 fps を超えて実際に
 * 動いている窓は「止まったメニュー」ではなく「遅すぎる配信」（#1863）なので
 * 曖昧に数えないが、高負荷の CPU 飢餓でも起きるため watchdog は回復せず警告
 * ログだけを出す（#1956）。
 */
export const isAmbiguousStaticPicture = (motion: PictureMotion): boolean => {
  const sampledFrames = motion.sampledFrames ?? 0;
  const windowSeconds = motion.windowMs / 1000;
  const changedFps =
    windowSeconds > 0
      ? motion.changedFrames / windowSeconds
      : Number.POSITIVE_INFINITY;
  return (
    sampledFrames >= 2 &&
    motion.comparedFrames >= 5 &&
    changedFps <= AMBIGUOUS_STILL_MAX_CHANGED_FPS &&
    !isPictureBlack(motion) &&
    !motion.tainted &&
    !motion.sawAdvertisement
  );
};

/**
 * 測定を静止 / 動き / 判定不能に分ける。
 *
 * 判定不能は `undefined`: 広告が流れた窓・tainted canvas・比較対象が少なすぎる
 * 窓は、配信の不調でも正常でもないので観測から外れる（誤検知の防止）。
 * 「配信が静止している」は changed fps がしきい値を下回ること。
 */
export const judgePictureMotion = (
  motion: PictureMotion,
): "still" | "moving" | undefined => {
  if (motion.tainted || motion.sawAdvertisement) {
    return undefined;
  }
  const windowSeconds = motion.windowMs / 1000;
  if (windowSeconds < 1) {
    return undefined;
  }
  // 黒画面はエンコードノイズでわずかに動いて見えることがある。動きの
  // しきい値より先に、窓がほぼ丸ごと黒いなら配信の異常として静止に倒す。
  if (isPictureBlack(motion)) {
    return "still";
  }
  // 音声 / media clock は進むのに映像トラックが 1 枚も（あるいは 1 枚だけ）
  // 描画できない「映像のみ黒」では sampledFrames が 0 のままになる。
  // #1770 の黒判定は sampledFrames >= 2 を要求するためこの形を判定不能として
  // 捨て、回復ラングが一度も上がらなかった（2026-12-14 夜）。放映中に
  // フレームがほぼ出ないのは合成出力の故障なので静止として回復の根拠にする。
  // clock が止まっている放映外の一枚絵は従来どおり対象外。
  if (
    motion.sampledFrames !== undefined &&
    motion.sampledFrames < 2 &&
    motion.clockAdvancedSeconds > CLOCK_ADVANCE_MIN_SECONDS
  ) {
    return "still";
  }
  if (motion.comparedFrames < 1) {
    return undefined;
  }
  if (motion.changedFrames !== 0 && motion.comparedFrames < 5) {
    return undefined;
  }
  const changedFps = motion.changedFrames / windowSeconds;
  return changedFps < PICTURE_STILL_FPS_THRESHOLD ? "still" : "moving";
};

/**
 * 非黒で、止まってはいないが健全な 24 fps に届いていない劣化映像か。
 *
 * メニュー静止（曖昧）と真っ黒 / フレーム未描画（明確な故障）の間の、
 * 「ゆっくり動き続ける崩れかけの絵」を指す。2026-12-30 はこの状態が長く
 * 続いた末に黒画面へ落ちた（#1863）が、GPU の無い VPS では高負荷による
 * CPU 飢餓でも同じ絵になり、再起動が負荷を増やしてループした（#1931/#1956）。
 * いまは watchdog が複数窓連続で観測したら警告を出すだけで回復しない。
 */
export const isDegradedPictureMotion = (motion: PictureMotion): boolean =>
  (motion.sampledFrames ?? 0) >= 2 &&
  motion.comparedFrames >= 5 &&
  judgePictureMotion(motion) === "still" &&
  !isPictureBlack(motion) &&
  !isAmbiguousStaticPicture(motion);

/** 広告かどうかの判定に要る、ページ上の 1 つの `<video>` の状態。 */
export interface WatchPageVideoState {
  /** `currentSrc`（空なら `src`）。 */
  source: string;
  /** 再生中（`paused === false`）。 */
  playing: boolean;
  /** 描画できる大きさがある（`videoWidth > 0 && readyState >= 2`）。 */
  sized: boolean;
  /** 広告面（`___ad-sticky-video___` 等）の中にある。 */
  inAdContainer: boolean;
}

/**
 * この `<video>` が「番組のプレイヤーを占拠している広告」か。
 *
 * 放映中かどうかの判定に効くのは、**番組のプレイヤーを奪って配信映像を
 * 止める**広告だけ。ニコニコの配信ページはプレイヤーの外側にも
 * `___ad-sticky-video___` の広告面を常設し、そこでは広告動画（同一オリジンの
 * `blob:` と `gcdn.2mdn.net` などのクロスオリジン）が **ページを開いている間
 * ずっと** 再生され続ける（2026-10-20 に実測: 95 秒以上連続で再生）。
 *
 * これを広告と数えると、統計用ブラウザの測定は毎窓 `sawAdvertisement` になり、
 * `judgePictureMotion` がすべての窓を判定不能として捨てる。ストリークは永久に
 * 伸びず、合成出力が固まっていても回復ラングは一度も走らない。測定の前の
 * `waitForAdvertisementEnd` も、終わらない広告を上限（90 秒）まで待ってから
 * 同じ窓を捨てるので、観測自体が 90 秒周期に落ちる。外からの健康チェックだけが
 * 停止を検知し続けた（issue #946）。
 *
 * 広告面の中にあるものは番組を止めないので数えない。クロスオリジンという
 * だけでは足りない（常設広告もクロスオリジン）。プリロール / 中割り広告は
 * プレイヤー側に差し込まれ広告面の外に出るので、従来どおり広告として扱う。
 */
export const isPlayerAdvertisement = (
  video: WatchPageVideoState,
  origin: string,
  isCapturable: (source: string, origin: string) => boolean,
): boolean =>
  video.playing &&
  video.sized &&
  !video.inAdContainer &&
  !isCapturable(video.source, origin);

/** ページ上の動画のうち 1 つでもプレイヤーを占拠する広告が再生中か。 */
export const isAnyPlayerAdvertisementPlaying = (
  videos: Iterable<WatchPageVideoState>,
  origin: string,
  isCapturable: (source: string, origin: string) => boolean,
): boolean => {
  for (const video of videos) {
    if (isPlayerAdvertisement(video, origin, isCapturable)) {
      return true;
    }
  }
  return false;
};

export interface AdvertisementWaitOptions {
  /** True while an advertisement occupying the program player is playing. */
  isAdvertisementPlaying: () => Promise<boolean>;
  /** Give up after this long; the caller decides whether to measure anyway. */
  timeoutMs: number;
  /** Gap between two probes. */
  pollMs: number;
  /** Injectable so tests do not wait in real time. */
  sleep: (ms: number) => Promise<void>;
  /** Injectable clock; defaults to wall-clock milliseconds. */
  now?: () => number;
}

/**
 * Poll until no advertisement is playing, or the timeout expires.
 *
 * A signed-out viewer gets a pre-roll on every load and mid-rolls while
 * watching; the live `<video>` is frozen for the whole advertisement, so a
 * window sampled during one measures a still picture and is discarded as
 * unmeasurable (`judgePictureMotion` returns `undefined`). The statistics
 * browser keeps its page open across many cycles, so recurring mid-rolls leave
 * almost no clean window and a genuine composite freeze never accumulates the
 * consecutive `still` cycles needed to recover — the scheduled health check
 * then raises the issue. Waiting for the current advertisement to end before
 * sampling (the same approach `scripts/check-stream.ts` uses) gives the
 * watchdog a clean window to judge.
 *
 * Returns `true` when the wait observed no advertisement (a clean window can be
 * sampled), `false` when one was still playing at the deadline.
 */
export const waitForAdvertisementEnd = async ({
  isAdvertisementPlaying,
  timeoutMs,
  pollMs,
  sleep,
  now = () => Date.now(),
}: AdvertisementWaitOptions): Promise<boolean> => {
  const deadline = now() + timeoutMs;
  for (;;) {
    if (!(await isAdvertisementPlaying())) {
      return true;
    }
    if (now() >= deadline) {
      return false;
    }
    await sleep(pollMs);
  }
};

/** ページ側の再生開始に必要な `<video>` の最小限。 */
export interface PlayableVideo {
  muted: boolean;
  play: () => unknown;
}

/**
 * ページ上の動画をすべてミュートして再生開始する。
 *
 * 統計用ブラウザは headless で動く。muted 自動再生は既定で許されるが、
 * unmuted 再生は自動再生ポリシーで拒否されうる。再生していない `<video>` は
 * `measurePictureMotion` のサンプラーが比較対象に選べないため、配信が本当に
 * 固まっていても観測は `unknown` のままになり、回復が一度も走らない。
 * 起動フラグと併せて全要素を再生のきっかけにする（`play()` の失敗は無視する:
 * サンプラーが計測前に要素の状態を再確認し、次の窓で再試行される）。
 *
 * ページへ文字列化して注入するため、外部参照を持たない自己完結な関数にする。
 */
export const startVideoPlayback = (videos: Iterable<PlayableVideo>): void => {
  for (const video of videos) {
    try {
      video.muted = true;
      void Promise.resolve(video.play()).catch(() => undefined);
    } catch {
      // 要素の再構築中でも次の計測で再試行される。
    }
  }
};
