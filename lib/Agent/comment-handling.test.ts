import { afterEach, describe, expect, jest, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentComment } from "automated-gameplay-transmitter";
import {
  type RecordedComment,
  sanitizeProgramKey,
} from "../domain/comments/CommentRecorder";
import { summarizeSupportAnnouncements } from "../domain/comments/SupportAnnouncement";
import {
  CRUISE_QUOTE_START_COMMENT,
  CRUISE_WELCOME_SPEECHES,
  STREAM_END_ONE_MINUTE_COMMENT,
  STREAM_END_SPEECHES,
} from "../domain/comments/SystemSpeechScripts";
import { MakaMujo, type TalkModel, type TTS } from ".";
import { AgentSession } from "./AgentSession";

const programUrl = "https://live.example/watch/lv-app-svc-test";
const jsonlPath = join(
  "var",
  "comments",
  `${sanitizeProgramKey(programUrl)}.jsonl`,
);

afterEach(() => {
  if (existsSync(jsonlPath)) {
    rmSync(jsonlPath, { force: true });
  }
});

function createAgent() {
  const talkModel: TalkModel = {
    generate: () => "generated",
    learn: () => {},
    unlearn: () => {},
    toJSON: () => "{}",
  };
  const speech = {
    speech: jest.fn(async () => {}),
  };
  const agent = new MakaMujo(talkModel, speech as unknown as TTS);
  return { agent, talkModel, speech };
}

function openProgram(agent: MakaMujo): void {
  agent.applyProgramInfo({
    programId: "lv-app-svc-test",
    title: "test",
    url: programUrl,
    startTime: 1,
    isLive: true,
    status: "ON_AIR",
    providerId: "p",
  });
}

function comment(data: Record<string, unknown>): AgentComment {
  return { data } as AgentComment;
}

