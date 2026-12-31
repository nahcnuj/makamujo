import { describe, expect, it } from "bun:test";
import {
  BLINK_DURATION_MS,
  BLINK_PERIOD_MS,
  BREATH_PERIOD_MS,
  CUBISM_PARAMETER_IDS,
  clampParameter,
  computeCharacterParameters,
  mouthOpenAmount,
  parametersToCssTransform,
  toCubismParameters,
} from "./parameters";

describe("clampParameter", () => {
  it("clamps to the range", () => {
    expect(clampParameter(-3, -1, 1)).toBe(-1);
    expect(clampParameter(3, -1, 1)).toBe(1);
    expect(clampParameter(0.2, -1, 1)).toBe(0.2);
  });

  it("falls back to min for non-finite values", () => {
    expect(clampParameter(Number.NaN, -1, 1)).toBe(-1);
    expect(clampParameter(Number.POSITIVE_INFINITY, -1, 1)).toBe(-1);
  });
});

describe("mouthOpenAmount", () => {
  it("is always zero while silent", () => {
    for (let ms = 0; ms < 1_000; ms += 37) {
      expect(mouthOpenAmount(ms, false)).toBe(0);
    }
  });

  it("returns 0 at the start of each syllable cycle and rises afterwards", () => {
    expect(mouthOpenAmount(0, true)).toBe(0);
    const quarter = mouthOpenAmount(55, true);
    expect(quarter).toBeGreaterThan(0);
    expect(quarter).toBeLessThanOrEqual(1);
  });

  it("stays within 0..1 while speaking", () => {
    for (let ms = 0; ms < 5_000; ms += 11) {
      const value = mouthOpenAmount(ms, true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });
});

describe("computeCharacterParameters", () => {
  it("closes eyes briefly at the blink peak and opens them outside the blink", () => {
    const peak = computeCharacterParameters({
      elapsedMs: BLINK_DURATION_MS / 2,
      speaking: false,
    });
    expect(peak.eyeLOpen).toBeCloseTo(0, 5);
    expect(peak.eyeROpen).toBeCloseTo(0, 5);

    const open = computeCharacterParameters({
      elapsedMs: BLINK_DURATION_MS + 100,
      speaking: false,
    });
    expect(open.eyeLOpen).toBe(1);
    expect(open.eyeROpen).toBe(1);

    const nextBlink = computeCharacterParameters({
      elapsedMs: BLINK_PERIOD_MS + BLINK_DURATION_MS / 2,
      speaking: false,
    });
    expect(nextBlink.eyeLOpen).toBeCloseTo(0, 5);
  });

  it("breathes and sways without camera input while silent", () => {
    const inhale = computeCharacterParameters({
      elapsedMs: BREATH_PERIOD_MS / 4,
      speaking: false,
    });
    const exhale = computeCharacterParameters({
      elapsedMs: (BREATH_PERIOD_MS * 3) / 4,
      speaking: false,
    });
    expect(inhale.breath).toBeCloseTo(1, 5);
    expect(exhale.breath).toBeCloseTo(-1, 5);
    expect(inhale.mouthOpenY).toBe(0);
    expect(inhale.angleX).not.toBe(exhale.angleX);
  });

  it("keeps every parameter within the Cubism-safe bounds", () => {
    for (let ms = 0; ms < 12_000; ms += 23) {
      for (const speaking of [false, true]) {
        const params = computeCharacterParameters({ elapsedMs: ms, speaking });
        expect(params.mouthOpenY).toBeGreaterThanOrEqual(0);
        expect(params.mouthOpenY).toBeLessThanOrEqual(1);
        expect(params.eyeLOpen).toBeGreaterThanOrEqual(0);
        expect(params.eyeLOpen).toBeLessThanOrEqual(1);
        expect(params.eyeROpen).toBeGreaterThanOrEqual(0);
        expect(params.eyeROpen).toBeLessThanOrEqual(1);
        expect(params.angleX).toBeGreaterThanOrEqual(-12);
        expect(params.angleX).toBeLessThanOrEqual(12);
        expect(params.angleY).toBeGreaterThanOrEqual(-8);
        expect(params.angleY).toBeLessThanOrEqual(8);
        expect(params.bodyAngleZ).toBeGreaterThanOrEqual(-4);
        expect(params.bodyAngleZ).toBeLessThanOrEqual(4);
      }
    }
  });

  it("handles negative elapsed time deterministically", () => {
    expect(
      computeCharacterParameters({ elapsedMs: -100, speaking: true }),
    ).toEqual(computeCharacterParameters({ elapsedMs: 0, speaking: true }));
  });
});

describe("toCubismParameters", () => {
  it("maps to standard Cubism parameter IDs without the internal breath value", () => {
    const params = computeCharacterParameters({
      elapsedMs: 120,
      speaking: true,
    });
    const mapped = toCubismParameters(params);
    expect(Object.keys(mapped).sort()).toEqual(
      Object.values(CUBISM_PARAMETER_IDS).sort(),
    );
    expect(mapped[CUBISM_PARAMETER_IDS.mouthOpenY]).toBe(params.mouthOpenY);
    expect(mapped[CUBISM_PARAMETER_IDS.eyeLOpen]).toBe(params.eyeLOpen);
    expect(mapped[CUBISM_PARAMETER_IDS.eyeROpen]).toBe(params.eyeROpen);
    expect(mapped[CUBISM_PARAMETER_IDS.angleX]).toBe(params.angleX);
    expect(mapped[CUBISM_PARAMETER_IDS.angleY]).toBe(params.angleY);
    expect(mapped[CUBISM_PARAMETER_IDS.bodyAngleZ]).toBe(params.bodyAngleZ);
  });
});

describe("parametersToCssTransform", () => {
  it("produces a subtle bounded transform for the PNG fallback", () => {
    for (let ms = 0; ms < 8_000; ms += 31) {
      const params = computeCharacterParameters({
        elapsedMs: ms,
        speaking: true,
      });
      const transform = parametersToCssTransform(params);
      expect(transform).toMatch(
        /^translateY\(-?\d+\.\d\dpx\) rotate\(-?\d+\.\d\ddeg\) scale\(\d+\.\d{4}, \d+\.\d{4}\)$/,
      );
      const translateY = Number(/-?\d+\.\d\d(?=px)/.exec(transform)?.[0]);
      const rotate = Number(/-?\d+\.\d\d(?=deg)/.exec(transform)?.[0]);
      expect(Math.abs(translateY)).toBeLessThanOrEqual(3);
      expect(Math.abs(rotate)).toBeLessThanOrEqual(2);
    }
  });
});
