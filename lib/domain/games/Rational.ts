/**
 * Exact rational scores for vigilant-fiesta.
 *
 * Division in the game no longer rounds to floating point, so sight / high-score
 * bookkeeping keeps exact fractions. JSON boundaries (browser IPC, high-score
 * file) carry canonical fraction strings ("a/b" for fractions, "a" for integers)
 * because bigint is not JSON-serializable.
 */

const gcd = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const rest = x % y;
    x = y;
    y = rest;
  }
  return x === 0n ? 1n : x;
};

const toBigInt = (value: number | bigint): bigint => {
  if (typeof value === "bigint") return value;
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Rational.of expects safe integers, got ${value}`);
  }
  return BigInt(value);
};

export class Rational {
  readonly #n: bigint;
  readonly #d: bigint;

  private constructor(n: bigint, d: bigint) {
    if (d === 0n) throw new RangeError("denominator must not be 0");
    const divisor = gcd(n, d);
    const sign = d < 0n ? -1n : 1n;
    this.#n = (n / divisor) * sign;
    this.#d = (d / divisor) * sign;
  }

  static of(n: number | bigint, d: number | bigint = 1): Rational {
    return new Rational(toBigInt(n), toBigInt(d));
  }

  static zero(): Rational {
    return new Rational(0n, 1n);
  }

  /** Parse a fraction ("1/3", "-4") or decimal ("0.33", "1,234") string. */
  static parse(text: string): Rational | undefined {
    const cleaned = text.trim().replaceAll(/[\s,]/g, "");
    const slash = cleaned.indexOf("/");
    if (slash >= 0) {
      const numerator = cleaned.slice(0, slash);
      const denominator = cleaned.slice(slash + 1);
      if (!/^-?\d+$/.test(numerator) || !/^\d+$/.test(denominator)) {
        return undefined;
      }
      if (denominator === "0") return undefined;
      return new Rational(BigInt(numerator), BigInt(denominator));
    }
    const decimal = cleaned.match(/^(-?\d+)(?:\.(\d+))?$/);
    if (!decimal?.[1]) return undefined;
    const digits = decimal[2] ?? "";
    const sign = decimal[1].startsWith("-") ? -1n : 1n;
    const numerator = sign * BigInt(decimal[1].replace("-", "") + digits);
    return new Rational(numerator, 10n ** BigInt(digits.length));
  }

  /** Restore a rational from JSON (fraction string, finite number or Rational). */
  static fromJSON(value: unknown): Rational | undefined {
    if (value instanceof Rational) return value;
    if (typeof value === "string") return Rational.parse(value);
    if (typeof value === "number" && Number.isFinite(value)) {
      return Rational.parse(String(value));
    }
    return undefined;
  }

  get numerator(): bigint {
    return this.#n;
  }

  get denominator(): bigint {
    return this.#d;
  }

  compare(other: Rational): -1 | 0 | 1 {
    const lhs = this.#n * other.#d;
    const rhs = other.#n * this.#d;
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  }

  max(other: Rational): Rational {
    return this.compare(other) >= 0 ? this : other;
  }

  add(other: Rational): Rational {
    return new Rational(
      this.#n * other.#d + other.#n * this.#d,
      this.#d * other.#d,
    );
  }

  isZero(): boolean {
    return this.#n === 0n;
  }

  isNegative(): boolean {
    return this.#n < 0n;
  }

  isInteger(): boolean {
    return this.#d === 1n;
  }

  /** Numeric approximation for thresholds and legacy numeric consumers. */
  toNumber(): number {
    return Number(this.#n) / Number(this.#d);
  }

  /** "a/b" for fractions, "a" for integers. */
  toFractionString(): string {
    return this.#d === 1n ? String(this.#n) : `${this.#n}/${this.#d}`;
  }

  /** Decimal rounded half-up to exactly `digits` places using exact arithmetic. */
  toDecimalFixed(digits = 2): string {
    const places = Math.max(0, Math.trunc(digits));
    const sign = this.#n < 0n ? "-" : "";
    const absN = this.#n < 0n ? -this.#n : this.#n;
    let intPart = absN / this.#d;
    const remainder = absN % this.#d;
    const scale = 10n ** BigInt(places);
    let frac = (remainder * scale) / this.#d;
    const leftover = (remainder * scale) % this.#d;
    if (2n * leftover >= this.#d) {
      frac += 1n;
      if (frac === scale) {
        frac = 0n;
        intPart += 1n;
      }
    }
    if (places === 0) return `${sign}${intPart}`;
    return `${sign}${intPart}.${frac.toString().padStart(places, "0")}`;
  }

  toString(): string {
    return this.toFractionString();
  }

  toJSON(): string {
    return this.toFractionString();
  }
}

export const rational = (
  n: number | bigint,
  d: number | bigint = 1,
): Rational => Rational.of(n, d);

/** Return the larger of two JSON score values as a canonical fraction string. */
export const maxRationalString = (a: unknown, b: unknown): string => {
  const left = Rational.fromJSON(a) ?? Rational.zero();
  const right = Rational.fromJSON(b) ?? Rational.zero();
  return left.max(right).toFractionString();
};
