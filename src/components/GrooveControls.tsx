import { memo } from "react";
import { GROOVE_STYLES, type GrooveStyle } from "../audio/groove";

interface GrooveControlsProps {
  style: GrooveStyle;
  onStyleChange: (style: GrooveStyle) => void;
  drumsEnabled: boolean;
  onDrumsToggle: (enabled: boolean) => void;
  bassEnabled: boolean;
  onBassToggle: (enabled: boolean) => void;
  chordsEnabled: boolean;
  onChordsToggle: (enabled: boolean) => void;
  /** The AI band: off, being generated, loading its audio, or playing. */
  band: "off" | "calling" | "loading" | "on";
  /** Why the band is unavailable or what went wrong, if anything. */
  bandNote: string | null;
  bandAvailable: boolean;
  onBandCall: () => void;
  onBandDismiss: () => void;
}

const BAND_LABEL = { off: "Call the band", calling: "Band is writing a part", loading: "Band is setting up", on: "AI band" } as const;

// Accompaniment layers and the groove played by the drums and bass.
export const GrooveControls = memo(function GrooveControls({
  style, onStyleChange, drumsEnabled, onDrumsToggle, bassEnabled, onBassToggle,
  chordsEnabled, onChordsToggle, band, bandNote, bandAvailable, onBandCall, onBandDismiss,
}: GrooveControlsProps) {
  // While the band plays, it covers the groove, drums, bass and comp.
  const covered = band === "on";
  const busy = band === "calling" || band === "loading";
  return (
    <div className="space-y-4">
    <div className="grid gap-4 sm:grid-cols-2 sm:items-end sm:gap-6" style={covered ? { opacity: 0.45 } : undefined} aria-disabled={covered || undefined}>
      <div className="min-w-0">
        <span className="panel-label mb-2 block">Groove</span>
        <div className="well-sm grid grid-cols-3 gap-1 p-1.5" role="radiogroup" aria-label="Groove">
          {GROOVE_STYLES.map(g => (
            <button
              key={g.value}
              type="button"
              role="radio"
              aria-checked={style === g.value}
              disabled={covered}
              onClick={() => onStyleChange(g.value)}
              className="cap h-11 min-w-0 px-2"
              title={g.hint}
              style={style === g.value ? { color: "var(--cobalt)" } : { boxShadow: "none", background: "transparent" }}
            >
              {g.label}
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2.5 sm:pb-1.5" role="group" aria-label="Accompaniment">
        <button type="button" className="cap h-11 min-w-0 px-2" aria-pressed={drumsEnabled} disabled={covered} onClick={() => onDrumsToggle(!drumsEnabled)} title="Kick, snare and hats">
          <span className="led" aria-hidden="true" /> Drums
        </button>
        <button type="button" className="cap h-11 min-w-0 px-2" aria-pressed={bassEnabled} disabled={covered} onClick={() => onBassToggle(!bassEnabled)} title="Bass line that follows the chord changes">
          <span className="led" aria-hidden="true" /> Bass
        </button>
        <button type="button" className="cap h-11 min-w-0 px-2" aria-pressed={chordsEnabled} disabled={covered} onClick={() => onChordsToggle(!chordsEnabled)} title="Piano chords underneath the melody">
          <span className="led" aria-hidden="true" /> Comp
        </button>
      </div>
    </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button
          type="button"
          className="cap h-11 px-4"
          aria-pressed={band === "on"}
          aria-busy={busy || undefined}
          disabled={busy || (band === "off" && !bandAvailable)}
          onClick={band === "on" ? onBandDismiss : onBandCall}
        >
          <span className="led" aria-hidden="true" /> {BAND_LABEL[band]}
        </button>
        <p className="panel-label" role="status">
          {bandNote
            ?? (band === "on" ? "A generated band is playing for this lick. Change the tempo or tap again to send it home."
              : band === "calling" ? "About ten seconds."
              : band === "loading" ? "Loading the band's audio."
              : "An AI band writes a backing track for this lick, at this tempo.")}
        </p>
      </div>
    </div>
  );
});
