import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  type CommentCursor,
  EMPTY_COMMENT_CURSOR,
  parseCommentCursor,
} from "../domain/comments/watchPageComments";

export const COMMENT_CURSOR_BASENAME = "comment-cursor.json";

/** Read the persisted comment cursor, starting fresh when it is missing/corrupt. */
export const loadCommentCursor = (filePath: string): CommentCursor => {
  if (!existsSync(filePath)) {
    return { ...EMPTY_COMMENT_CURSOR };
  }
  try {
    return parseCommentCursor(JSON.parse(readFileSync(filePath, "utf8")));
  } catch (err) {
    console.warn(
      "[WARN] failed to read the comment cursor, starting fresh:",
      err instanceof Error ? err.message : String(err),
    );
    return { ...EMPTY_COMMENT_CURSOR };
  }
};

/**
 * Persist the cursor with an atomic replace (write a sibling temp file, then
 * rename over the target). The server is restarted by cron every few minutes;
 * a half-written cursor would make the next process replay or skip comments.
 */
export const saveCommentCursor = (
  filePath: string,
  cursor: CommentCursor,
): void => {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(cursor, null, 2)}\n`, "utf8");
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file may never have been created; cleanup is best-effort.
    }
    console.warn(
      "[WARN] failed to persist the comment cursor:",
      err instanceof Error ? err.message : String(err),
    );
  }
};
