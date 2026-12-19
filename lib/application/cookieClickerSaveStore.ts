import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const COOKIE_CLICKER_SAVE_PATH = "./var/cookieclicker.txt";

export const createCookieClickerSaveStore = (
  path: string = COOKIE_CLICKER_SAVE_PATH,
) => ({
  save(text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  },
});
