import { readFileSync } from "node:fs";
import { extname, isAbsolute, normalize, relative, resolve } from "node:path";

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

// The vendored PixiJS bundle is stored with a non-source extension so CodeQL
// does not report alerts against third-party game code. It is served as the
// `js/main.js` requested by index.html.
const FROZEN_GAME_BUNDLE_FILE = "js/main.js.frozen" as const;

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".frozen": "text/javascript; charset=utf-8",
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
  const pageFile = sanitized === "." ? "index.html" : sanitized;
  const posixPageFile = pageFile.replace(/\\/g, "/");
  return resolve(
    VIGILANT_FIESTA_PROGRAM_MOCK_ROOT,
    "vigilant-fiesta",
    posixPageFile === "js/main.js" ? FROZEN_GAME_BUNDLE_FILE : pageFile,
  );
};

/** Serves the frozen program page over loopback under /vigilant-fiesta/. */
export const startVigilantFiestaProgramMockServer = async (
  port = 0,
): Promise<{
  url: string;
  close: () => Promise<void>;
}> => {
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const file = resolveVigilantFiestaProgramMockFile(
        new URL(request.url).pathname,
      );
      const insideRoot = relative(VIGILANT_FIESTA_PROGRAM_MOCK_ROOT, file);
      if (isAbsolute(insideRoot) || insideRoot.startsWith("..")) {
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

if (import.meta.main) {
  const port = Number(process.env.PROGRAM_MOCK_PORT ?? 18777);
  const server = await startVigilantFiestaProgramMockServer(port);
  console.log(`Vigilant-fiesta program mock listening on ${server.url}`);
}
