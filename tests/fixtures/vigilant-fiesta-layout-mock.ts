import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Local mock of the vigilant-fiesta #160 program page used by layout tests. */
export const VIGILANT_FIESTA_LAYOUT_MOCK_PATH = resolve(
  import.meta.dir,
  "vigilant-fiesta-layout-mock.html",
);

export const readVigilantFiestaLayoutMockHtml = (): string =>
  readFileSync(VIGILANT_FIESTA_LAYOUT_MOCK_PATH, "utf-8");

/** Serves the mock over loopback so browser tests never hit the live site. */
export const startVigilantFiestaLayoutMockServer = async (): Promise<{
  url: string;
  close: () => Promise<void>;
}> => {
  const html = readVigilantFiestaLayoutMockHtml();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  });
  return {
    url: `http://127.0.0.1:${server.port}/`,
    close: () => server.stop(true),
  };
};
