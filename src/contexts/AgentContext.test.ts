import { describe, expect, it, mock } from "bun:test";
import type { AgentState } from "../../lib/Agent/State";
import {
  setStreamStateFromMetaApiResponse,
  updateSpeechStateFromSpeechApiResponse,
} from "./AgentContext";
import { updateSpeechState } from "./speechState";

describe("updateSpeechState", () => {
  describe("silent", () => {
    it("calls setSilent(false) when response has no silent field", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState({}, [], setSpeechLines, setSilent);
      expect(setSilent).toHaveBeenCalledWith(false);
    });

    it("calls setSilent(false) when API returns silent:false", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState({ silent: false }, [], setSpeechLines, setSilent);
      expect(setSilent).toHaveBeenCalledWith(false);
    });

    it("calls setSilent(true) when API returns silent:true", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState({ silent: true }, [], setSpeechLines, setSilent);
      expect(setSilent).toHaveBeenCalledWith(true);
    });

    it("calls setSilent(false) after previously being true", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState({ silent: true }, [], setSpeechLines, setSilent);
      expect(setSilent).toHaveBeenLastCalledWith(true);
      updateSpeechState({ silent: false }, [], setSpeechLines, setSilent);
      expect(setSilent).toHaveBeenLastCalledWith(false);
    });
  });

  describe("speech", () => {
    it("starts a new line list when API returns a non-empty string", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState({ speech: "hello" }, [], setSpeechLines, setSilent);
      expect(setSpeechLines).toHaveBeenCalledWith(["hello"]);
    });

    it("normalizes speech objects with a text field", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: { text: "こんにちは" } },
        [],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith(["こんにちは"]);
    });

    it("normalizes speech objects with a speech field", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: { speech: "こんばんは" } },
        [],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith(["こんばんは"]);
    });

    it("clears lines when API returns an empty string", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "" },
        ["old text"],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith([]);
    });

    it("does not call setSpeechLines when API response has no speech field", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState({}, ["old text"], setSpeechLines, setSilent);
      expect(setSpeechLines).not.toHaveBeenCalled();
    });

    it("clears lines when agent is silent", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "", silent: true },
        ["last spoken"],
        setSpeechLines,
        setSilent,
      );
      expect(setSilent).toHaveBeenCalledWith(true);
      expect(setSpeechLines).toHaveBeenCalledWith([]);
    });

    it("appends when previous line does not end with 。", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "に行った。", silent: false },
        ["今日は公園"],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith(["今日は公園", "に行った。"]);
      expect(setSilent).toHaveBeenCalledWith(false);
    });

    it("keeps only the last 2 lines on continuation", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "三行目" },
        ["一行目", "二行目"],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith(["二行目", "三行目"]);
    });

    it("replaces when previous line ends with 。", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "次の話題です。" },
        ["昨日の話。"],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith(["次の話題です。"]);
    });

    it("replaces on ありがとうございます！ interrupt", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "太郎さん、広告ありがとうございます！" },
        ["今日は公園"],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith([
        "太郎さん、広告ありがとうございます！",
      ]);
    });

    it("replaces after ありがとうございます！ as topic end", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "次の話題" },
        ["太郎さん、広告ありがとうございます！"],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).toHaveBeenCalledWith(["次の話題"]);
    });

    it("does not update when speech text is unchanged", () => {
      const setSpeechLines = mock((_: string[]) => {});
      const setSilent = mock((_: boolean) => {});
      updateSpeechState(
        { speech: "同じ" },
        ["同じ"],
        setSpeechLines,
        setSilent,
      );
      expect(setSpeechLines).not.toHaveBeenCalled();
    });
  });
});

describe("updateSpeechStateFromSpeechApiResponse", () => {
  it("does not update state when res is null (fetch error)", () => {
    const setSpeechLines = mock((_: string[]) => {});
    const setSilent = mock((_: boolean) => {});
    updateSpeechStateFromSpeechApiResponse(
      null,
      ["currently displayed text"],
      setSpeechLines,
      setSilent,
    );
    expect(setSpeechLines).not.toHaveBeenCalled();
    expect(setSilent).not.toHaveBeenCalled();
  });

  it("updates speech state when res is a valid response", () => {
    const setSpeechLines = mock((_: string[]) => {});
    const setSilent = mock((_: boolean) => {});
    updateSpeechStateFromSpeechApiResponse(
      { speech: "new speech", silent: false },
      [],
      setSpeechLines,
      setSilent,
    );
    expect(setSpeechLines).toHaveBeenCalledWith(["new speech"]);
    expect(setSilent).toHaveBeenCalledWith(false);
  });
});

