import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyPatch, cleanPatch,
  type ClientMessage, type JamPatch, type JamPeer, type JamShared, type ServerMessage,
} from "../../functions/_shared/jam";

export type JamStatus = "off" | "connecting" | "open" | "reconnecting" | "full";

export interface PeerCursor { x: number; y: number }

/** Peer pointers, kept outside React state so a moving mouse re-renders only the cursor layer. */
export interface CursorStore {
  get: () => Record<string, PeerCursor>;
  subscribe: (listener: () => void) => () => void;
}

function createCursorStore() {
  let value: Record<string, PeerCursor> = {};
  const listeners = new Set<() => void>();
  const emit = (next: Record<string, PeerCursor>) => {
    value = next;
    listeners.forEach(l => l());
  };
  return {
    get: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set: (id: string, cursor: PeerCursor | null) => {
      const next = { ...value };
      if (cursor) next[id] = cursor;
      else delete next[id];
      emit(next);
    },
    clear: () => emit({}),
  };
}

export interface JamRoom {
  status: JamStatus;
  self: JamPeer | null;
  /** Everyone else in the room. */
  peers: JamPeer[];
  /** The room's shared state; null until the room has welcomed us. */
  shared: JamShared | null;
  /** Round trip to the room, in ms. */
  pingMs: number | null;
  /** The room's clock (ms), from this browser's clock plus the measured offset. */
  serverNow: () => number;
  /** Change shared state: applied here at once, then ordered by the room for everyone. */
  set: (patch: JamPatch, forLick?: string) => void;
  /** Give an empty room its first state; ignored if someone else got there first. */
  seed: (patch: JamPatch) => void;
  sendNote: (on: boolean, pitch: string) => void;
  /** Pointer position (0-1 of the instrument panel; negative hides it). */
  sendCursor: (x: number, y: number) => void;
  /** The sequencer pad this player has selected. */
  sendStep: (step: number | null) => void;
  rename: (name: string) => void;
  /** Keys each peer is holding: peer id -> pitches. */
  held: Record<string, string[]>;
  /** The sequencer pad each peer has selected. */
  steps: Record<string, number>;
  cursors: CursorStore;
  /** Press-to-arrival delay (ms) of each peer note received, for diagnostics. */
  noteDelays: number[];
}

const PING_EVERY_MS = 4000;
const DEAD_AFTER_MS = 12_000;
const CURSOR_EVERY_MS = 60;
// A local write the room never acknowledged (rejected, or lost with the socket)
// stops shadowing other players' changes after this long.
const PENDING_TTL_MS = 5000;

type Pending = Partial<Record<keyof JamShared, { seq: number; at: number }>>;

/**
 * Connect to a jam room (or stay off when `roomId` is null).
 * `onNote` plays a peer's key; it is also called to release whatever a peer was
 * holding when they leave or the connection drops.
 */
