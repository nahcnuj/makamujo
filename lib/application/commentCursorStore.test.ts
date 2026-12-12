import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_COMMENT_CURSOR } from "../domain/comments/watchPageComments";
import {
  COMMENT_CURSOR_BASENAME,
  loadCommentCursor,
  saveCommentCursor,
} from "./commentCursorStore";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "comment-cursor-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("commentCursorStore", () => {
  it("names the persisted cursor", () => {
    expect(COMMENT_CURSOR_BASENAME).toBe("comment-cursor.json");
  });

  it("starts fresh when the cursor file is missing", () => {
    expect(loadCommentCursor(join(dir, "missing.json"))).toEqual(
      EMPTY_COMMENT_CURSOR,
    );
  });

  it("creates the parent directory and round-trips the cursor", () => {
    const path = join(dir, "nested", "var", COMMENT_CURSOR_BASENAME);
    const cursor = {
      programId: "lv123",
      latestCommentNo: 42,
      recentCommentIds: ["a", "b"],
    };

    saveCommentCursor(path, cursor);

    expect(loadCommentCursor(path)).toEqual(cursor);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(cursor);
  });

  it("leaves no temporary file behind after an atomic save", () => {
    const path = join(dir, COMMENT_CURSOR_BASENAME);
    saveCommentCursor(path, {
      programId: "lv1",
      latestCommentNo: 1,
      recentCommentIds: [],
    });

    expect(readdirSync(dir)).toEqual([COMMENT_CURSOR_BASENAME]);
  });

  it("overwrites the previous cursor", () => {
    const path = join(dir, COMMENT_CURSOR_BASENAME);
    saveCommentCursor(path, {
      programId: "lv1",
      latestCommentNo: 1,
      recentCommentIds: ["a"],
    });
    saveCommentCursor(path, {
      programId: "lv2",
      latestCommentNo: 9,
      recentCommentIds: ["b"],
    });

    expect(loadCommentCursor(path)).toEqual({
      programId: "lv2",
      latestCommentNo: 9,
      recentCommentIds: ["b"],
    });
  });

  it("starts fresh when the file is corrupt", () => {
    const path = join(dir, COMMENT_CURSOR_BASENAME);
    writeFileSync(path, "{ not json", "utf8");
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    try {
      expect(loadCommentCursor(path)).toEqual(EMPTY_COMMENT_CURSOR);
    } finally {
      warn.mockRestore();
    }
  });

  it("clamps a malformed cursor instead of replaying the backlog", () => {
    const path = join(dir, COMMENT_CURSOR_BASENAME);
    writeFileSync(
      path,
      JSON.stringify({ programId: 5, latestCommentNo: -1 }),
      "utf8",
    );

    expect(loadCommentCursor(path)).toEqual(EMPTY_COMMENT_CURSOR);
  });
});
