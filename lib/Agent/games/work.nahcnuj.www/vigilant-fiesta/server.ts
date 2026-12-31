import type { ScreenName, State } from "./State";

export const DEFAULT_GAME_HOME_URL =
  "https://www.nahcnuj.work/vigilant-fiesta/";

/**
 * Magnification applied to the game document inside the browser viewport.
 *
 * The title screen keeps this magnification. Once the game starts, the
 * playing screen is scaled back inside the browser so the board stays in the
 * game screen area (the top 8 rows of the broadcast overlay) instead of
 * spilling into the stats panel below it.
 */
export const GAME_SCREEN_ZOOM_FACTOR = 1.25 as const;

/**
 * Home URL for open / redirect / away detection.
 * Override with `VIGILANT_FIESTA_HOME_URL` (e.g. local fixture in tests).
 */
export const getGameHomeUrl = (): string => {
  const fromEnv = process.env.VIGILANT_FIESTA_HOME_URL?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_GAME_HOME_URL;
};

/** @deprecated Prefer getGameHomeUrl() so env overrides apply at call time. */
export const GAME_HOME_URL = DEFAULT_GAME_HOME_URL;

export type SightRawData = {
  screen: ScreenName;
  scoreText: string;
  levelText: string;
  url: string;
  title: string;
  selectedText: string;
  timestamp: number;
  consentRequired: boolean;
};

const parseHudNumber = (text: string, label: string): number => {
  const matched = text.match(new RegExp(`${label}\\s*:\\s*([\\d,]+)`, "i"));
  if (!matched?.[1]) return Number.NaN;
  return Number.parseInt(matched[1].replaceAll(",", ""), 10);
};

/**
 * Parse the HUD score as an exact rational (fraction or decimal) plus a numeric
 * approximation. The result screen shows "Score: 0.33 (1/3)"; the parenthesized
 * fraction is authoritative because the decimal is rounded for display.
 */
const parseHudScore = (
  text: string,
): { score: number; scoreRational?: string } => {
  const matched = text.match(/Score\s*:\s*(.+)/i);
  const raw = matched?.[1]?.trim();
  if (!raw) return { score: Number.NaN };
  const paren = raw.match(/\(\s*([^)]+)\)/);
  const token = (
    paren?.[1] ??
    raw.match(/-?[\d,]+(?:\s*\/\s*\d+)?(?:\.\d+)?/)?.[0] ??
    ""
  ).replaceAll(/[\s,]/g, "");
  const slash = token.indexOf("/");
  let numerator: bigint;
  let denominator: bigint;
  if (slash >= 0) {
    const n = token.slice(0, slash);
    const d = token.slice(slash + 1);
    if (!/^-?\d+$/.test(n) || !/^\d+$/.test(d) || d === "0") {
      return { score: Number.NaN };
    }
    numerator = BigInt(n);
    denominator = BigInt(d);
  } else {
    const decimal = token.match(/^(-?\d+)(?:\.(\d+))?$/);
    if (!decimal?.[1]) return { score: Number.NaN };
    const digits = decimal[2] ?? "";
    const sign = decimal[1].startsWith("-") ? -1n : 1n;
    numerator = sign * BigInt(decimal[1].replace("-", "") + digits);
    denominator = 10n ** BigInt(digits.length);
  }
  let x = numerator < 0n ? -numerator : numerator;
  let y = denominator;
  while (y !== 0n) {
    const rest = x % y;
    x = y;
    y = rest;
  }
  const divisor = x === 0n ? 1n : x;
  const n = numerator / divisor;
  const d = denominator / divisor;
  return {
    score: Number(n) / Number(d),
    scoreRational: d === 1n ? String(n) : `${n}/${d}`,
  };
};

export const buildSightResult = (data: SightRawData): State => {
  const { score, scoreRational } = parseHudScore(data.scoreText);
  return {
    screen: data.screen,
    score,
    ...(scoreRational !== undefined ? { scoreRational } : {}),
    level: parseHudNumber(data.levelText, "Level"),
    scoreText: data.scoreText,
    levelText: data.levelText,
    url: data.url,
    title: data.title,
    selectedText: data.selectedText,
    timestamp: data.timestamp,
    consentRequired: data.consentRequired,
  };
};

