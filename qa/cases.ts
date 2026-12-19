// The case source owns the required inventory; the runner rejects absent cases.
export const CASES = {
  daily: 'daily-load',
  practice: 'practice-note-feedback',
  generate: 'generate-new-lick',
  fallback: 'unavailable-daily-playback',
  malformed: 'malformed-daily-recovery',
  stale: 'stale-daily-date',
  live: 'live-daily-and-generation',
};

// Independent expectations for existing authored licks, not renderer output.
export const EXPECTED = {
  daily: { id: 'soul-02-two-five-anticipation', title: 'Pushed Resolution' },
  generated: { id: 'soul-03-sunday-walkdown', title: 'Sunday Walk-Down' },
  fallback: { title: 'Late Night Vamp' },
};
