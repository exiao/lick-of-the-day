import { createServer } from 'node:http';
import { SOUL_LICKS } from '../src/utils/soul-licks';
import { SSE_HEADERS, sseData, sseDone } from '../functions/_shared/sse';
import { bedSeconds, cleanBedRequest, type BedRequest } from '../functions/_shared/bed';
import { chordRootPc, chordToneIntervals } from '../src/utils/chords';

// Only this loopback fixture accepts fault injection. No production flags.
const injectHTML = process.env.QA_INJECT_HTML === '1';
let dailyScenario = "healthy";
// "wrong": the fixture's full band plays other chords than the chart it was asked for.
let bandScenario = "follows";
let generation = 0;

// A stand-in for the AI band: a kick on beats one and three with eighth-note
// hats at the asked tempo, beat one at 0.5 s, plus a steady 3 kHz pilot tone so
// a test can tell this audio (and nothing else) is what reaches the speakers.
// The first letter of a bed id says what it is (see bedKind).
const bedId = (kind: string) => (kind === 'drums' ? 'dqafixturebed000' : 'bqafixturebed000');
let bedIdNow = bedId('drums');
let bedWav: Buffer | null = null;
// Drums (kick and straight sixteenth hats) plus a 3 kHz pilot tone. A full band also plays
// the root of each chord of the chart it was asked for, so the app's listener keeps it.
function fixtureBed(wanted: BedRequest): Buffer {
  const bpm = wanted.tempo;
  const seconds = bedSeconds(wanted);
  const rate = 22050;
  const pcm = new Int16Array(Math.round(seconds * rate));
  const beat = 60 / bpm;
  const hit = (at: number, hz: number, decay: number, gain: number) => {
    const start = Math.round(at * rate);
    for (let i = 0; i < rate * 0.2 && start + i < pcm.length; i++) {
      pcm[start + i] += Math.round(32767 * gain * Math.sin((2 * Math.PI * hz * i) / rate) * Math.exp(-i / (rate * decay)));
    }
  };
  for (let b = 0; 0.5 + b * beat < seconds; b++) {
    if (b % 2 === 0) hit(0.5 + b * beat, 55, 0.06, b % 4 === 0 ? 0.6 : 0.4);
    hit(0.5 + b * beat, 6000, 0.008, 0.1);
    hit(0.5 + (b + 0.5) * beat, 6000, 0.008, 0.1);
    // Straight sixteenths too, so a lick whose groove swings on 16ths has an off-beat to hear.
    hit(0.5 + (b + 0.25) * beat, 6000, 0.008, 0.06);
    hit(0.5 + (b + 0.75) * beat, 6000, 0.008, 0.06);
  }
  if (wanted.kind === 'band') {
    const form = wanted.bars * 4;
    // A tritone away from every chord when the scenario says the band ignores the chart.
    const off = bandScenario === 'wrong' ? 6 : 0;
    const roots = wanted.chords.map(c => ({
      beat: (c.bar - 1) * 4 + (c.beat - 1),
      pc: ((chordRootPc(c.chord) ?? 0) + off) % 12,
      third: chordToneIntervals(c.chord)[1] ?? 4,
    })).sort((a, b) => a.beat - b.beat);
    for (let i = Math.round(0.5 * rate); i < pcm.length; i++) {
      const beatInForm = (((i / rate - 0.5) / beat) % form + form) % form;
      const root = roots.filter(r => r.beat <= beatInForm).pop() ?? roots[roots.length - 1];
      if (!root) continue;
      // The root in the bass and the chord's third above middle C.
      pcm[i] += Math.round(32767 * 0.15 * Math.sin((2 * Math.PI * 440 * 2 ** ((36 + root.pc - 69) / 12) * i) / rate));
      pcm[i] += Math.round(32767 * 0.08 * Math.sin((2 * Math.PI * 440 * 2 ** ((60 + ((root.pc + root.third) % 12) - 69) / 12) * i) / rate));
    }
  }
  for (let i = 0; i < pcm.length; i++) pcm[i] += Math.round(32767 * 0.08 * Math.sin((2 * Math.PI * 3000 * i) / rate));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.byteLength, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, Buffer.from(pcm.buffer)]);
}

const server = createServer((req, res) => {
  const path = new URL(req.url || '/', 'http://127.0.0.1:4319').pathname;
  if (path === '/__qa/health') {
    res.end('ready');
  } else if (path === '/__qa/scenario' && req.method === 'POST') {
    const asked = new URL(req.url || '/', 'http://127.0.0.1:4319').searchParams;
    dailyScenario = asked.get('daily') || 'healthy';
    bandScenario = asked.get('band') || 'follows';
    generation = 0;
    res.end('ready');
  } else if (path === '/api/daily' && req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    if (injectHTML || dailyScenario === 'unavailable') {
      res.writeHead(dailyScenario === 'unavailable' ? 503 : 200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body>QA fixture: API returned HTML</body></html>');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(dailyScenario === 'malformed' ? { id: 'broken', title: 'Broken payload', notes: [] } : dailyScenario === 'stale' ? { ...SOUL_LICKS[1].lick, id: '2026-07-14' } : SOUL_LICKS[1].lick));
    }
  } else if (path === '/api/random' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const input = JSON.parse(body);
        if (!['jazz', 'blues', 'funk', 'rnb', 'bossa'].includes(input.genre) || input.bars !== 4) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Expected a supported genre and four bars' }));
          return;
        }
      } catch {
        res.writeHead(400);
        res.end('Invalid JSON');
        return;
      }
      const { id, ...lick } = SOUL_LICKS[generation++ === 0 ? 2 : 1].lick;
      const text = JSON.stringify({ ...lick, id: 'model-supplied-id' });
      res.writeHead(200, SSE_HEADERS);
      res.write(sseData(text.slice(0, text.indexOf('"notes"'))));
      res.end(sseData(text.slice(text.indexOf('"notes"'))) + sseDone(id));
    });
  } else if (path === '/api/bed' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let wanted = null;
      try { wanted = cleanBedRequest(JSON.parse(body)); } catch { /* answered below */ }
      if (!wanted) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid genre, key, tempo, bars or chords' }));
        return;
      }
      bedWav = fixtureBed(wanted);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      bedIdNow = bedId(wanted.kind);
      res.end(JSON.stringify({ id: bedIdNow, bpm: wanted.tempo, kind: wanted.kind }));
    });
  } else if (path === `/api/bed/${bedIdNow}` && req.method === 'GET' && bedWav) {
    res.writeHead(200, { 'Content-Type': 'audio/wav' });
    res.end(bedWav);
  } else {
    res.writeHead(404);
    res.end('Unknown QA fixture route');
  }
});
server.listen(4319, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => { server.closeAllConnections(); server.close(); });
}
