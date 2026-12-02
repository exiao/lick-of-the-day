// Lick-generation models and limits shared by Pages, Vercel and the cron worker.

// Haiku 5.5, which thinks before it answers (adaptive thinking is its default).
// Measured 2026-12-02 over 20 four-bar licks per setup, against checkLick's
// strict tier with the ABC redrawn from the notes (lick-json.ts):
//   Haiku 4.5                 8/20,  4-7 s
//   Haiku 5.5, thinking off   2/20,  3-6 s
//   Haiku 5.5, thinking on   19/20, 20-68 s (low effort: 18/20, no faster)
// The slow call is hidden where it can be: the cron writes the daily lick
// ahead of time and the client prefetches the next random one. /api/daily
// cannot wait that long; see FAST_LICK_MODEL.
export const LICK_MODEL = "claude-haiku-5-5";

// Thinking counts against this cap: runs used 3k-16k output tokens for a
// ~1.5k-token lick, and a cap that is too low returns no lick at all.
export const LICK_MAX_TOKENS = 24000;
export const LICK_THINKING = { type: "adaptive" } as const;
// A slow call has to finish, with a margin, inside the cron's 15-minute limit.
export const LICK_TIMEOUT_MS = 150_000;

// /api/daily generates only when the cron has missed, and has to answer inside
// a 60-second lease (cold start) or a 30-second waitUntil (stale refresh), so it
// keeps the fast model and retries after its cooldown.
export const FAST_LICK_MODEL = "claude-haiku-4-5";
export const FAST_LICK_MAX_TOKENS = 2048;

// Grok 4.5 (xAI) for the DAILY CRON ONLY. In a N=2 x 5-genre eval it scored a
// 0.939 composite and won every genre (vs haiku 0.797, sonnet-5 0.810), but its
// reasoning is uncappable: effort:"low", reasoning_effort, and
// reasoning.max_tokens all still emit ~13k reasoning tokens, so a single lick
// takes ~145s. That latency is invisible in the midnight cron (nobody waits),
// so the cron uses grok for best quality when XAI_API_KEY is set; daily.ts and
// random.ts stay on LICK_MODEL (haiku). If grok fails or times out, or the key
// is unset, the cron uses haiku.
export const GROK_MODEL = "grok-4.5";
export const GROK_MAX_TOKENS = 20000; // grok needs headroom for reasoning + the visible lick