export function useJamRoom(
  roomId: string | null,
  name: string,
  onNote: (peerId: string, on: boolean, pitch: string) => void,
): JamRoom {
  const [status, setStatus] = useState<JamStatus>(roomId ? "connecting" : "off");
  const [self, setSelf] = useState<JamPeer | null>(null);
  const [peers, setPeers] = useState<JamPeer[]>([]);
  const [shared, setShared] = useState<JamShared | null>(null);
  const [pingMs, setPingMs] = useState<number | null>(null);
  const [held, setHeld] = useState<Record<string, string[]>>({});
  const [steps, setSteps] = useState<Record<string, number>>({});
  const [cursors] = useState(createCursorStore);
  const [noteDelays] = useState<number[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const offsetRef = useRef(0);
  const selfIdRef = useRef<string | null>(null);
  const sharedRef = useRef<JamShared | null>(null);
  const pendingRef = useRef<Pending>({});
  const seqRef = useRef(0);
  const heldRef = useRef<Record<string, string[]>>({});
  const cursorRef = useRef({ x: -1, y: -1, step: null as number | null, timer: 0 });
  const nameRef = useRef(name);
  const onNoteRef = useRef(onNote);
  useEffect(() => {
    nameRef.current = name;
    onNoteRef.current = onNote;
  });

  const serverNow = useCallback(() => Date.now() + offsetRef.current, []);

  const send = useCallback((message: ClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || selfIdRef.current === null) return false;
    ws.send(JSON.stringify(message));
    return true;
  }, []);

  useEffect(() => {
    if (!roomId) return;
    let disposed = false;
    let attempts = 0;
    let retryTimer = 0;
    let pingTimer = 0;
    let ws: WebSocket;

    const commit = (next: JamShared | null) => {
      sharedRef.current = next;
      setShared(next);
    };
    const dropPeer = (id: string) => {
      for (const pitch of heldRef.current[id] ?? []) onNoteRef.current(id, false, pitch);
      delete heldRef.current[id];
      setHeld({ ...heldRef.current });
      setSteps(prev => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      cursors.set(id, null);
    };
    const dropEveryone = () => {
      for (const id of Object.keys(heldRef.current)) dropPeer(id);
      cursors.clear();
      setSteps({});
      setPeers([]);
      selfIdRef.current = null;
      pendingRef.current = {};
    };

    const connect = () => {
      setStatus(attempts === 0 ? "connecting" : "reconnecting");
      const scheme = window.location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${scheme}://${window.location.host}/api/room/${roomId}`);
      wsRef.current = ws;
      const socket = ws;
      let bestRtt = Infinity;
      let lastPong = performance.now();
      let samples = 0;
      let full = false;
      const ping = () => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "ping", c: performance.now() } satisfies ClientMessage));
      };

      socket.onopen = () => {
        lastPong = performance.now();
        socket.send(JSON.stringify({ t: "hello", name: nameRef.current } satisfies ClientMessage));
        ping();
        pingTimer = window.setInterval(() => {
          if (performance.now() - lastPong > DEAD_AFTER_MS) socket.close();
          else ping();
        }, PING_EVERY_MS);
      };

      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let msg: ServerMessage;
        try {
          msg = JSON.parse(event.data) as ServerMessage;
        } catch {
          return;
        }
        switch (msg.t) {
          case "welcome": {
            attempts = 0;
            selfIdRef.current = msg.you.id;
            pendingRef.current = {};
            if (!Number.isFinite(bestRtt)) offsetRef.current = msg.now - Date.now();
            setSelf(msg.you);
            setPeers(msg.peers);
            const mine = sharedRef.current;
            if (!msg.state.lick && mine?.lick) {
              // The room emptied (or restarted) while we were away: put back what we had, stopped.
              const patch: JamPatch = { ...mine };
              delete patch.startAt;
              delete patch.playing;
              commit({ ...mine, playing: false });
              socket.send(JSON.stringify({ t: "set", seq: ++seqRef.current, seed: true, patch } satisfies ClientMessage));
            } else {
              commit(msg.state);
            }
            setStatus("open");
            break;
          }
          case "full":
            full = true;
            setStatus("full");
            break;
          case "pong": {
            lastPong = performance.now();
            const rtt = lastPong - msg.c;
            // Trust the quickest round trips: their clock reading is the least skewed.
            if (rtt <= bestRtt * 1.2) {
              bestRtt = Math.min(bestRtt, rtt);
              offsetRef.current = msg.now + rtt / 2 - Date.now();
            }
            setPingMs(Math.round(rtt));
            if (++samples < 5) window.setTimeout(ping, 150);
            break;
          }
          case "join":
            setPeers(prev => [...prev.filter(p => p.id !== msg.peer.id), msg.peer]);
            break;
          case "leave":
            setPeers(prev => prev.filter(p => p.id !== msg.id));
            dropPeer(msg.id);
            break;
          case "peer":
            if (msg.peer.id === selfIdRef.current) setSelf(msg.peer);
            else setPeers(prev => prev.map(p => (p.id === msg.peer.id ? msg.peer : p)));
            break;
          case "note": {
            const mine = heldRef.current[msg.from] ?? [];
            heldRef.current[msg.from] = msg.on ? [...mine.filter(p => p !== msg.pitch), msg.pitch] : mine.filter(p => p !== msg.pitch);
            setHeld({ ...heldRef.current });
            if (msg.on) {
              noteDelays.push(Date.now() + offsetRef.current - msg.at);
              if (noteDelays.length > 500) noteDelays.shift();
            }
            onNoteRef.current(msg.from, msg.on, msg.pitch);
            break;
          }
          case "cursor": {
            cursors.set(msg.from, msg.x < 0 || msg.y < 0 ? null : { x: msg.x, y: msg.y });
            const { from, step } = msg;
            setSteps(prev => {
              if ((prev[from] ?? null) === step) return prev;
              const next = { ...prev };
              if (step === null) delete next[from];
              else next[from] = step;
              return next;
            });
            break;
          }
          case "sync":
            pendingRef.current = {};
            commit(msg.state);
            break;
          case "state": {
            const current = sharedRef.current;
            if (!current) break;
            // The room orders every write. A field we have changed since (still
            // unacknowledged) will be ordered after this message, so ours stands.
            const patch: JamPatch = { ...msg.patch };
            const pending = pendingRef.current;
            for (const key of Object.keys(patch) as (keyof JamShared)[]) {
              const mine = pending[key];
              if (!mine || performance.now() - mine.at > PENDING_TTL_MS) continue;
              if (msg.from === selfIdRef.current && mine.seq === msg.seq) delete pending[key];
              else delete patch[key];
            }
            commit({ ...current, ...patch });
            break;
          }
        }
      };

      socket.onclose = () => {
        window.clearInterval(pingTimer);
        if (disposed || wsRef.current !== socket) return;
        dropEveryone();
        if (full) return;
        attempts += 1;
        setStatus("reconnecting");
        retryTimer = window.setTimeout(connect, Math.min(5000, 300 * 2 ** attempts));
      };
    };

    connect();
    const cursor = cursorRef.current;
    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(pingTimer);
      window.clearTimeout(cursor.timer);
      cursor.timer = 0;
      ws.close();
      wsRef.current = null;
      dropEveryone();
      commit(null);
      setSelf(null);
      setPingMs(null);
      setStatus("off");
    };
  }, [roomId, cursors, noteDelays]);

  const write = useCallback((raw: JamPatch, seed: boolean, forLick?: string) => {
    const current = sharedRef.current;
    // The room applies the same cleaning, so what shows here is what everyone gets.
    const patch = cleanPatch(raw);
    if (!current || Object.keys(patch).length === 0) return;
    const seq = ++seqRef.current;
    // `forLick`: the lick the caller made this change against (an edit to the grid on screen).
    const lick = patch.lick ? undefined : forLick ?? (typeof current.lick?.id === "string" ? current.lick.id : undefined);
    if (!send(seed ? { t: "set", seq, seed, patch } : { t: "set", seq, lick, patch })) return;
    const at = performance.now();
    for (const key of Object.keys(patch) as (keyof JamShared)[]) pendingRef.current[key] = { seq, at };
    // Show it now. Only a start waits for the room, which picks the shared downbeat.
    const next = applyPatch(current, patch, serverNow()).state;
    if (next.playing && !current.playing) {
      next.playing = false;
      next.startAt = current.startAt;
    }
    sharedRef.current = next;
    setShared(next);
  }, [send, serverNow]);
  const set = useCallback((patch: JamPatch, forLick?: string) => write(patch, false, forLick), [write]);
  const seed = useCallback((patch: JamPatch) => write(patch, true), [write]);

  const sendNote = useCallback((on: boolean, pitch: string) => {
    send({ t: "note", on, pitch, at: serverNow() });
  }, [send, serverNow]);

  const flushCursor = useCallback(() => {
    const cursor = cursorRef.current;
    if (cursor.timer) return;
    cursor.timer = window.setTimeout(() => {
      cursor.timer = 0;
      send({ t: "cursor", x: cursor.x, y: cursor.y, step: cursor.step });
    }, CURSOR_EVERY_MS);
  }, [send]);

  const sendCursor = useCallback((x: number, y: number) => {
    cursorRef.current.x = x;
    cursorRef.current.y = y;
    flushCursor();
  }, [flushCursor]);

  const sendStep = useCallback((step: number | null) => {
    if (cursorRef.current.step === step) return;
    cursorRef.current.step = step;
    flushCursor();
  }, [flushCursor]);

  const rename = useCallback((next: string) => {
    send({ t: "name", name: next });
  }, [send]);

  return { status, self, peers, shared, pingMs, serverNow, set, seed, sendNote, sendCursor, sendStep, rename, held, steps, cursors, noteDelays };
}
