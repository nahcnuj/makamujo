/**
 * Live2D / Cubism 標準パラメータを音声（発話状態）と経過時間から生成する純関数群。
 *
 * 顔トラッキングやカメラは不要で、TTS の発話中フラグだけで口パク・まばたき・
 * 呼吸・首の揺れをエミュレートする。モデル未配置時は同じパラメータを
 * PNG 立ち絵の控えめな CSS transform に変換して再生する。
 */

/** Cubism / VTube Studio で広く使われる標準パラメータ ID */
export const CUBISM_PARAMETER_IDS = {
  mouthOpenY: "ParamMouthOpenY",
  eyeLOpen: "ParamEyeLOpen",
  eyeROpen: "ParamEyeROpen",
  angleX: "ParamAngleX",
  angleY: "ParamAngleY",
  bodyAngleZ: "ParamBodyAngleZ",
} as const;

export type CharacterParameters = {
  /** 0..1 */
  readonly mouthOpenY: number;
  /** 0..1 (0 = 閉眼, 1 = 開眼) */
  readonly eyeLOpen: number;
  /** 0..1 (0 = 閉眼, 1 = 開眼) */
  readonly eyeROpen: number;
  /** 度 (-12..12) */
  readonly angleX: number;
  /** 度 (-8..8) */
  readonly angleY: number;
  /** 度 (-4..4) */
  readonly bodyAngleZ: number;
  /** -1..1 (PNG フォールバック用の呼吸位相。Cubism へは送らない) */
  readonly breath: number;
};

export const BLINK_PERIOD_MS = 4_200;
export const BLINK_DURATION_MS = 160;
export const BREATH_PERIOD_MS = 3_600;
export const HEAD_SWAY_PERIOD_MS = 7_200;
export const MOUTH_CYCLE_MS = 220;

const TAU = 2 * Math.PI;

export function clampParameter(
  value: number,
  min: number,
  max: number,
): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** 0 = 開眼、1 = 閉眼。まばたき周期の先頭に短い closing/opening を返す。 */
export function blinkClosure(elapsedMs: number): number {
  if (elapsedMs < 0) return 0;
  const phase = elapsedMs % BLINK_PERIOD_MS;
  if (phase >= BLINK_DURATION_MS) return 0;
  return 1 - Math.abs((2 * phase) / BLINK_DURATION_MS - 1);
}

/** 発話中の口の開き具合（0..1）。沈黙時は常に 0。 */
export function mouthOpenAmount(elapsedMs: number, speaking: boolean): number {
  if (!speaking || elapsedMs < 0) return 0;
  const syllable = Math.abs(Math.sin((TAU * elapsedMs) / MOUTH_CYCLE_MS));
  const emphasis =
    0.55 +
    0.45 * Math.abs(Math.sin((TAU * elapsedMs) / (MOUTH_CYCLE_MS * 3.7)));
  return clampParameter(syllable * emphasis, 0, 1);
}

export function computeCharacterParameters(input: {
  elapsedMs: number;
  speaking: boolean;
}): CharacterParameters {
  const elapsedMs = Math.max(0, input.elapsedMs);
  const breath = Math.sin((TAU * elapsedMs) / BREATH_PERIOD_MS);
  const sway = Math.sin((TAU * elapsedMs) / HEAD_SWAY_PERIOD_MS);
  const blink = blinkClosure(elapsedMs);
  const speechBob = input.speaking
    ? Math.sin((TAU * elapsedMs) / 1_400) * 1.5
    : 0;

  return {
    mouthOpenY: mouthOpenAmount(elapsedMs, input.speaking),
    eyeLOpen: clampParameter(1 - blink, 0, 1),
    eyeROpen: clampParameter(1 - blink, 0, 1),
    angleX: clampParameter(sway * 8, -12, 12),
    angleY: clampParameter(breath * 3 + speechBob, -8, 8),
    bodyAngleZ: clampParameter(sway * 2.5, -4, 4),
    breath,
  };
}

/** Cubism / VTube Studio の標準パラメータ ID へ写す（breath は内部用）。 */
export function toCubismParameters(
  params: CharacterParameters,
): Record<string, number> {
  return {
    [CUBISM_PARAMETER_IDS.mouthOpenY]: params.mouthOpenY,
    [CUBISM_PARAMETER_IDS.eyeLOpen]: params.eyeLOpen,
    [CUBISM_PARAMETER_IDS.eyeROpen]: params.eyeROpen,
    [CUBISM_PARAMETER_IDS.angleX]: params.angleX,
    [CUBISM_PARAMETER_IDS.angleY]: params.angleY,
    [CUBISM_PARAMETER_IDS.bodyAngleZ]: params.bodyAngleZ,
  };
}

/** モデル未配置時の PNG 立ち絵へ、同じパラメータを控えめな CSS transform に落とす。 */
export function parametersToCssTransform(params: CharacterParameters): string {
  const translateY = (-params.breath * 1.2 - params.mouthOpenY * 1.4).toFixed(
    2,
  );
  const rotate = (params.bodyAngleZ * 0.4).toFixed(2);
  const scaleX = (1 - params.breath * 0.004).toFixed(4);
  const scaleY = (1 + params.breath * 0.006).toFixed(4);
  return `translateY(${translateY}px) rotate(${rotate}deg) scale(${scaleX}, ${scaleY})`;
}