describe("setStreamStateFromMetaApiResponse", () => {
  it("does not update state when res is null (fetch error)", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    setStreamStateFromMetaApiResponse(
      null,
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
    );
    expect(setStreamState).not.toHaveBeenCalled();
    expect(setCommentCount).not.toHaveBeenCalled();
    expect(setPreviousStreamCommentCount).not.toHaveBeenCalled();
  });

  it("updates stream state when res contains niconama", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    const niconama: AgentState = {
      type: "live",
      meta: { title: "test", url: "https://example.com", start: 0 },
    };
    setStreamStateFromMetaApiResponse(
      { niconama },
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
    );
    expect(setStreamState).toHaveBeenCalledWith(niconama);
    expect(setCommentCount).toHaveBeenCalledWith(undefined);
    expect(setPreviousStreamCommentCount).toHaveBeenCalledWith(undefined);
  });

  it("updates stream state to undefined when niconama is absent in res", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    setStreamStateFromMetaApiResponse(
      {},
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
    );
    expect(setStreamState).toHaveBeenCalledWith(undefined);
    expect(setCommentCount).toHaveBeenCalledWith(undefined);
    expect(setPreviousStreamCommentCount).toHaveBeenCalledWith(undefined);
  });

  it("carries top-level comment counts for the voltage gauge", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    setStreamStateFromMetaApiResponse(
      { commentCount: 4321, previousStreamCommentCount: 89 },
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
    );
    expect(setStreamState).toHaveBeenCalledWith(undefined);
    expect(setCommentCount).toHaveBeenCalledWith(4321);
    expect(setPreviousStreamCommentCount).toHaveBeenCalledWith(89);
  });

  it("updates recent support announcements from the payload", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    const setSupportAnnouncements = mock((_: unknown[]) => {});
    const supportAnnouncements = [
      {
        id: "support-1",
        kind: "gift" as const,
        kindLabel: "ギフト",
        supporterLabel: "匿名",
        anonymous: true,
        speech: "ギフトありがとうございます！",
        at: 1,
      },
    ];

    setStreamStateFromMetaApiResponse(
      { supportAnnouncements },
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
      undefined,
      setSupportAnnouncements,
    );

    expect(setSupportAnnouncements).toHaveBeenCalledWith(supportAnnouncements);
  });

  it("clears support announcements when the payload omits them", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    const setSupportAnnouncements = mock((_: unknown[]) => {});

    setStreamStateFromMetaApiResponse(
      {},
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
      undefined,
      setSupportAnnouncements,
    );

    expect(setSupportAnnouncements).toHaveBeenCalledWith([]);
  });

  it("updates program operation announcement from the payload", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    const setProgramOperation = mock((_: unknown) => {});
    const announcement = {
      id: "yearly-test:1-running-10000",
      programId: "yearly-test:1",
      title: "流行語大賞",
      phase: "running" as const,
      headline: "「流行語大賞」開催中！",
      speech: "ただいまから「流行語大賞」を始めます。",
      at: 10_000,
    };

    setStreamStateFromMetaApiResponse(
      { programOperation: announcement },
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
      undefined,
      undefined,
      setProgramOperation,
    );

    expect(setProgramOperation).toHaveBeenCalledWith(announcement);
  });

  it("clears program operation announcement when the payload omits it", () => {
    const setStreamState = mock((_: AgentState | undefined) => {});
    const setCommentCount = mock((_: number | undefined) => {});
    const setPreviousStreamCommentCount = mock((_: number | undefined) => {});
    const setProgramOperation = mock((_: unknown) => {});

    setStreamStateFromMetaApiResponse(
      {},
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
      undefined,
      undefined,
      setProgramOperation,
    );

    expect(setProgramOperation).toHaveBeenCalledWith(undefined);
  });
});
