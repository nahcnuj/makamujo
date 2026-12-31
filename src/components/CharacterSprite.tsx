import { useEffect, useRef } from "hono/jsx/dom";
import { CharacterSprite as GenericSprite } from "../agt-compat";
import {
  computeCharacterParameters,
  parametersToCssTransform,
  toCubismParameters,
} from "./live2d/parameters";
import { createVtubeStudioSender } from "./live2d/vtubeStudio";

/** Bun.build の define でブラウザ向けに埋め込む（未設定なら PNG フォールバックのみ） */
const LIVE2D_VTS_WS_URL = process.env.LIVE2D_VTS_WS_URL ?? "";

export function CharacterSprite(
  props: Omit<Parameters<typeof GenericSprite>[0], "src"> & {
    speaking?: boolean;
  },
) {
  const { speaking = false, ...spriteProps } = props;
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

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
      if (element) {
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

  return (
    <div ref={wrapperRef} className="w-full h-full will-change-transform">
      <GenericSprite
        src="/nc433974.png"
        height="50"
        className="transform-[scale(-1,1)]"
        {...spriteProps}
      />
    </div>
  );
}
