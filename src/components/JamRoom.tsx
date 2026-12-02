import { memo, useState, useSyncExternalStore } from "react";
import type { JamPeer } from "../../functions/_shared/jam";
import type { CursorStore, JamStatus } from "../jam/useJamRoom";

interface RoomBarProps {
  inRoom: boolean;
  status: JamStatus;
  self: JamPeer | null;
  peers: JamPeer[];
  name: string;
  pingMs: number | null;
  /** Ids of peers holding a key right now (their chip lights up). */
  playing: string[];
  onStart: () => void;
  onLeave: () => void;
  onRename: (name: string) => void;
}

const STATUS_LABEL: Record<JamStatus, string> = {
  off: "",
  connecting: "Connecting",
  open: "Live",
  reconnecting: "Reconnecting",
  full: "Room is full",
};

function Avatar({ peer, active }: { peer: JamPeer; active?: boolean }) {
  return (
    <span className="jam-avatar" style={{ background: peer.color }} data-active={active || undefined} aria-hidden="true">
      {peer.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

// The room strip under the header: who is here, the connection, and the invite link.
export const RoomBar = memo(function RoomBar({
  inRoom, status, self, peers, name, pingMs, playing, onStart, onLeave, onRename,
}: RoomBarProps) {
  const [copied, setCopied] = useState(false);

  if (!inRoom) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="cap h-10 px-4" onClick={onStart}>
          <span className="led" aria-hidden="true" /> Jam together
        </button>
        <p className="panel-label">Open a room and play this lick with friends, live.</p>
      </div>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      window.prompt("Copy this invite link", window.location.href);
    }
  };

  return (
    <section className="well-sm flex flex-wrap items-center gap-x-4 gap-y-2.5 px-3.5 py-2.5" aria-label="Jam room">
      <p className="jam-status panel-label" data-status={status} role="status">
        <span className="jam-status-dot" aria-hidden="true" />
        {STATUS_LABEL[status]}
        {status === "open" && pingMs !== null && <span className="num"> · {pingMs} ms</span>}
      </p>

      <ul className="flex flex-1 flex-wrap items-center gap-2" aria-label="Players">
        {self && (
          <li className="jam-chip">
            <Avatar peer={self} />
            <input
              className="jam-name"
              value={name}
              maxLength={20}
              size={Math.max(4, name.length)}
              aria-label="Your name"
              onChange={e => onRename(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
            />
            <span className="panel-label">you</span>
          </li>
        )}
        {peers.map(peer => (
          <li key={peer.id} className="jam-chip" data-peer={peer.id}>
            <Avatar peer={peer} active={playing.includes(peer.id)} />
            <span className="jam-peer-name text-sm font-semibold">{peer.name}</span>
          </li>
        ))}
        {status === "open" && peers.length === 0 && (
          <li className="panel-label">Just you so far. Send the link to bring someone in.</li>
        )}
      </ul>

      <div className="flex items-center gap-2">
        <button type="button" className="cap cap-primary h-9 px-3.5" onClick={copy}>
          {copied ? "Link copied" : "Copy invite link"}
        </button>
        <button type="button" className="cap h-9 px-3.5" onClick={onLeave}>Leave</button>
      </div>
    </section>
  );
});

interface JoinGateProps {
  lickTitle: string;
  peers: JamPeer[];
  name: string;
  ready: boolean;
  onRename: (name: string) => void;
  onJoin: () => void;
  onLeave: () => void;
}

// Browsers only start audio from a click, so entering a room is one: it turns
// the sound on before anyone else's notes arrive.
export function JoinGate({ lickTitle, peers, name, ready, onRename, onJoin, onLeave }: JoinGateProps) {
  const who = peers.length === 0
    ? "You're first in this room."
    : `${peers.map(p => p.name).join(peers.length === 2 ? " and " : ", ")} ${peers.length === 1 ? "is" : "are"} here.`;
  return (
    <div className="jam-gate" role="dialog" aria-modal="true" aria-labelledby="jam-gate-title">
      <form
        className="chassis w-full max-w-sm space-y-4 p-6"
        onSubmit={e => {
          e.preventDefault();
          onJoin();
        }}
      >
        <div>
          <p className="panel-label">Jam room</p>
          <h2 id="jam-gate-title" className="chart-type mt-1 text-2xl leading-tight">{lickTitle}</h2>
          <p className="mt-1.5 text-sm" style={{ color: "var(--ink-soft)" }}>
            {who} Everyone hears the same band and sees each other's keys.
          </p>
        </div>
        <label className="block space-y-1.5">
          <span className="panel-label">Your name</span>
          <input
            className="well-sm block h-11 w-full border-0 bg-transparent px-3.5 text-base font-semibold outline-none"
            value={name}
            maxLength={20}
            autoFocus
            onChange={e => onRename(e.target.value)}
          />
        </label>
        <div className="flex items-center gap-2.5">
          <button type="submit" className="cap cap-primary h-11 flex-1 px-4" disabled={!ready}>
            {ready ? "Join with sound" : "Loading sound"}
          </button>
          <button type="button" className="cap h-11 px-4" onClick={onLeave}>Not now</button>
        </div>
      </form>
    </div>
  );
}

// Everyone else's pointer over the instrument, Figma-style. Positions are
// fractions of the panel, so they line up across window sizes.
export function PeerCursors({ peers, cursors }: { peers: JamPeer[]; cursors: CursorStore }) {
  const positions = useSyncExternalStore(cursors.subscribe, cursors.get);
  return (
    <div className="jam-cursors" aria-hidden="true">
      {peers.map(peer => {
        const at = positions[peer.id];
        if (!at) return null;
        return (
          <div key={peer.id} className="jam-cursor" style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%`, color: peer.color }}>
            <svg width="18" height="20" viewBox="0 0 18 20">
              <path d="M2 1.5 15.5 11 9.2 11.9 6 18.2Z" fill="currentColor" stroke="#fff" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
            <span className="jam-cursor-name" style={{ background: peer.color }}>{peer.name}</span>
          </div>
        );
      })}
    </div>
  );
}
