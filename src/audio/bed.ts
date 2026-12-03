// Browser side of the AI band (see functions/_shared/bed.ts): ask for a bed,
// load its audio, and find where beat one falls so it can loop under a lick.
import { bedUrl, type Bed, type BedRequest } from "../../functions/_shared/bed";
import { getTone, loadTone } from "../utils/tone-loader";
import { findDownbeat } from "./downbeat";

/** A bed ready to play: its shared description plus the decoded audio. */
export interface BedAudio extends Bed {
  buffer: AudioBuffer;
}

async function decode(id: string): Promise<AudioBuffer> {
  const res = await fetch(bedUrl(id));
  if (!res.ok) throw new Error(`The band's audio is gone (${res.status}).`);
  await loadTone();
  return getTone().getContext().rawContext.decodeAudioData(await res.arrayBuffer());
}

/** Load the audio of a bed someone else called. */
export async function loadBed(bed: Bed): Promise<BedAudio> {
  return { ...bed, buffer: await decode(bed.id) };
}

/** Ask the band for a new bed for this lick. Takes several seconds and costs money. */
export async function callBand(request: BedRequest): Promise<BedAudio> {
  const res = await fetch("/api/bed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
  const data = (await res.json().catch(() => null)) as { id?: string; bpm?: number; error?: string } | null;
  if (!res.ok || !data?.id || !data.bpm) throw new Error(data?.error ?? "The band could not make it. Try again.");
  const buffer = await decode(data.id);
  const offset = findDownbeat(buffer.getChannelData(0), buffer.sampleRate, data.bpm);
  if (offset === null) throw new Error("The band's take had no beat to follow. Try again.");
  const bars = Math.floor(((buffer.duration - offset) * data.bpm) / 240);
  if (bars < request.bars) throw new Error("The band's take was too short. Try again.");
  return { id: data.id, bpm: data.bpm, bars, offset: Math.round(offset * 1000) / 1000, buffer };
}
