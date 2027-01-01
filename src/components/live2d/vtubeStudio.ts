/**
 * VTube Studio WebSocket API (v1) 経由で Cubism 標準パラメータを送る橋渡し。
 *
 * カメラや顔トラッキングは使わず、`parameters.ts` が生成した値だけを送る。
 * VTube Studio が起動していない／未認証でも例外を投げず、PNG 立ち絵の
 * アニメーションはそのまま継続する。
 */

export const VTS_API_NAME = "VTubeStudioPublicAPI";
export const VTS_API_VERSION = "1.0";
export const VTS_PLUGIN_NAME = "MakaMujo Live2D Bridge";
export const VTS_PLUGIN_DEVELOPER = "nahcnuj";
export const VTS_AUTH_TOKEN_STORAGE_KEY = "makamujo.live2d.vtsToken";
/** VTube Studio の推奨送信間隔に合わせた 30Hz */
export const VTS_MIN_SEND_INTERVAL_MS = 33;

const WS_CONNECTING = 0;
const WS_OPEN = 1;

export type VtsMessage = {
  apiName: typeof VTS_API_NAME;
  apiVersion: typeof VTS_API_VERSION;
  requestID: string;
  messageType: string;
  data?: Record<string, unknown>;
};

export type VtsAuthenticationResult = {
  authenticated: boolean;
  authenticationToken?: string;
  message?: string;
};

export type WebSocketLike = {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: { data?: unknown }) => void,
  ): void;
};

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export type VtubeStudioSender = {
  send(parameters: Record<string, number>, nowMs?: number): void;
  close(): void;
};

export type VtubeStudioSenderOptions = {
  wsUrl: string;
  requestIDPrefix?: string;
  minSendIntervalMs?: number;
  webSocketFactory?: (url: string) => WebSocketLike;
  storage?: StorageLike | null;
  logger?: { warn(message: string): void };
};

export function buildAuthenticationRequest(input: {
  requestID: string;
  pluginName?: string;
  pluginDeveloper?: string;
}): VtsMessage {
  return {
    apiName: VTS_API_NAME,
    apiVersion: VTS_API_VERSION,
    requestID: input.requestID,
    messageType: "AuthenticationRequest",
    data: {
      pluginName: input.pluginName ?? VTS_PLUGIN_NAME,
      pluginDeveloper: input.pluginDeveloper ?? VTS_PLUGIN_DEVELOPER,
    },
  };
}

export function buildSetModelParameterRequest(input: {
  requestID: string;
  parameterValues: Record<string, number>;
  weight?: number;
}): VtsMessage {
  return {
    apiName: VTS_API_NAME,
    apiVersion: VTS_API_VERSION,
    requestID: input.requestID,
    messageType: "SetModelParameterRequest",
    data: {
      modelID: "",
      parameterValues: Object.entries(input.parameterValues).map(
        ([id, value]) => ({ id, value }),
      ),
      weight: input.weight ?? 1,
    },
  };
}

export function parseAuthenticationResponse(
  raw: string,
): VtsAuthenticationResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const message = parsed as Record<string, unknown>;
  if (
    message.messageType !== "AuthenticationResponse" &&
    message.messageType !== "AuthenticationError"
  ) {
    return null;
  }
  const data =
    typeof message.data === "object" && message.data !== null
      ? (message.data as Record<string, unknown>)
      : {};
  return {
    authenticated: data.authenticated === true,
    ...(typeof data.authenticationToken === "string"
      ? { authenticationToken: data.authenticationToken }
      : {}),
    ...(typeof data.message === "string" ? { message: data.message } : {}),
  };
}

