// A jam room lives in the URL (?room=abc123) so the address bar is the invite link.
import { ROOM_ID } from "../../functions/_shared/jam";

const NAMES = ["Miles", "Nina", "Herbie", "Ella", "Monk", "Trane", "Alice", "Bud", "Wes", "Sarah", "Dizzy", "Billie"];
const NAME_KEY = "jam-name";

export function readRoomId(): string | null {
  const id = new URLSearchParams(window.location.search).get("room");
  return id && ROOM_ID.test(id) ? id : null;
}

export function newRoomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, b => (b % 36).toString(36)).join("");
}

export function writeRoomId(id: string | null): void {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set("room", id);
  else url.searchParams.delete("room");
  window.history.replaceState(null, "", url);
}

export function readName(): string {
  try {
    const saved = window.localStorage.getItem(NAME_KEY);
    if (saved) return saved;
  } catch { /* private mode */ }
  return NAMES[Math.floor(Math.random() * NAMES.length)];
}

export function saveName(name: string): void {
  try {
    window.localStorage.setItem(NAME_KEY, name);
  } catch { /* private mode */ }
}
