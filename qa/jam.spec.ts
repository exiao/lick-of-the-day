import { test, expect, type Browser, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { readyLick } from './browser';
import { EXPECTED } from './cases';

const OUT = 'qa/artifacts/jam';
const VIEWPORT = { width: 1280, height: 900 };

// Tap whatever reaches the speakers, so "the other player's note sounds here"
// is measured from this page's real audio output, not inferred from the UI.
function tapAudio() {
  const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
  const state = window as unknown as { __tap?: AnalyserNode; __peak: (ms: number) => Promise<number> };
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
    const target = args[0];
    // The live context only: Tone renders its reverb tail in an offline one.
    if (target instanceof AudioDestinationNode && target.context instanceof AudioContext) {
      state.__tap ??= Object.assign(target.context.createAnalyser(), { fftSize: 2048 });
      if (state.__tap.context === target.context) connect.call(this, state.__tap);
    }
    return connect.apply(this, args);
  } as typeof AudioNode.prototype.connect;
  state.__peak = async (ms) => {
    const samples = new Float32Array(2048);
    let peak = 0;
    const end = performance.now() + ms;
    while (performance.now() < end) {
      state.__tap?.getFloatTimeDomainData(samples);
      for (const v of samples) peak = Math.max(peak, Math.abs(v));
      await new Promise(r => setTimeout(r, 15));
    }
    return peak;
  };
}

