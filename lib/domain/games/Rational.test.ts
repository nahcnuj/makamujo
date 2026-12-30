import { describe, expect, it } from "bun:test";
import { maxRationalString, Rational, rational } from "./Rational";

describe("Rational", () => {
  it("normalizes signs and reduces fractions", () => {
    expect(rational(2, 4).toFractionString()).toBe("1/2");
    expect(rational(-2, 4).toFractionString()).toBe("-1/2");
    expect(rational(2, -4).toFractionString()).toBe("-1/2");
    expect(rational(-2, -4).toFractionString()).toBe("1/2");
    expect(rational(0, 5).toFractionString()).toBe("0");
    expect(rational(6, 3).toFractionString()).toBe("2");
    expect(rational(0n, 1n).isZero()).toBe(true);
  });

  it("compares and adds exact fractions", () => {
    expect(rational(1, 2).add(rational(1, 3)).toFractionString()).toBe("5/6");
    expect(rational(1, 2).compare(rational(2, 3))).toBe(-1);
    expect(rational(2, 3).compare(rational(4, 6))).toBe(0);
    expect(rational(3, 4).compare(rational(2, 3))).toBe(1);
    expect(rational(-1, 3).isNegative()).toBe(true);
    expect(rational(5, 2).isInteger()).toBe(false);
    expect(rational(4, 2).isInteger()).toBe(true);
  });

  it("parses fractions, decimals and comma-separated integers", () => {
    expect(Rational.parse("1/3")?.toFractionString()).toBe("1/3");
    expect(Rational.parse("-4")?.toFractionString()).toBe("-4");
    expect(Rational.parse("1,234")?.toFractionString()).toBe("1234");
    expect(Rational.parse("0.33")?.toFractionString()).toBe("33/100");
    expect(Rational.parse("-0.25")?.toFractionString()).toBe("-1/4");
    expect(Rational.parse("3 / 4")?.toFractionString()).toBe("3/4");
    expect(Rational.parse("1/0")).toBeUndefined();
    expect(Rational.parse("abc")).toBeUndefined();
    expect(Rational.parse("")).toBeUndefined();
  });

  it("restores JSON values including legacy integer numbers", () => {
    expect(Rational.fromJSON("5/6")?.toFractionString()).toBe("5/6");
    expect(Rational.fromJSON(42)?.toFractionString()).toBe("42");
    expect(Rational.fromJSON(1.5)?.toFractionString()).toBe("3/2");
    expect(Rational.fromJSON(rational(1, 3))?.toFractionString()).toBe("1/3");
    expect(Rational.fromJSON(Number.NaN)).toBeUndefined();
    expect(Rational.fromJSON(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(Rational.fromJSON(null)).toBeUndefined();
    expect(JSON.stringify(rational(1, 3))).toBe('"1/3"');
  });

  it("formats exact decimals with half-up rounding", () => {
    expect(rational(1, 3).toDecimalFixed()).toBe("0.33");
    expect(rational(2, 3).toDecimalFixed()).toBe("0.67");
    expect(rational(-1, 3).toDecimalFixed()).toBe("-0.33");
    expect(rational(5, 2).toDecimalFixed()).toBe("2.50");
    expect(rational(1, 8).toDecimalFixed(4)).toBe("0.1250");
    expect(rational(999, 1000).toDecimalFixed(2)).toBe("1.00");
    expect(rational(1, 3).toDecimalFixed(0)).toBe("0");
    expect(rational(-5, 2).toDecimalFixed(0)).toBe("-3");
  });

  it("picks the larger JSON score without floating-point rounding", () => {
    expect(maxRationalString("1/3", "0")).toBe("1/3");
    expect(maxRationalString("2/3", "0.66")).toBe("2/3");
    expect(maxRationalString(10, "5/6")).toBe("10");
    expect(maxRationalString("bad", 7)).toBe("7");
  });
});
