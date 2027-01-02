import { useEffect, useRef } from "hono/jsx/dom";
import { CharacterSprite as GenericSprite } from "../agt-compat";
import {
  computeCharacterParameters,
  parametersToCssTransform,
  toCubismParameters,
} from "./live2d/parameters";
import { createVtubeStudioSender } from "./live2d/vtubeStudio";

/** Bun.build の define でブラウザ向けに埋め込む（未設定なら外部接続/モーション無効） */
const LIVE2D_VTS_WS_URL = process.env.LIVE2D_VTS_WS_URL ?? "";
const LIVE2D_MOTION_ENABLED = process.env.LIVE2D_MOTION_ENABLED === "1";

function isMotionOptedIn(): boolean {
  if (LIVE2D_MOTION_ENABLED || LIVE2D_VTS_WS_URL) return true;
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("live2d") === "1";
}

export function CharacterSprite(
  props: Omit<Parameters<typeof GenericSprite>[0], "src"> & {
    speaking?: boolean;
  },
) {
  const { speaking = false, ...spriteProps } = props;
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const motionOptIn = isMotionOptedIn();

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    // 既定では静止画のまま（VRT/既存表示を壊さない）。明示 opt-in で動かす。
    const motionEnabled =
      LIVE2D_MOTION_ENABLED ||
      new URLSearchParams(window.location.search).get("live2d") === "1";
    if (!motionEnabled && !LIVE2D_VTS_WS_URL) return;

    const sender = LIVE2D_VTS_WS_URL
      ? createVtubeStudioSender({
          wsUrl: LIVE2D_VTS_WS_URL,
          logger: { warn: (message) => console.warn(message) },
        })
      : null;
    const startedAtMs = performance.now();
    let rafId: number | null = null;

    const tick = (nowMs: number) => {
      const params = computeCharacterParameters({
        elapsedMs: nowMs - startedAtMs,
        speaking: speakingRef.current,
      });
      const element = wrapperRef.current;
      if (motionEnabled && element) {
        element.style.transform = parametersToCssTransform(params);
      }
      sender?.send(toCubismParameters(params), nowMs);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      sender?.close();
    };
  }, []);

  const img = (
    <GenericSprite
      src="/nc433974.png"
      height="50"
      className="transform-[scale(-1,1)]"
      {...spriteProps}
    />
  );

  // 既定（無効）では従来どおりの DOM/描画にして RTMPS VRT の見た目を変えない。
  if (!motionOptIn) return img;

  return (
    <div ref={wrapperRef} className="w-full h-full will-change-transform">
      {img}
    </div>
  );
}
