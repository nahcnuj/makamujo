import { readFileSync } from "node:fs";
import { extname, normalize, resolve } from "node:path";

/**
 * Frozen offline copy of the vigilant-fiesta program page (external ad and
 * analytics scripts removed) used by VRT and browser tests instead of the live
 * site, so game-site updates and third-party scripts cannot destabilize tests.
 */
export const VIGILANT_FIESTA_PROGRAM_MOCK_ROOT = resolve(
  import.meta.dir,
  "vigilant-fiesta-program-mock",
);
export const VIGILANT_FIESTA_PROGRAM_MOCK_PATH = "/vigilant-fiesta/" as const;

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

export const resolveVigilantFiestaProgramMockFile = (
  pathname: string,
): string => {
  const relative = pathname.startsWith(VIGILANT_FIESTA_PROGRAM_MOCK_PATH)
    ? pathname.slice(VIGILANT_FIESTA_PROGRAM_MOCK_PATH.length)
    : pathname.replace(/^\/+/, "");
  const sanitized = normalize(relative || "index.html").replace(
    /^(\.\.[/\\])+/,
    "",
  );
  return resolve(
    VIGILANT_FIESTA_PROGRAM_MOCK_ROOT,
    "vigilant-fiesta",
    sanitized === "." ? "index.html" : sanitized,
  );
};

/** Serves the frozen program page over loopback under /vigilant-fiesta/. */
export const startVigilantFiestaProgramMockServer = async (): Promise<{
  url: string;
  close: () => Promise<void>;
}> => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const file = resolveVigilantFiestaProgramMockFile(
        new URL(request.url).pathname,
      );
      if (!file.startsWith(`${VIGILANT_FIESTA_PROGRAM_MOCK_ROOT}/`)) {
        return new Response("Forbidden", { status: 403 });
      }
      let content: Buffer;
      try {
        content = readFileSync(file);
      } catch {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(new Uint8Array(content), {
        headers: {
          "content-type":
            MIME_TYPES[extname(file)] ?? "application/octet-stream",
        },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}${VIGILANT_FIESTA_PROGRAM_MOCK_PATH}`,
    close: () => server.stop(true),
  };
};
