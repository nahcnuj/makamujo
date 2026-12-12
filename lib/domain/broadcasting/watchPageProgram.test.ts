import { describe, expect, it } from "bun:test";
import {
  normalizeProgramUrl,
  parseWatchPageProgram,
  type WatchPageProgram,
  watchPageProgramKey,
} from "./watchPageProgram";

const program = (
  overrides: Partial<WatchPageProgram> = {},
): WatchPageProgram => ({
  programId: "lv123",
  title: "タイトル",
  url: "https://live.nicovideo.jp/watch/lv123",
  startTime: 1_700_000_000,
  isLive: true,
  status: "ON_AIR",
  providerId: "14171889",
  ...overrides,
});

describe("parseWatchPageProgram", () => {
  it("reads the program the watch page embeds in data-props", () => {
    expect(
      parseWatchPageProgram({
        program: {
          nicoliveProgramId: "lv123",
          title: "タイトル",
          watchPageUrl: "https://live.nicovideo.jp/watch/lv123",
          beginTime: 1_700_000_000,
          status: "ON_AIR",
          supplier: { programProviderId: "14171889" },
        },
      }),
    ).toEqual(program());
  });

  it("falls back to the alternate id / url fields", () => {
    expect(
      parseWatchPageProgram({
        program: {
          id: "lv456",
          watchUrl: "https://live.nicovideo.jp/watch/lv456",
          openTime: 1_500,
          status: "ON_AIR",
          supplier: { id: "99" },
        },
      }),
    ).toEqual({
      programId: "lv456",
      title: "",
      url: "https://live.nicovideo.jp/watch/lv456",
      startTime: 1_500,
      isLive: true,
      status: "ON_AIR",
      providerId: "99",
    });
  });

  it("prefers beginTime over openTime", () => {
    expect(
      parseWatchPageProgram({
        program: {
          nicoliveProgramId: "lv1",
          beginTime: 2_000,
          openTime: 1_000,
        },
      })?.startTime,
    ).toBe(2_000);
  });

  it("reads an explicit non-ON_AIR status as not live and a missing status as unknown", () => {
    expect(
      parseWatchPageProgram({
        program: { nicoliveProgramId: "lv1", status: "ENDED" },
      })?.isLive,
    ).toBe(false);
    expect(
      parseWatchPageProgram({ program: { nicoliveProgramId: "lv1" } })?.isLive,
    ).toBeUndefined();
  });

  it("falls back to the url for the program id when the id is missing", () => {
    expect(
      parseWatchPageProgram({
        program: {
          watchPageUrl: "https://live.nicovideo.jp/watch/lv789",
          status: "ON_AIR",
        },
      })?.programId,
    ).toBe("https://live.nicovideo.jp/watch/lv789");
  });

  it("returns undefined when the page has no usable program", () => {
    expect(parseWatchPageProgram(undefined)).toBeUndefined();
    expect(parseWatchPageProgram(null)).toBeUndefined();
    expect(parseWatchPageProgram({})).toBeUndefined();
    expect(parseWatchPageProgram({ program: {} })).toBeUndefined();
    expect(
      parseWatchPageProgram({ program: { title: "no id or url" } }),
    ).toBeUndefined();
    expect(parseWatchPageProgram("broken")).toBeUndefined();
  });

  it("rejects a non-positive or non-finite start time", () => {
    expect(
      parseWatchPageProgram({
        program: { nicoliveProgramId: "lv1", beginTime: 0 },
      })?.startTime,
    ).toBeUndefined();
    expect(
      parseWatchPageProgram({
        program: { nicoliveProgramId: "lv1", beginTime: Number.NaN },
      })?.startTime,
    ).toBeUndefined();
    expect(
      parseWatchPageProgram({
        program: { nicoliveProgramId: "lv1", beginTime: 1_234.9 },
      })?.startTime,
    ).toBe(1_234);
  });
});

describe("watchPageProgramKey", () => {
  it("uses the program id when present", () => {
    expect(watchPageProgramKey(program())).toBe("lv123");
  });

  it("normalizes the url when the program id is empty", () => {
    expect(
      watchPageProgramKey(
        program({
          programId: "",
          url: "https://live.nicovideo.jp/watch/lv9?ref=top#comments",
        }),
      ),
    ).toBe("https://live.nicovideo.jp/watch/lv9");
  });

  it("returns the raw url when it cannot be parsed", () => {
    expect(
      watchPageProgramKey(program({ programId: "", url: "not a url" })),
    ).toBe("not a url");
  });
});

describe("normalizeProgramUrl", () => {
  it("drops the query, hash, and a trailing slash", () => {
    expect(
      normalizeProgramUrl("https://live.nicovideo.jp/watch/lv1/?ref=top#x"),
    ).toBe("https://live.nicovideo.jp/watch/lv1");
    expect(normalizeProgramUrl("https://live.nicovideo.jp/watch/lv1/")).toBe(
      "https://live.nicovideo.jp/watch/lv1",
    );
  });

  it("keeps the same key across reloads of the same program", () => {
    expect(normalizeProgramUrl("https://live.nicovideo.jp/watch/lv1")).toBe(
      normalizeProgramUrl("https://live.nicovideo.jp/watch/lv1?ref=push"),
    );
  });

  it("treats a missing url as empty", () => {
    expect(normalizeProgramUrl(undefined)).toBe("");
    expect(normalizeProgramUrl("")).toBe("");
  });

  it("returns the raw value when it cannot be parsed", () => {
    expect(normalizeProgramUrl("not a url")).toBe("not a url");
  });
});