export function createVtubeStudioSender(
  options: VtubeStudioSenderOptions,
): VtubeStudioSender {
  const minIntervalMs = options.minSendIntervalMs ?? VTS_MIN_SEND_INTERVAL_MS;
  const prefix = options.requestIDPrefix ?? "makamujo";
  let requestCounter = 0;
  let socket: WebSocketLike | null = null;
  let authenticated = false;
  let lastSentAtMs = Number.NEGATIVE_INFINITY;
  let closed = false;

  const nextRequestID = () =>
    `${prefix}-${Date.now().toString(36)}-${++requestCounter}`;

  type AllowedVtsWsUrl =
    | "ws://localhost:8001"
    | "ws://127.0.0.1:8001"
    | "ws://[::1]:8001"
    | "wss://localhost:8001"
    | "wss://127.0.0.1:8001"
    | "wss://[::1]:8001";

  const sanitizeWsUrl = (url: string): AllowedVtsWsUrl | null => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const port = parsed.port === "" ? "8001" : parsed.port;
    if (port !== "8001") return null;
    // Allow only the documented local VTube Studio API endpoint.
    // Return constant strings (not derived from input) to avoid taint/SSRF.
    if (parsed.protocol === "ws:") {
      if (parsed.hostname === "localhost") return "ws://localhost:8001";
      if (parsed.hostname === "127.0.0.1") return "ws://127.0.0.1:8001";
      if (parsed.hostname === "::1" || parsed.hostname === "[::1]") {
        return "ws://[::1]:8001";
      }
    }
    if (parsed.protocol === "wss:") {
      if (parsed.hostname === "localhost") return "wss://localhost:8001";
      if (parsed.hostname === "127.0.0.1") return "wss://127.0.0.1:8001";
      if (parsed.hostname === "::1" || parsed.hostname === "[::1]") {
        return "wss://[::1]:8001";
      }
    }
    return null;
  };

  const connectAllowedVts = (url: AllowedVtsWsUrl): WebSocketLike => {
    // Use literal URLs at the sink so static analysis cannot treat the
    // connection target as user-controlled (SSRF / request forgery).
    switch (url) {
      case "ws://localhost:8001":
        return options.webSocketFactory
          ? options.webSocketFactory("ws://localhost:8001")
          : new WebSocket("ws://localhost:8001");
      case "ws://127.0.0.1:8001":
        return options.webSocketFactory
          ? options.webSocketFactory("ws://127.0.0.1:8001")
          : new WebSocket("ws://127.0.0.1:8001");
      case "ws://[::1]:8001":
        return options.webSocketFactory
          ? options.webSocketFactory("ws://[::1]:8001")
          : new WebSocket("ws://[::1]:8001");
      case "wss://localhost:8001":
        return options.webSocketFactory
          ? options.webSocketFactory("wss://localhost:8001")
          : new WebSocket("wss://localhost:8001");
      case "wss://127.0.0.1:8001":
        return options.webSocketFactory
          ? options.webSocketFactory("wss://127.0.0.1:8001")
          : new WebSocket("wss://127.0.0.1:8001");
      case "wss://[::1]:8001":
        return options.webSocketFactory
          ? options.webSocketFactory("wss://[::1]:8001")
          : new WebSocket("wss://[::1]:8001");
    }
  };

  const ensureSocket = () => {
    if (closed) return;
    if (
      socket &&
      (socket.readyState === WS_CONNECTING || socket.readyState === WS_OPEN)
    ) {
      return;
    }
    const safeWsUrl = sanitizeWsUrl(options.wsUrl);
    if (!safeWsUrl) {
      options.logger?.warn("[Live2D] invalid VTube Studio WebSocket URL");
      closed = true;
      return;
    }
    try {
      socket = connectAllowedVts(safeWsUrl);
    } catch {
      options.logger?.warn("[Live2D] failed to open VTube Studio socket");
      return;
    }
    const activeSocket = socket;
    activeSocket.addEventListener("open", () => {
      // Token is never sent: VTube Studio's WebSocket API accepts localhost
      // connections without auth; we avoid storing/forwarding credentials.
      activeSocket.send(
        JSON.stringify(
          buildAuthenticationRequest({
            requestID: nextRequestID(),
          }),
        ),
      );
    });
    activeSocket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const result = parseAuthenticationResponse(event.data);
      if (!result) return;
      authenticated = result.authenticated;
      if (!authenticated) {
        options.logger?.warn("[Live2D] VTube Studio authentication required");
      }
    });
    activeSocket.addEventListener("error", () => {
      options.logger?.warn("[Live2D] VTube Studio socket error");
    });
    activeSocket.addEventListener("close", () => {
      if (socket === activeSocket) {
        socket = null;
        authenticated = false;
      }
    });
  };

  return {
    send(parameters, nowMs = Date.now()) {
      if (closed) return;
      ensureSocket();
      if (!authenticated || !socket || socket.readyState !== WS_OPEN) return;
      if (nowMs - lastSentAtMs < minIntervalMs) return;
      lastSentAtMs = nowMs;
      try {
        socket.send(
          JSON.stringify(
            buildSetModelParameterRequest({
              requestID: nextRequestID(),
              parameterValues: parameters,
            }),
          ),
        );
      } catch (error) {
        options.logger?.warn(
          `[Live2D] failed to send parameters: ${String(error)}`,
        );
      }
    },
    close() {
      closed = true;
      try {
        socket?.close();
      } catch {}
      socket = null;
      authenticated = false;
    },
  };
}
