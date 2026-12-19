import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  emptyStoredHighscores,
  parseStoredHighscores,
  type StoredHighscores,
  serializeStoredHighscores,
} from "../domain/games/VigilantFiestaRecords";

export const VIGILANT_FIESTA_HIGHSCORE_PATH =
  "./var/vigilant-fiesta-highscore.json";

export const createVigilantFiestaHighscoreStore = (
  path: string = VIGILANT_FIESTA_HIGHSCORE_PATH,
) => ({
  load(): StoredHighscores {
    try {
      if (!existsSync(path)) {
        return emptyStoredHighscores();
      }
      return parseStoredHighscores(readFileSync(path, "utf-8"));
    } catch {
      return emptyStoredHighscores();
    }
  },
  save(stored: StoredHighscores, slotKey: string | undefined): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, serializeStoredHighscores(stored, slotKey));
  },
});