async function flushRecord(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("MakaMujo comment recording", () => {
  test("writes JSONL when currentProgramUrl is set", async () => {
    const { agent } = createAgent();
    openProgram(agent);

    agent.listen([
      comment({
        comment: "  匿名です  ",
        no: 7,
        anonymity: true,
        name: "ignored",
        hasGift: false,
      }),
    ]);
    await flushRecord();

    expect(existsSync(jsonlPath)).toBe(true);
    const entry = JSON.parse(
      readFileSync(jsonlPath, "utf8").trim(),
    ) as RecordedComment;
    expect(entry.who).toBe("anonymous");
    expect(entry.comment).toBe("匿名です");
    expect(entry.no).toBe(7);
    expect(typeof entry.at).toBe("string");
  });

  test("does not write when currentProgramUrl is missing", async () => {
    const { agent } = createAgent();

    agent.listen([
      comment({
        comment: "no program",
        no: 1,
        anonymity: false,
        hasGift: false,
      }),
    ]);
    await flushRecord();

    expect(existsSync(jsonlPath)).toBe(false);
  });

  test("does not write system comments", async () => {
    const { agent } = createAgent();
    openProgram(agent);

    agent.listen([
      comment({
        comment: "system",
        anonymity: false,
        name: "生放送クルーズ",
        userId: "onecomme.system",
        hasGift: false,
      }),
    ]);
    await flushRecord();

    expect(existsSync(jsonlPath)).toBe(false);
  });

  test("records named user under display name", async () => {
    const { agent } = createAgent();
    openProgram(agent);

    agent.listen([
      comment({
        comment: "こんにちは",
        no: 2,
        anonymity: false,
        name: "太郎",
        userId: "uid-1",
        hasGift: false,
      }),
    ]);
    await flushRecord();

    const entry = JSON.parse(
      readFileSync(jsonlPath, "utf8").trim(),
    ) as RecordedComment;
    expect(entry.who).toBe("太郎");
    expect(entry.comment).toBe("こんにちは");
  });
});

describe("MakaMujo system speech paths", () => {
  test("speaks cruise welcome on cruise quote start", async () => {
    const { agent, speech } = createAgent();

    agent.listen([
      comment({
        comment: CRUISE_QUOTE_START_COMMENT,
        userId: "onecomme.system",
        name: "system",
        anonymity: false,
        hasGift: false,
      }),
    ]);
    await flushRecord();

    expect(speech.speech).toHaveBeenCalledTimes(CRUISE_WELCOME_SPEECHES.length);
    for (const text of CRUISE_WELCOME_SPEECHES) {
      expect(speech.speech).toHaveBeenCalledWith(text, expect.anything());
    }
  });

  test("speaks ad thanks with extracted name", async () => {
    const { agent, speech } = createAgent();
    const adComment = "【広告】スポンサーAさんが広告しました";

    agent.listen([
      comment({
        comment: adComment,
        userId: "onecomme.system",
        anonymity: false,
        hasGift: false,
      }),
    ]);
    await flushRecord();

    expect(speech.speech).toHaveBeenCalledWith(
      "スポンサーAさん、広告ありがとうございます！",
      expect.anything(),
    );
  });

  test("speaks stream end speeches one minute before end", async () => {
    const { agent, speech } = createAgent();

    agent.listen([
      comment({
        comment: STREAM_END_ONE_MINUTE_COMMENT,
        userId: "onecomme.system",
        anonymity: false,
        hasGift: false,
      }),
    ]);
    await flushRecord();

    expect(speech.speech).toHaveBeenCalledTimes(STREAM_END_SPEECHES.length);
    for (const text of STREAM_END_SPEECHES) {
      expect(speech.speech).toHaveBeenCalledWith(text, expect.anything());
    }
  });

  test("speaks gift thanks for named and anonymous gifts", async () => {
    const { agent, speech } = createAgent();

    agent.listen([
      comment({
        comment: "gift",
        no: 10,
        anonymity: false,
        hasGift: true,
        origin: {
          message: { gift: { advertiserName: "ギフト主" } },
        },
      }),
      comment({
        comment: "anon gift",
        no: 11,
        anonymity: true,
        hasGift: true,
        origin: {
          message: { gift: { advertiserName: "ignored" } },
        },
      }),
    ]);
    await flushRecord();

    expect(speech.speech).toHaveBeenCalledWith(
      "ギフト主さん、ギフトありがとうございます！",
      expect.anything(),
    );
    expect(speech.speech).toHaveBeenCalledWith(
      "ギフトありがとうございます！",
      expect.anything(),
    );
  });

  test("records recent ad and gift support for the screen without anonymous names", async () => {
    const { agent, speech } = createAgent();

    agent.listen([
      comment({
        comment: "【広告】スポンサーAさんが広告しました",
        userId: "onecomme.system",
        anonymity: false,
        hasGift: false,
      }),
      comment({
        comment: "anon gift",
        no: 12,
        anonymity: true,
        hasGift: true,
        origin: {
          message: { gift: { advertiserName: "保存しない名前" } },
        },
      }),
    ]);
    await flushRecord();

    expect(agent.supportAnnouncements.map((item) => item.kind)).toEqual([
      "gift",
      "ad",
    ]);
    const [giftAnnouncement, adAnnouncement] = agent.supportAnnouncements;
    expect(adAnnouncement?.supporterLabel).toBe("スポンサーAさん");
    expect(giftAnnouncement?.anonymous).toBe(true);
    expect(giftAnnouncement?.supporterLabel).toBe("匿名");
    expect("name" in (giftAnnouncement ?? {})).toBe(false);
    expect(JSON.stringify(agent.supportAnnouncements)).not.toContain(
      "保存しない名前",
    );
    expect(speech.speech).toHaveBeenCalledWith(
      "スポンサーAさん、広告ありがとうございます！",
      expect.anything(),
    );
    expect(speech.speech).toHaveBeenCalledWith(
      "ギフトありがとうございます！",
      expect.anything(),
    );
  });

  test("groups repeated support from the same named advertiser for the screen while keeping each speech", async () => {
    const { agent, speech } = createAgent();
    const adComment = "【広告】スポンサーAさんが広告しました";

    agent.listen([
      comment({
        comment: adComment,
        userId: "onecomme.system",
        anonymity: false,
        hasGift: false,
      }),
      comment({
        comment: adComment,
        userId: "onecomme.system",
        anonymity: false,
        hasGift: false,
      }),
    ]);
    await flushRecord();

    expect(speech.speech).toHaveBeenCalledTimes(2);
    expect(speech.speech).toHaveBeenNthCalledWith(
      1,
      "スポンサーAさん、広告ありがとうございます！",
      expect.anything(),
    );
    expect(speech.speech).toHaveBeenNthCalledWith(
      2,
      "スポンサーAさん、広告ありがとうございます！",
      expect.anything(),
    );

    const summaries = summarizeSupportAnnouncements(agent.supportAnnouncements);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      kind: "ad",
      supporterLabel: "スポンサーAさん",
      count: 2,
    });
  });

  test("records a named gift parsed from the comment text", async () => {
    const { agent, speech } = createAgent();

    agent.listen([
      comment({
        comment:
          "【ギフト貢献1位】RUGGERさんがギフト『お祭り提灯ガチャ子（10pt）』を贈りました",
        no: 13,
        anonymity: false,
        hasGift: true,
      }),
    ]);
    await flushRecord();

    const [giftAnnouncement] = agent.supportAnnouncements;
    expect(giftAnnouncement?.kind).toBe("gift");
    expect(giftAnnouncement?.anonymous).toBe(false);
    expect(giftAnnouncement?.supporterLabel).toBe("RUGGERさん");
    expect(giftAnnouncement?.giftName).toBe("お祭り提灯ガチャ子（10pt）");
    expect(giftAnnouncement?.speech).toBe(
      "RUGGERさん、ギフトありがとうございます！",
    );
    expect(speech.speech).toHaveBeenCalledWith(
      "RUGGERさん、ギフトありがとうございます！",
      expect.anything(),
    );
  });

  test("keeps a gift anonymous even when the comment text shows a name", async () => {
    const { agent } = createAgent();

    agent.listen([
      comment({
        comment:
          "【ギフト貢献1位】花子さんがギフト「ハート（100pt）」を贈りました",
        no: 14,
        anonymity: true,
        hasGift: true,
      }),
    ]);
    await flushRecord();

    const [giftAnnouncement] = agent.supportAnnouncements;
    expect(giftAnnouncement?.anonymous).toBe(true);
    expect(giftAnnouncement?.supporterLabel).toBe("匿名");
    expect("name" in (giftAnnouncement ?? {})).toBe(false);
    expect("giftName" in (giftAnnouncement ?? {})).toBe(false);
    expect(JSON.stringify(agent.supportAnnouncements)).not.toContain("花子");
  });

  test("does not treat a normal viewer comment mentioning system text as system", async () => {
    const { agent, speech } = createAgent();

    agent.listen([
      comment({
        comment: "終了1分前だね",
        no: 20,
        anonymity: false,
        hasGift: false,
      }),
      comment({
        comment: "生放送クルーズの引用を開始しますって言ってた",
        no: 21,
        anonymity: false,
        hasGift: false,
      }),
    ]);
    await flushRecord();

    // No cruise/end system speeches should fire; normal comments are not system-handled.
    const calledTexts = speech.speech.mock.calls.map((c: unknown[]) => c[0]);
    for (const text of [...CRUISE_WELCOME_SPEECHES, ...STREAM_END_SPEECHES]) {
      expect(calledTexts).not.toContain(text);
    }
  });
});

describe("AgentSession defaults", () => {
  test("initializes comment tracking and n-gram fields", () => {
    const session = new AgentSession();

    expect(session.currentProgramUrl).toBeUndefined();
    expect(session.currentProgramLatestCommentNo).toBe(0);
    expect(session.hasPromptedCommentForViewerIncrease).toBe(false);
    expect(typeof session.currentNGramSize).toBe("number");
    expect(typeof session.currentNGramSizeRaw).toBe("number");
    expect(session.lastCommentAt).toBeUndefined();
    expect(session.streamState).toBeUndefined();
  });

  test("derives 2-gram from comment no 198 (raw 2.59)", async () => {
    const { agent } = createAgent();

    agent.listen([comment({ comment: "198番目", no: 198, anonymity: false })]);

    expect(agent.currentNGramSizeRaw).toBeCloseTo(2.593330380523062);
    expect(agent.currentNGramSize).toBe(2);
  });
});
