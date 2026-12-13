import { describe, expect, it } from "bun:test";
import {
  CRUISE_QUOTE_START_COMMENT,
  CRUISE_WELCOME_SPEECHES,
  extractAdName,
  formatAdThanks,
  formatGiftThanks,
  isAdCompletedComment,
  isCruiseQuoteStart,
  isStreamEndOneMinute,
  STREAM_END_ONE_MINUTE_COMMENT,
  STREAM_END_SPEECHES,
} from "./SystemSpeechScripts";

describe("SystemSpeechScripts", () => {
  it("matches cruise quote start despite trailing whitespace", () => {
    expect(isCruiseQuoteStart(CRUISE_QUOTE_START_COMMENT)).toBe(true);
    expect(isCruiseQuoteStart(` ${CRUISE_QUOTE_START_COMMENT}  `)).toBe(true);
  });

  it("does not misclassify a normal comment mentioning cruise quote text", () => {
    expect(
      isCruiseQuoteStart("生放送クルーズの引用を開始しますって言ってた"),
    ).toBe(false);
    expect(isCruiseQuoteStart("生放送クルーズ引用を開始したい")).toBe(false);
  });

  it("absorbs full-width digits and spaces in the end warning", () => {
    expect(isStreamEndOneMinute(STREAM_END_ONE_MINUTE_COMMENT)).toBe(true);
    expect(isStreamEndOneMinute("配信終了１分前です")).toBe(true);
    expect(isStreamEndOneMinute("配信終了 1 分前 です")).toBe(true);
  });

  it("does not misclassify a normal comment mentioning end warning", () => {
    expect(isStreamEndOneMinute("終了1分前だね")).toBe(false);
    expect(isStreamEndOneMinute("配信終了1分前ですか？")).toBe(false);
  });

  it("detects ad completed comments", () => {
    expect(isAdCompletedComment("【広告】太郎さんが広告しました")).toBe(true);
    expect(
      isAdCompletedComment("【広告貢献1位】太郎さんが10枠広告しました"),
    ).toBe(true);
    expect(
      isAdCompletedComment(
        "【ニコニ広告】太郎さんがニコニ広告をリクエストして広告が完了しました",
      ),
    ).toBe(true);
    expect(extractAdName("【広告】太郎さんが広告しました")).toBe("太郎");
    expect(formatAdThanks("太郎")).toBe("太郎さん、広告ありがとうございます！");
    expect(formatAdThanks("太郎", true)).toBe("広告ありがとうございます！");
    expect(formatAdThanks("   ")).toBe("広告ありがとうございます！");
  });

  it("does not misclassify normal comments as ad completed", () => {
    expect(isAdCompletedComment("広告見ました")).toBe(false);
    expect(isAdCompletedComment("広告ありがとうございます")).toBe(false);
    expect(isAdCompletedComment("広告完了したのすごい")).toBe(false);
  });

  it("formats gift thanks with anonymity branch", () => {
    expect(formatGiftThanks(undefined, true)).toBe(
      "ギフトありがとうございます！",
    );
    expect(formatGiftThanks("花子", false)).toBe(
      "花子さん、ギフトありがとうございます！",
    );
  });

  it("exposes fixed-length cruise and end scripts", () => {
    expect(CRUISE_WELCOME_SPEECHES).toHaveLength(4);
    expect(STREAM_END_SPEECHES).toHaveLength(4);
  });
});
