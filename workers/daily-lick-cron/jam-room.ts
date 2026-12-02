import {
  admitPeer, emptyShared, handleMessage, MAX_MESSAGE_BYTES, MAX_PEERS, ROOM_ID,
  type JamPeer, type JamShared, type ServerMessage,
} from "../../functions/_shared/jam";

interface Socket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

interface RoomState {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    deleteAll(): Promise<void>;
  };
  acceptWebSocket(ws: Socket): void;
  getWebSockets(): Socket[];
}

declare const WebSocketPair: new () => { 0: Socket; 1: Socket };

interface RoomNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

/** Route /api/room/<id> to that room's Durable Object. */
export function routeJamRoom(request: Request, namespace: RoomNamespace | undefined): Promise<Response> | Response {
  const id = new URL(request.url).pathname.split("/").pop() ?? "";
  if (!ROOM_ID.test(id)) return new Response("Unknown room", { status: 404 });
  if (!namespace) return new Response("Jam rooms are not configured", { status: 503 });
  return namespace.get(namespace.idFromName(id)).fetch(request);
}

// One jam room. Sockets use the hibernation API, so an idle room costs nothing:
// each peer lives in its socket's attachment and the shared state in storage.
// Nothing is kept once the last player leaves.
export class JamRoom {
  private shared: JamShared | null = null;

  constructor(private readonly state: RoomState) {}

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    // Sockets that never said hello must not hold a room's slots: at the cap,
    // drop them to make room. A real client says hello as soon as it connects.
    const sockets = this.state.getWebSockets();
    if (sockets.length >= MAX_PEERS * 2) {
      const idle = sockets.filter(ws => !this.peerOf(ws));
      // Closing sockets linger until their handshake ends, so keep a hard ceiling too.
      if (idle.length === 0 || sockets.length >= MAX_PEERS * 4) return new Response("Room is full", { status: 503 });
      for (const ws of idle) {
        try { ws.close(4000, "No hello"); } catch { /* already closed */ }
      }
    }
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  private peerOf(ws: Socket): JamPeer | null {
    return (ws.deserializeAttachment() as JamPeer | null) ?? null;
  }

  private send(message: ServerMessage, to: (ws: Socket) => boolean): void {
    const data = JSON.stringify(message);
    for (const ws of this.state.getWebSockets()) {
      if (!this.peerOf(ws) || !to(ws)) continue;
      try { ws.send(data); } catch { /* closing socket */ }
    }
  }

  async webSocketMessage(ws: Socket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string" || data.length > MAX_MESSAGE_BYTES) return;
    const now = Date.now();
    this.shared ??= (await this.state.storage.get<JamShared>("shared")) ?? emptyShared();
    const peer = this.peerOf(ws);

    if (!peer) {
      let name: unknown;
      try {
        const hello = JSON.parse(data) as { t?: unknown; name?: unknown } | null;
        if (hello?.t !== "hello") return;
        name = hello.name;
      } catch {
        return;
      }
      const peers = this.state.getWebSockets().map(s => this.peerOf(s)).filter((p): p is JamPeer => p !== null);
      const admitted = admitPeer(peers, crypto.randomUUID().slice(0, 8), name);
      if (!admitted) {
        ws.send(JSON.stringify({ t: "full" } satisfies ServerMessage));
        ws.close(4001, "Room is full");
        return;
      }
      ws.serializeAttachment(admitted);
      ws.send(JSON.stringify({ t: "welcome", you: admitted, peers, state: this.shared, now } satisfies ServerMessage));
      this.send({ t: "join", peer: admitted }, s => s !== ws);
      return;
    }

    const out = handleMessage(this.shared, peer, data, now);
    if (out.state) {
      this.shared = out.state;
      await this.state.storage.put("shared", out.state);
    }
    if (out.peer) ws.serializeAttachment(out.peer);
    if (out.toSender) ws.send(JSON.stringify(out.toSender));
    if (out.toOthers) this.send(out.toOthers, s => s !== ws);
    if (out.toAll) this.send(out.toAll, () => true);
  }

  async webSocketClose(ws: Socket): Promise<void> {
    try { ws.close(1000, "bye"); } catch { /* already closed */ }
    await this.left(ws);
  }

  async webSocketError(ws: Socket): Promise<void> {
    await this.left(ws);
  }

  private async left(ws: Socket): Promise<void> {
    const peer = this.peerOf(ws);
    // Clear the attachment so a second close/error event for this socket is a no-op.
    ws.serializeAttachment(null);
    if (peer) this.send({ t: "leave", id: peer.id }, s => s !== ws);
    if (!this.state.getWebSockets().some(s => s !== ws && this.peerOf(s))) {
      this.shared = null;
      await this.state.storage.deleteAll();
    }
  }
}
