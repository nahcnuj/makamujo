import { describe, expect, it } from "bun:test";
import {
  buildAuthenticationRequest,
  buildSetModelParameterRequest,
  createVtubeStudioSender,
  parseAuthenticationResponse,
  type StorageLike,
  VTS_API_NAME,
  VTS_API_VERSION,
  VTS_AUTH_TOKEN_STORAGE_KEY,
  VTS_MIN_SEND_INTERVAL_MS,
  type WebSocketLike,
} from "./vtubeStudio";

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: { data?: unknown }) => void,
  ) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: { data?: unknown } = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

function memoryStorage(): StorageLike & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe("buildAuthenticationRequest", () => {
  it("uses the VTube Studio API envelope without credentials", () => {
    const message = buildAuthenticationRequest({ requestID: "req-1" });
    expect(message).toEqual({
      apiName: VTS_API_NAME,
      apiVersion: VTS_API_VERSION,
      requestID: "req-1",
      messageType: "AuthenticationRequest",
      data: {
        pluginName: "MakaMujo Live2D Bridge",
        pluginDeveloper: "nahcnuj",
      },
    });
    expect(message.data?.authenticationToken).toBeUndefined();
  });
});

describe("buildSetModelParameterRequest", () => {
  it("converts a parameter map into VTube Studio parameterValues", () => {
    const message = buildSetModelParameterRequest({
      requestID: "req-3",
      parameterValues: { ParamMouthOpenY: 0.5, ParamAngleX: -2 },
    });
    expect(message.messageType).toBe("SetModelParameterRequest");
    expect(message.data?.parameterValues).toEqual([
      { id: "ParamMouthOpenY", value: 0.5 },
      { id: "ParamAngleX", value: -2 },
    ]);
    expect(message.data?.weight).toBe(1);
  });
});

describe("parseAuthenticationResponse", () => {
  it("returns authenticated state and token", () => {
    expect(
      parseAuthenticationResponse(
        JSON.stringify({
          messageType: "AuthenticationResponse",
          data: { authenticated: true, authenticationToken: "tok" },
        }),
      ),
    ).toEqual({ authenticated: true, authenticationToken: "tok" });
  });

  it("returns null for unrelated or malformed messages", () => {
    expect(parseAuthenticationResponse("not json")).toBeNull();
    expect(parseAuthenticationResponse("[]")).toBeNull();
    expect(
      parseAuthenticationResponse(
        JSON.stringify({ messageType: "SetModelParameterResponse" }),
      ),
    ).toBeNull();
  });
});

describe("createVtubeStudioSender", () => {
  it("authenticates and sends throttled parameters without forwarding credentials", () => {
    FakeWebSocket.instances = [];
    const storage = memoryStorage();
    storage.setItem(VTS_AUTH_TOKEN_STORAGE_KEY, "saved-token");
    const warnings: string[] = [];
    const factory = (url: string) => new FakeWebSocket(url);

    const sender = createVtubeStudioSender({
      wsUrl: "ws://127.0.0.1:8001",
      webSocketFactory: factory,
      storage,
      logger: { warn: (message) => warnings.push(message) },
    });
    // No messages before authentication succeeds.
    sender.send({ ParamMouthOpenY: 0.2 }, 1_000);
    const socket = FakeWebSocket.instances[0];
    expect(socket?.url).toBe("ws://127.0.0.1:8001");
    expect(socket?.sent).toHaveLength(0);

    socket?.open();
    const auth = JSON.parse(socket?.sent[0] ?? "{}");
    expect(auth.messageType).toBe("AuthenticationRequest");
    expect(auth.data.authenticationToken).toBeUndefined();

    socket?.emit("message", {
      data: JSON.stringify({
        messageType: "AuthenticationResponse",
        data: { authenticated: true },
      }),
    });
    // Never persists tokens from responses.
    expect(storage.getItem(VTS_AUTH_TOKEN_STORAGE_KEY)).toBe("saved-token");

    sender.send({ ParamMouthOpenY: 0.3 }, 1_000);
    expect(socket?.sent).toHaveLength(2);
    const sent = JSON.parse(socket?.sent[1] ?? "{}");
    expect(sent.messageType).toBe("SetModelParameterRequest");
    expect(sent.data.parameterValues).toEqual([
      { id: "ParamMouthOpenY", value: 0.3 },
    ]);

    // Throttled within the 30Hz interval.
    sender.send({ ParamMouthOpenY: 0.4 }, 1_000 + VTS_MIN_SEND_INTERVAL_MS - 1);
    expect(socket?.sent).toHaveLength(2);
    sender.send({ ParamMouthOpenY: 0.5 }, 1_000 + VTS_MIN_SEND_INTERVAL_MS);
    expect(socket?.sent).toHaveLength(3);

    sender.close();
    expect(socket?.readyState).toBe(3);
    sender.send({ ParamMouthOpenY: 0.6 }, 100_000);
    expect(socket?.sent).toHaveLength(3);
    expect(warnings).toEqual([]);
  });

  it("warns once when authentication is required and does not send parameters", () => {
    FakeWebSocket.instances = [];
    const warnings: string[] = [];
    const sender = createVtubeStudioSender({
      wsUrl: "ws://127.0.0.1:8001",
      webSocketFactory: (url) => new FakeWebSocket(url),
      storage: null,
      logger: { warn: (message) => warnings.push(message) },
    });
    sender.send({ ParamMouthOpenY: 0.9 }, 5_000);
    const socket = FakeWebSocket.instances[0];
    socket?.open();
    socket?.emit("message", {
      data: JSON.stringify({
        messageType: "AuthenticationResponse",
        data: { authenticated: false, message: "Plugin Approval Required" },
      }),
    });
    expect(socket?.sent).toHaveLength(1);
    expect(warnings).toEqual(["[Live2D] VTube Studio authentication required"]);
    sender.close();
  });

  it("rejects non-loopback websocket URLs", () => {
    FakeWebSocket.instances = [];
    const warnings: string[] = [];
    const sender = createVtubeStudioSender({
      wsUrl: "wss://evil.example/socket",
      webSocketFactory: (url) => new FakeWebSocket(url),
      storage: null,
      logger: { warn: (message) => warnings.push(message) },
    });
    sender.send({ ParamMouthOpenY: 0.9 }, 5_000);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(warnings).toEqual(["[Live2D] invalid VTube Studio WebSocket URL"]);
    sender.close();
  });

  it("strips credentials, path, query, and fragment from loopback URLs", () => {
    FakeWebSocket.instances = [];
    const sender = createVtubeStudioSender({
      wsUrl: "ws://user:pass@127.0.0.1:8001/path?x=1#frag",
      webSocketFactory: (url) => new FakeWebSocket(url),
      storage: null,
    });
    sender.send({ ParamMouthOpenY: 0.1 }, 1_000);
    const socket = FakeWebSocket.instances[0];
    expect(socket?.url).toBe("ws://127.0.0.1:8001");
    sender.close();
  });
});