async function player(browser: Browser, name: string, route?: (ws: WebSocketRoute) => void) {
  const context = await browser.newContext({ viewport: VIEWPORT, recordVideo: { dir: `${OUT}/video`, size: VIEWPORT } });
  await context.addInitScript(tapAudio);
  await context.addInitScript(n => window.localStorage.setItem('jam-name', n), name);
  if (route) await context.routeWebSocket(/\/api\/room\//, route);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  return { context, page, errors, name };
}

/** Get through the join gate (the click that turns sound on) and wait for the room. */
async function enter(page: Page) {
  await expect(page.locator('.jam-status')).toContainText('Live');
  // The host skips the gate when the click that opened the room already unlocked audio.
  const join = page.getByRole('button', { name: 'Join with sound' });
  await expect(async () => {
    if (await join.isVisible()) await join.click();
    await expect(page.getByRole('button', { name: /^(Play|Pause)$/ })).toBeEnabled({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

/** The other players this page lists (order is not part of the contract). */
const others = (page: Page, names: string[]) =>
  expect.poll(async () => (await page.locator('.jam-peer-name').allTextContents()).sort()).toEqual([...names].sort());
const peak = (page: Page, ms: number) => page.evaluate(m => (window as unknown as { __peak: (ms: number) => Promise<number> }).__peak(m), ms);
const jam = <T>(page: Page, read: string) => page.evaluate(`(() => { const jam = window.__jam; return ${read}; })()`) as Promise<T>;
const pads = (page: Page) => page.locator('.seq-pad');
const lit = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.seq-pad')].flatMap((p, i) => (p.hasAttribute('data-on') ? [i] : [])));

/** When (wall clock) each sequencer step lights up on this page, for `ms`. */
function stepTimes(page: Page, ms: number) {
  return page.evaluate(duration => new Promise<[number, number][]>(resolve => {
    const all = [...document.querySelectorAll('.seq-pad')];
    const seen: [number, number][] = [];
    const observer = new MutationObserver(records => {
      for (const r of records) {
        const el = r.target as Element;
        if (el.hasAttribute('data-now')) seen.push([all.indexOf(el), Date.now()]);
      }
    });
    for (const pad of all) observer.observe(pad, { attributes: true, attributeFilter: ['data-now'] });
    setTimeout(() => { observer.disconnect(); resolve(seen); }, duration);
  }), ms);
}

/** How far apart (ms) two pages light the same step of the same pass. */
async function playheadGap(a: Page, b: Page) {
  const first = await playheadWindow(a, b);
  // A runner stall can freeze both pages' repaints for part of the window; measure a fresh one.
  return first.steps > 8 ? first : { ...await playheadWindow(a, b), retried: first };
}

async function playheadWindow(a: Page, b: Page) {
  const [ta, tb] = await Promise.all([stepTimes(a, 4000), stepTimes(b, 4000)]);
  const gaps: number[] = [];
  for (const [step, at] of ta) {
    const match = tb.filter(([s]) => s === step).map(([, t]) => Math.abs(t - at)).sort((x, y) => x - y)[0];
    if (match !== undefined && match < 1000) gaps.push(match);
  }
  gaps.sort((x, y) => x - y);
  return { median: gaps[Math.floor(gaps.length / 2)], max: gaps[gaps.length - 1], steps: gaps.length };
}

/** How strongly one frequency sounds in this page's audio output over `ms` (0 = absent). */
const pilot = (page: Page, hz: number, ms: number) => page.evaluate(async ([f, duration]) => {
  const tap = (window as unknown as { __tap?: AnalyserNode }).__tap;
  if (!tap) return 0;
  const samples = new Float32Array(2048);
  const w = (2 * Math.PI * f) / tap.context.sampleRate;
  let best = 0;
  const end = performance.now() + duration;
  while (performance.now() < end) {
    tap.getFloatTimeDomainData(samples);
    let re = 0;
    let im = 0;
    for (let i = 0; i < samples.length; i++) { re += samples[i] * Math.cos(w * i); im += samples[i] * Math.sin(w * i); }
    best = Math.max(best, (2 * Math.hypot(re, im)) / samples.length);
    await new Promise(r => setTimeout(r, 20));
  }
  return best;
}, [hz, ms] as const);

// Bands of this page's output. Between 7 and 9 kHz only the built-in kit's snare
// and hats sound (the piano, the bass and the fixture bed have next to nothing
// there); C3 to G3 carries the bass's harmonics and the comp's lower voices, below
// the melody and clear of the fixture's kick.
const HATS = [7000, 7500, 8000, 8500, 9000];
const LOW_END = [131, 139, 147, 156, 165, 175, 185, 196];
/** Average level of this page's output at `band` over `ms`. */
const hiss = (page: Page, ms: number, band: number[]) => page.evaluate(async ([duration, band]) => {
  const tap = (window as unknown as { __tap?: AnalyserNode }).__tap;
  if (!tap) return 0;
  const samples = new Float32Array(2048);
  let total = 0;
  let frames = 0;
  const end = performance.now() + duration;
  while (performance.now() < end) {
    tap.getFloatTimeDomainData(samples);
    for (const hz of band) {
      const w = (2 * Math.PI * hz) / tap.context.sampleRate;
      let re = 0;
      let im = 0;
      // Hann-windowed, so loud piano notes far below do not leak into the band.
      for (let i = 0; i < samples.length; i++) {
        const v = samples[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (samples.length - 1)));
        re += v * Math.cos(w * i);
        im += v * Math.sin(w * i);
      }
      total += Math.hypot(re, im) / samples.length;
    }
    frames++;
    await new Promise(r => setTimeout(r, 12));
  }
  return total / Math.max(1, frames);
}, [ms, band] as const);

const stats = (values: number[]) => {
  const sorted = [...values].sort((x, y) => x - y);
  return { n: sorted.length, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1] };
};

test('multiplayer-jam-room', async ({ browser, request }, info) => {
  await mkdir(OUT, { recursive: true });
  expect((await request.post('http://127.0.0.1:4319/__qa/scenario?daily=healthy')).ok()).toBe(true);
  const evidence: Record<string, unknown> = {};
  const contexts: BrowserContext[] = [];

  // --- Nina opens a room from the normal page ---
  const nina = await player(browser, 'Nina');
  contexts.push(nina.context);
  await nina.page.goto('/');
  await readyLick(nina.page, EXPECTED.daily.title);
  await expect(nina.page.locator('.jam-status')).toHaveCount(0);
  await nina.page.getByRole('button', { name: 'Jam together' }).click();
  await expect(nina.page).toHaveURL(/\?room=[a-z0-9]{6}$/);
  await enter(nina.page);
  const invite = nina.page.url();

  // --- Miles joins from the invite link ---
  const miles = await player(browser, 'Miles');
  contexts.push(miles.context);
  await miles.page.goto(invite);
  await enter(miles.page);
  await readyLick(miles.page, EXPECTED.daily.title);
  await others(nina.page, ['Miles']);
  await others(miles.page, ['Nina']);
  await nina.page.screenshot({ path: `${OUT}/01-two-players.png` });

  // --- A key Nina holds shows, in her colour, and sounds for Miles ---
  const key = nina.page.locator('.key-white').nth(4);
  await key.scrollIntoViewIfNeeded();
  await miles.page.locator('.key-white').nth(4).scrollIntoViewIfNeeded();
  const midi = await key.getAttribute('data-midi');
  const box = (await key.boundingBox())!;
  const silence = await peak(miles.page, 300);
  await nina.page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.7);
  await nina.page.mouse.down();
  await expect(miles.page.locator(`[data-midi="${midi}"][data-remote]`)).toBeVisible();
  const sounding = await peak(miles.page, 400);
  await miles.page.screenshot({ path: `${OUT}/02-remote-key-held.png` });
  await nina.page.mouse.up();
  await expect(miles.page.locator('[data-remote]')).toHaveCount(0);
  expect(silence, 'Miles is silent before the note').toBeLessThan(0.001);
  expect(sounding, "Nina's note comes out of Miles's audio output").toBeGreaterThan(0.01);
  evidence.remoteNoteAudioPeak = { before: silence, during: sounding };

  // Press-to-arrival delay over a run of notes (room clock, measured by the receiver).
  for (let i = 0; i < 30; i++) {
    await nina.page.mouse.down();
    await nina.page.waitForTimeout(40);
    await nina.page.mouse.up();
    await nina.page.waitForTimeout(40);
  }
  await expect.poll(() => jam<number>(miles.page, 'jam.noteDelays.length')).toBeGreaterThanOrEqual(31);
  const noteDelay = stats(await jam<number[]>(miles.page, '[...jam.noteDelays]'));
  evidence.noteDelayMs = noteDelay;
  expect(noteDelay.median, 'median note delay').toBeLessThan(50);

  // --- Miles's pointer shows on Nina's screen ---
  await miles.page.mouse.move(640, 400);
  await miles.page.mouse.move(660, 420);
  await expect(nina.page.locator('.jam-cursor-name')).toHaveText('Miles');

  // --- A pad Miles adds appears on Nina's sequencer and staff ---
  const before = await lit(nina.page);
  const empty = await miles.page.evaluate(() => [...document.querySelectorAll('.seq-pad')].findIndex(p => !p.hasAttribute('data-on') && !p.hasAttribute('data-tail')));
  const edited = Date.now();
  await pads(miles.page).nth(empty).click();
  await expect(pads(nina.page).nth(empty)).toHaveAttribute('data-on', 'true');
  evidence.padEditVisibleWithinMs = Date.now() - edited;
  await expect(pads(nina.page).nth(empty)).toHaveAttribute('data-peer', 'true'); // Miles has it selected
  expect(await lit(nina.page)).toEqual([...before, empty].sort((x, y) => x - y));
  expect(await lit(miles.page)).toEqual(await lit(nina.page));
  await expect(nina.page.getByText('Advanced editing · edited')).toBeVisible();
  await nina.page.screenshot({ path: `${OUT}/03-pad-edit-and-cursor.png` });

  // --- Transport: Nina presses Play, both loops run on the same clock ---
  await nina.page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(miles.page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect(miles.page.locator('.seq-pad[data-now]')).toHaveCount(1);
  expect(await peak(miles.page, 500), 'the band plays for Miles').toBeGreaterThan(0.01);
  await nina.page.waitForTimeout(2500);
  evidence.playheadGapMs = await playheadGap(nina.page, miles.page);

  // Miles turns the tempo up while it plays; Nina follows and they stay together.
  const tempo = (page: Page) => page.getByRole('slider', { name: 'Tempo' });
  const startTempo = Number(await tempo(nina.page).getAttribute('aria-valuenow'));
  await tempo(miles.page).focus();
  for (let i = 0; i < 12; i++) await miles.page.keyboard.press('ArrowUp');
  await expect(tempo(nina.page)).toHaveAttribute('aria-valuenow', String(startTempo + 12));
  await nina.page.waitForTimeout(2500);
  evidence.playheadGapAfterTempoMs = await playheadGap(nina.page, miles.page);

  // --- Ella joins late: she gets the edit, the tempo and the running loop ---
  let ellaSocket: { page: WebSocketRoute; server: WebSocketRoute } | null = null;
  let blocked = false;
  const ella = await player(browser, 'Ella', ws => {
    if (blocked) { void ws.close(); return; }
    ellaSocket = { page: ws, server: ws.connectToServer() };
  });
  contexts.push(ella.context);
  await ella.page.goto(invite);
  await enter(ella.page);
  await expect(ella.page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect(tempo(ella.page)).toHaveAttribute('aria-valuenow', String(startTempo + 12));
  expect(await lit(ella.page)).toEqual(await lit(nina.page));
  await others(ella.page, ['Nina', 'Miles']);
  await ella.page.waitForTimeout(2500);
  evidence.lateJoinerPlayheadGapMs = await playheadGap(nina.page, ella.page);
  await ella.page.screenshot({ path: `${OUT}/04-late-joiner.png` });

  // --- Ella's connection drops; the room changes without her; she comes back current ---
  blocked = true;
  await ellaSocket!.page.close();
  await ellaSocket!.server.close();
  await expect(ella.page.locator('.jam-status')).toContainText('Reconnecting');
  await others(nina.page, ['Miles']);
  const second = await nina.page.evaluate(() => [...document.querySelectorAll('.seq-pad')].findIndex(p => !p.hasAttribute('data-on') && !p.hasAttribute('data-tail')));
  await pads(nina.page).nth(second).click();
  await expect(pads(miles.page).nth(second)).toHaveAttribute('data-on', 'true');
  await expect(pads(ella.page).nth(second)).not.toHaveAttribute('data-on', 'true');
  blocked = false;
  await expect(ella.page.locator('.jam-status')).toContainText('Live');
  await expect(pads(ella.page).nth(second)).toHaveAttribute('data-on', 'true');
  await others(nina.page, ['Miles', 'Ella']);
  await ella.page.waitForTimeout(2500);
  evidence.afterReconnectPlayheadGapMs = await playheadGap(nina.page, ella.page);
  // Read each still-playing transport against its own room clock in one
  // browser task. Dispatch together and record the actual sampling skew.
  // All pages share Chrome's one audio service: a runner hiccup stalls every
  // AudioContext at once, and a single instant can catch that stall before the
  // 250 ms resync has run. Sync means the room is held to the clock, so read
  // again (up to ~3 s) until every page is within tolerance; keep every reading.
  const sample = () => Promise.all([nina, miles, ella].map(async p => ({
    name: p.name.toLowerCase(),
    ...await jam<{ at: number; seconds: number | null }>(p.page, '({ at: jam.serverNow(), seconds: jam.drift() })'),
  })));
  const readings: Record<string, number | null>[] = [];
  let samples = await sample();
  for (let tries = 0; ; tries++) {
    readings.push(Object.fromEntries(samples.map(s => [s.name, s.seconds])));
    if (tries >= 10 || samples.every(s => s.seconds !== null && Math.abs(s.seconds) < 0.05)) break;
    await nina.page.waitForTimeout(300);
    samples = await sample();
  }
  evidence.driftSecondsVsRoomClock = Object.fromEntries(samples.map(s => [s.name, s.seconds]));
  evidence.driftReadings = readings;
  evidence.sampleRoomTimeMs = Object.fromEntries(samples.map(s => [s.name, s.at]));
  const times = samples.map(s => s.at);
  evidence.sampleSkewMs = Math.max(...times) - Math.min(...times);
  await writeFile(`${OUT}/evidence.json`, JSON.stringify(evidence, null, 2));

  // --- Anyone can stop it for everyone; leaving returns to the solo app ---
  await ella.page.getByRole('button', { name: 'Stop', exact: true }).click();
  for (const p of [nina, miles, ella]) {
    await expect(p.page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    await expect(p.page.locator('.seq-pad[data-now]')).toHaveCount(0);
    expect(await jam(p.page, 'jam.drift()'), `${p.name}: stopped transport has no drift reading`).toBeNull();
  }
  await miles.page.getByRole('button', { name: 'Leave' }).click();
  await expect(miles.page).not.toHaveURL(/room=/);
  await expect(miles.page.getByRole('button', { name: 'Jam together' })).toBeVisible();
  await others(nina.page, ['Ella']);

  // Sync is judged on each transport's distance from the room's clock, which is
  // what the ear hears. The playhead gap is when two pages repaint a pad: on a
  // busy CI runner that wanders by tens of ms, so it only guards against a gross
  // desync (a client playing a different part of the loop).
  for (const [name, seconds] of Object.entries(evidence.driftSecondsVsRoomClock as Record<string, number | null>)) {
    expect(seconds, `${name}: transport is running on the room clock`).not.toBeNull();
    expect(Math.abs(seconds!), `${name}: drift from the room clock (s)`).toBeLessThan(0.05);
  }
  for (const gap of ['playheadGapMs', 'playheadGapAfterTempoMs', 'lateJoinerPlayheadGapMs', 'afterReconnectPlayheadGapMs'] as const) {
    const { steps, median } = evidence[gap] as { steps: number; median: number };
    expect(steps, `${gap}: both playheads moved through shared steps`).toBeGreaterThan(8);
    expect(median, gap).toBeLessThan(250);
  }
  for (const p of [nina, miles, ella]) expect(p.errors, `${p.name}: no uncaught errors`).toEqual([]);

  const videos: Record<string, string> = {};
  for (const p of [nina, miles, ella]) {
    const video = p.page.video();
    await p.context.close();
    if (video) videos[p.name] = await video.path();
  }
  evidence.videos = videos;
  await writeFile(`${OUT}/evidence.json`, JSON.stringify(evidence, null, 2));
  await info.attach('evidence', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  console.log(JSON.stringify(evidence, null, 2));
});

// A full AI band is only kept when it plays the lick's changes; while it plays,
// the app's bass and comp sit out as well. The fixture's band plays the chart's
// roots and thirds, or (scenario band=wrong) every chord a tritone away.
test('ai-full-band-follows-the-chart', async ({ browser, request }) => {
  const solo = await player(browser, 'Solo');
  const band = solo.page.getByRole('button', { name: /AI band|Call the band/ });

  // A band that ignores the chart is turned away, and the built-in band stays.
  expect((await request.post('http://127.0.0.1:4319/__qa/scenario?daily=healthy&band=wrong')).ok()).toBe(true);
  await solo.page.goto('/?band=band');
  await readyLick(solo.page, EXPECTED.daily.title);
  await band.click();
  await expect(solo.page.getByText("The band did not follow this lick's changes. Try again.")).toBeVisible();
  await expect(band).toHaveAttribute('aria-pressed', 'false');
  for (const layer of ['Drums', 'Bass', 'Comp']) await expect(solo.page.getByRole('button', { name: layer })).toBeEnabled();

  // A band that plays the chart is kept, and covers the drums, bass and comp.
  expect((await request.post('http://127.0.0.1:4319/__qa/scenario?daily=healthy&band=follows')).ok()).toBe(true);
  await band.click();
  await expect(solo.page.getByRole('button', { name: 'AI band', pressed: true })).toBeVisible();
  for (const layer of ['Drums', 'Bass', 'Comp']) await expect(solo.page.getByRole('button', { name: layer })).toBeDisabled();
  await solo.page.getByRole('button', { name: 'Loop', exact: true }).click();
  await solo.page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => pilot(solo.page, 3000, 400), { message: 'the band is heard' }).toBeGreaterThan(0.01);
  // The app's bass and comp are silent under a full band, and come back when it goes home.
  const underBand = await hiss(solo.page, 4000, LOW_END);
  await band.click();
  await expect(solo.page.getByRole('button', { name: 'Bass' })).toBeEnabled();
  await expect.poll(() => pilot(solo.page, 3000, 400), { message: 'the band is gone' }).toBeLessThan(0.002);
  const withoutBand = await hiss(solo.page, 4000, LOW_END);
  expect(underBand, "the app's bass and comp sat out under the full band").toBeLessThan(withoutBand / 3);
  expect(solo.errors).toEqual([]);
  await solo.context.close();
});

// The AI band: one player calls it, everyone gets the same drum track on the
// room's clock, the built-in drums stand down while the app's bass and comp keep
// playing the changes, and a new tempo sends it home.
// The loopback fixture stands in for the paid music model (see qa/service.ts).
test('jam-room-ai-band', async ({ browser, request }) => {
  await mkdir(OUT, { recursive: true });
  expect((await request.post('http://127.0.0.1:4319/__qa/scenario?daily=healthy')).ok()).toBe(true);
  const nina = await player(browser, 'Nina');
  await nina.page.goto('/');
  await readyLick(nina.page, EXPECTED.daily.title);
  await nina.page.getByRole('button', { name: 'Jam together' }).click();
  await enter(nina.page);
  const miles = await player(browser, 'Miles');
  await miles.page.goto(nina.page.url());
  await enter(miles.page);
  await others(nina.page, ['Miles']);

  const tempo = (page: Page) => page.getByRole('slider', { name: 'Tempo' });
  const bandOn = (page: Page) => page.getByRole('button', { name: 'AI band', pressed: true });
  await nina.page.getByRole('button', { name: 'Call the band' }).click();
  for (const p of [nina, miles]) await expect(bandOn(p.page)).toBeVisible();
  await expect(miles.page.getByRole('button', { name: 'Drums' })).toBeDisabled();
  // An AI drummer cannot play a wrong note: the app still plays the bass and the chords.
  for (const layer of ['Bass', 'Comp']) await expect(miles.page.getByRole('button', { name: layer })).toBeEnabled();
  expect(await tempo(miles.page).getAttribute('aria-valuenow')).toBe(await tempo(nina.page).getAttribute('aria-valuenow'));
  // The fixture's hats are straight, so the room's swing follows the drummer down to none.
  for (const p of [nina, miles]) await expect(p.page.getByRole('slider', { name: /Swing/ })).toHaveAttribute('aria-valuenow', '0');

  // Miles presses Play: the bed (marked by its 3 kHz pilot tone) plays in both windows.
  expect(await pilot(miles.page, 3000, 300), 'no bed before Play').toBeLessThan(0.002);
  await miles.page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(nina.page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  for (const p of [nina, miles]) {
    await expect.poll(() => pilot(p.page, 3000, 400), { message: `${p.name} hears the band` }).toBeGreaterThan(0.01);
  }
  await miles.page.screenshot({ path: `${OUT}/05-ai-band.png` });
  // The built-in kit sits out while the AI drummer plays: nothing in the hats' band.
  const kitWithBand = await hiss(miles.page, 4000, HATS);
  // The app's bass and comp keep playing the changes: switching them off empties
  // the low end.
  const withBassAndComp = await hiss(miles.page, 4000, LOW_END);
  for (const layer of ['Bass', 'Comp']) await miles.page.getByRole('button', { name: layer }).click();
  await expect(nina.page.getByRole('button', { name: 'Comp' })).toHaveAttribute('aria-pressed', 'false');
  const withoutBassAndComp = await hiss(miles.page, 4000, LOW_END);

  // Any player changing the tempo sends the band home for everyone, mid-loop.
  await tempo(miles.page).focus();
  await miles.page.keyboard.press('ArrowUp');
  for (const p of [nina, miles]) {
    await expect(p.page.getByRole('button', { name: 'Call the band' })).toBeVisible();
    await expect(p.page.getByRole('button', { name: 'Drums' })).toBeEnabled();
    await expect.poll(() => pilot(p.page, 3000, 400), { message: `${p.name}: band gone` }).toBeLessThan(0.002);
    await expect(p.page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  }
  const kitAlone = await hiss(miles.page, 4000, HATS);
  console.log(JSON.stringify({ kitWithBand, kitAlone, withBassAndComp, withoutBassAndComp }));
  expect(withBassAndComp, 'bass and comp play under the AI drummer').toBeGreaterThan(withoutBassAndComp * 3);
  expect(kitWithBand, 'the built-in kit sat out while the band played').toBeLessThan(kitAlone / 3);
  for (const p of [nina, miles]) {
    expect(p.errors, `${p.name}: no uncaught errors`).toEqual([]);
    await p.context.close();
  }
});
