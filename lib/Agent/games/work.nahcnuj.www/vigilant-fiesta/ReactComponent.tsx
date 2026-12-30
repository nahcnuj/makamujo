import { Rational } from "../../../../domain/games/Rational";
import type { State } from "./State";

const formatNumber = new Intl.NumberFormat("ja-JP").format;

export const GAME_PUBLIC_URL = "http://www.nahcnuj.work/vigilant-fiesta/";

/** Integers keep grouped digits; fractions show decimal and exact fraction. */
const formatBestScore = (value: unknown): string => {
  const parsed = Rational.fromJSON(value);
  if (!parsed) return formatNumber(0);
  if (parsed.isInteger()) {
    const asNumber = parsed.toNumber();
    return Number.isSafeInteger(asNumber)
      ? formatNumber(asNumber)
      : parsed.toFractionString();
  }
  return `${parsed.toDecimalFixed()} (${parsed.toFractionString()})`;
};

export default function ({ state }: { state: State }) {
  return (
    <div className="flex flex-col gap-2 items-stretch">
      <div className="flex flex-col gap-0.5">
        <div>
          <div>本枠最高得点</div>
          <div>{formatBestScore(state.sessionBest)}</div>
        </div>
        <div>
          <div>通算最高得点</div>
          <div>{formatBestScore(state.allTimeBest)}</div>
        </div>
      </div>
      <div className="flex flex-col items-center gap-1 mt-2">
        <img
          src="/vigilant-fiesta-qr.svg"
          alt={`QR: ${GAME_PUBLIC_URL}`}
          width={180}
          height={180}
          className="bg-white rounded-sm p-1 w-[11.25rem] h-[11.25rem]"
        />
      </div>
    </div>
  );
}