/**
 * Browser-side sight. Must stay self-contained for page.evaluate().
 */
export const sight = (): State => {
  const isVisible = (el: HTMLElement | null): boolean => {
    if (!el) return false;
    if (el.hasAttribute("hidden")) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
        contentVisibilityAuto: true,
      });
    }
    return el.getClientRects().length > 0;
  };

  const screen: ScreenName = (() => {
    if (isVisible(document.getElementById("screen-title"))) return "title";
    if (isVisible(document.getElementById("result-overlay"))) return "result";
    if (isVisible(document.getElementById("screen-playing"))) return "playing";
    return "unknown";
  })();

  // Prefer innerText (layout-aware); fall back to textContent for environments
  // without layout (JSDOM) and for headless evaluation edge cases.
  const textOf = (el: HTMLElement | null): string => {
    if (!el) return "";
    const raw =
      typeof el.innerText === "string" && el.innerText.length > 0
        ? el.innerText
        : (el.textContent ?? "");
    return raw.trim();
  };

  // On result, prefer #result-score; while playing/title use #score only
  // (hidden result overlay still has text in the DOM).
  const scoreText =
    screen === "result"
      ? textOf(document.getElementById("result-score")) ||
        textOf(document.getElementById("score"))
      : textOf(document.getElementById("score"));
  const levelText = textOf(document.getElementById("level"));

  // #consent-accept is hidden once GA consent is granted; it is visible while
  // consent is pending (or declined) and tappable before starting the game.
  const consentRequired = isVisible(document.getElementById("consent-accept"));

  const parseHudNumber = (text: string, label: string): number => {
    const matched = text.match(new RegExp(`${label}\\s*:\\s*([\\d,]+)`, "i"));
    if (!matched?.[1]) return Number.NaN;
    return Number.parseInt(matched[1].replaceAll(",", ""), 10);
  };

  // Self-contained copy of parseHudScore for page.evaluate() (no closures).
  const parseHudScore = (
    text: string,
  ): { score: number; scoreRational?: string } => {
    const matched = text.match(/Score\s*:\s*(.+)/i);
    const raw = matched?.[1]?.trim();
    if (!raw) return { score: Number.NaN };
    const paren = raw.match(/\(\s*([^)]+)\)/);
    const token = (
      paren?.[1] ??
      raw.match(/-?[\d,]+(?:\s*\/\s*\d+)?(?:\.\d+)?/)?.[0] ??
      ""
    ).replaceAll(/[\s,]/g, "");
    const slash = token.indexOf("/");
    let numerator: bigint;
    let denominator: bigint;
    if (slash >= 0) {
      const n = token.slice(0, slash);
      const d = token.slice(slash + 1);
      if (!/^-?\d+$/.test(n) || !/^\d+$/.test(d) || d === "0") {
        return { score: Number.NaN };
      }
      numerator = BigInt(n);
      denominator = BigInt(d);
    } else {
      const decimal = token.match(/^(-?\d+)(?:\.(\d+))?$/);
      if (!decimal?.[1]) return { score: Number.NaN };
      const digits = decimal[2] ?? "";
      const sign = decimal[1].startsWith("-") ? -1n : 1n;
      numerator = sign * BigInt(decimal[1].replace("-", "") + digits);
      denominator = 10n ** BigInt(digits.length);
    }
    let x = numerator < 0n ? -numerator : numerator;
    let y = denominator;
    while (y !== 0n) {
      const rest = x % y;
      x = y;
      y = rest;
    }
    const divisor = x === 0n ? 1n : x;
    const n = numerator / divisor;
    const d = denominator / divisor;
    return {
      score: Number(n) / Number(d),
      scoreRational: d === 1n ? String(n) : `${n}/${d}`,
    };
  };

  const { score, scoreRational } = parseHudScore(scoreText);
  return {
    screen,
    score,
    ...(scoreRational !== undefined ? { scoreRational } : {}),
    level: parseHudNumber(levelText, "Level"),
    scoreText,
    levelText,
    url: location.href,
    title: document.title,
    selectedText: document.getSelection()?.toString() ?? "",
    timestamp: Date.now(),
    consentRequired,
  };
};

export { default as Component } from "./ReactComponent";
export { solver } from "./solver";
