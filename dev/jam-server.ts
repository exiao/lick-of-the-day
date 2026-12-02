// Local jam rooms for `npm run dev` / `npm run preview`: the same room logic as
// the JamRoom Durable Object (functions/_shared/jam.ts), held in memory.
// Set JAM_ORIGIN to proxy rooms to a real worker instead (e.g. `wrangler dev`).
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Plugin } from "vite";
import { WebSocketServer, type WebSocket } from "ws";
import {
  admitPeer, emptyShared, handleMessage, MAX_MESSAGE_BYTES, MAX_PEERS, ROOM_ID,
  type JamPeer, type JamShared, type ServerMessage,
} from "../functions/_shared/jam";

interface Room {
  shared: JamShared;
  sockets: Map<WebSocket, JamPeer | null>;
}

interface UpgradeServer {
  on(event: "upgrade", listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export function attachJamRooms(httpServer: UpgradeServer): void {
  const rooms = new Map<string, Room>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  httpServer.on("upgrade", (req, socket, head) => {
    const match = /^\/api\/room\/([^/?]+)/.exec(req.url ?? "");
    if (!match) return; // Vite's own HMR socket
    const id = match[1];
    const existing = rooms.get(id);
    if (!ROOM_ID.test(id)) {
      socket.destroy();
      return;
    }
    // Same rule as the Durable Object: at the cap, sockets that never said hello make way.
    if (existing && existing.sockets.size >= MAX_PEERS * 2) {
      const idle = [...existing.sockets].filter(([, peer]) => !peer).map(([s]) => s);
      if (idle.length === 0) {
        socket.destroy();
        return;
      }
      for (const s of idle) s.terminate();
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const room = rooms.get(id) ?? { shared: emptyShared(), sockets: new Map() };
      rooms.set(id, room);
      room.sockets.set(ws, null);
      const send = (message: ServerMessage, to: (s: WebSocket) => boolean) => {
        const data = JSON.stringify(message);
        for (const [s, peer] of room.sockets) if (peer && to(s)) s.send(data);
      };

      ws.on("message", (raw, isBinary) => {
        if (isBinary) return;
        const data = raw.toString();
        const now = Date.now();
        const peer = room.sockets.get(ws);
        if (!peer) {
          let name: unknown;
          try {
            const hello = JSON.parse(data) as { t?: unknown; name?: unknown } | null;
            if (hello?.t !== "hello") return;
            name = hello.name;
          } catch {
            return;
          }
          const peers = [...room.sockets.values()].filter((p): p is JamPeer => p !== null);
          const admitted = admitPeer(peers, randomUUID().slice(0, 8), name);
          if (!admitted) {
            ws.send(JSON.stringify({ t: "full" } satisfies ServerMessage));
            ws.close(4001, "Room is full");
            return;
          }
          room.sockets.set(ws, admitted);
          ws.send(JSON.stringify({ t: "welcome", you: admitted, peers, state: room.shared, now } satisfies ServerMessage));
          send({ t: "join", peer: admitted }, s => s !== ws);
          return;
        }
        const out = handleMessage(room.shared, peer, data, now);
        if (out.state) room.shared = out.state;
        if (out.peer) room.sockets.set(ws, out.peer);
        if (out.toSender) ws.send(JSON.stringify(out.toSender));
        if (out.toOthers) send(out.toOthers, s => s !== ws);
        if (out.toAll) send(out.toAll, () => true);
      });

      ws.on("close", () => {
        const peer = room.sockets.get(ws);
        room.sockets.delete(ws);
        if (peer) send({ t: "leave", id: peer.id }, () => true);
        // Like the Durable Object: nothing is kept once the last player leaves.
        // The room object itself stays while any socket (even one that has not
        // said hello yet) still points at it.
        if (![...room.sockets.values()].some(Boolean)) room.shared = emptyShared();
        if (room.sockets.size === 0 && rooms.get(id) === room) rooms.delete(id);
      });
      ws.on("error", () => ws.terminate());
    });
  });
}

export function jamRooms(): Plugin {
  return {
    name: "jam-rooms",
    configureServer(server) {
      if (server.httpServer) attachJamRooms(server.httpServer);
    },
    configurePreviewServer(server) {
      attachJamRooms(server.httpServer);
    },
  };
}
