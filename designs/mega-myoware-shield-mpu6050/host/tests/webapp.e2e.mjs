// Browser test of the web app with Playwright (Chromium).
//   node designs/mega-myoware-shield-mpu6050/host/tests/webapp.e2e.mjs [screenshot-dir]
// Serves ../../web, then:
//   1. streams from the built-in demo, records ~3 s, checks the saved
//      recording, its CSV export and a backup/import round trip;
//   1b. records ~11 s of the demo's synthetic walk and checks the gait
//      parameters live, on the saved recording, and in the gait CSV;
//   1c. records the raw 2 kHz EMG and checks the coherence panel and exports;
//   1d. footswitch jacks against the IMU events, live, saved and as CSV;
//   2. replaces navigator.serial with a fake port that answers like the
//      sketch (including the ~2 s silence after a USB reset) to exercise the
//      real Web Serial code path;
//   3. checks phone width has no horizontal scroll, in light and dark.
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '..', '..', 'web');
const shots = process.argv[2];
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = await import('playwright'));
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer(async (req, res) => {
  const path = join(webRoot, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
  try {
    const body = await readFile(path);
    res.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
if (shots) await mkdir(shots, { recursive: true });

const browser = await chromium.launch();
const errors = [];
const watch = (page) => {
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
};
const num = async (page, id) => Number((await page.textContent(`#${id}`)).replace(/[^\d.]/g, ''));

try {
  // ---- 1. demo stream, record, review, export, backup/import ----
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 1000 }, acceptDownloads: true });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(url);
  await page.click('#demo');
  await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Streaming'));
  await page.waitForTimeout(1500);
  const hz = await num(page, 't-rate');
  assert.ok(hz > 150, `demo rate ${hz} Hz`);
  // two EMG jacks
  await page.check('#emg-mask input[value="2"]');
  await page.waitForFunction(() => document.querySelector('#rate-max').textContent.includes('max'));
  await page.fill('#rec-name', 'e2e walk');
  await page.fill('#rec-notes', 'synthetic');
  await page.click('#record');
  await page.waitForTimeout(3200);
  await page.hover('#live-charts canvas', { position: { x: 400, y: 80 } });
  if (shots) await page.screenshot({ path: join(shots, 'live-light.png'), fullPage: true });
  await page.click('#record');
  await page.waitForFunction(() => document.querySelector('#rec-count').textContent === '1');
  await page.click('#tab-recordings');
  await page.click('#rec-rows tr');
  await page.waitForFunction(() => !document.querySelector('#rec-detail').hidden && document.querySelector('#d-meta').textContent.includes('samples'));
  const meta = await page.textContent('#d-meta');
  const samples = Number(meta.match(/([\d,]+) samples/)[1].replace(/,/g, ''));
  assert.ok(samples > 450, `saved ${samples} samples`);
  // drag-zoom on the EMG chart
  const box = await page.locator('#d-charts canvas').first().boundingBox();
  await page.mouse.move(box.x + 120, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 420, box.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.mouse.move(box.x + 300, box.y + 80);
  if (shots) await page.screenshot({ path: join(shots, 'recording-light.png'), fullPage: true });

  const [csvDl] = await Promise.all([page.waitForEvent('download'), page.click('#d-csv')]);
  const csv = await readFile(await csvDl.path(), 'utf8');
  const lines = csv.trim().split('\n');
  const header = lines.find((l) => l.startsWith('time_s'));
  assert.equal(
    header,
    'time_s,seq,flags,A0_counts,A0_volts,A2_counts,A2_volts,imuA_ax_g,imuA_ay_g,imuA_az_g,imuA_gx_dps,imuA_gy_dps,imuA_gz_dps,imuB_ax_g,imuB_ay_g,imuB_az_g,imuB_gx_dps,imuB_gy_dps,imuB_gz_dps',
  );
  const rows = lines.filter((l) => !l.startsWith('#') && l !== header);
  assert.equal(rows.length, samples);
  const mag = rows.map((r) => Math.hypot(...r.split(',').slice(7, 10).map(Number)));
  const sortedMag = mag.slice().sort((a, b) => a - b);
  const medMag = sortedMag[sortedMag.length >> 1];
  assert.ok(medMag > 0.9 && medMag < 1.1, `IMU A |accel| median ${medMag} g`);
  assert.ok(sortedMag[sortedMag.length - 1] > 1.3, 'IMU A sees the walk');

  const [bkDl] = await Promise.all([page.waitForEvent('download'), page.click('#d-backup')]);
  const backupPath = await bkDl.path();
  await page.setInputFiles('#import', backupPath);
  await page.waitForFunction(() => document.querySelector('#rec-count').textContent === '2');
  const meta2 = await page.textContent('#d-meta');
  assert.ok(meta2.includes(`${samples.toLocaleString('en-US')} samples`), meta2);

  page.once('dialog', (d) => d.accept());
  await page.click('#d-delete');
  await page.waitForFunction(() => document.querySelector('#rec-count').textContent === '1');
  await page.click('#tab-live');
  await page.click('#disconnect');
  await ctx.close();

  // ---- 1b. gait analysis, live and on a saved recording ----
  {
    const gctx = await browser.newContext({ viewport: { width: 1360, height: 1000 }, acceptDownloads: true });
    const gp = await gctx.newPage();
    watch(gp);
    await gp.goto(url);
    // a fresh app defaults to the one-IMU shank layout; the ankle checks below need the foot too
    assert.equal(await gp.inputValue('#lg-layout'), 'shank');
    assert.match(await gp.textContent('#live-gait .hint'), /^Shank only/);
    await gp.selectOption('#lg-layout', 'shank-foot');
    await gp.selectOption('#lg-window', '0'); // since Record was pressed
    await gp.fill('#lg-distance', '10');
    await gp.dispatchEvent('#lg-distance', 'change');
    await gp.click('#demo');
    await gp.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Streaming'));
    await gp.fill('#rec-name', 'e2e gait');
    await gp.click('#record');
    // the demo stands for 1.5 s, then walks 12 strides of ~1.1 s
    await gp.waitForTimeout(14000);
    const tileVal = (host, label) =>
      gp.evaluate(
        ([h, l]) => {
          const t = [...document.querySelectorAll(`${h} .gait-tiles .tile`)].find((x) => x.querySelector('.label').textContent === l);
          return Number(t.querySelector('strong').textContent);
        },
        [host, label],
      );
    const liveCad = await tileVal('#live-gait', 'Cadence');
    assert.ok(liveCad > 100 && liveCad < 118, `live cadence ${liveCad}`);
    const liveStance = await gp.textContent('#live-gait .gait-tiles .tile:nth-child(5) strong');
    assert.match(liveStance, /^6\d \/ 3\d$/, `stance/swing ${liveStance}`);
    if (shots) await gp.screenshot({ path: join(shots, 'gait-live.png'), fullPage: true });
    await gp.click('#record');
    await gp.waitForFunction(() => document.querySelector('#rec-count').textContent === '1');
    await gp.click('#tab-recordings');
    await gp.click('#rec-rows tr');
    await gp.waitForFunction(() => document.querySelectorAll('#d-gait .strides tbody tr').length > 0);
    const rowsN = await gp.locator('#d-gait .strides tbody tr').count();
    assert.ok(rowsN >= 6, `${rowsN} strides in the recording (one leg, shank + foot)`);
    const ankleIc = await tileVal('#d-gait', 'Ankle at heel strike');
    assert.ok(Number.isFinite(ankleIc) && Math.abs(ankleIc) < 10, `ankle at heel strike ${ankleIc}`);
    const pushOff = await tileVal('#d-gait', 'Push-off plantarflexion');
    assert.ok(pushOff < -15, `push-off ${pushOff}`);
    assert.ok(await gp.isVisible('#d-gait .gait-cycle svg'), 'gait-cycle ankle curve drawn');
    // EMG: the demo's A0 is a tibialis anterior, peaking just after heel strike
    assert.ok(await gp.isVisible('#d-gait .emg-gait .emg-cycle svg'), 'EMG gait-cycle curve drawn');
    const taPeak = await gp.evaluate(() => {
      const row = [...document.querySelectorAll('#d-gait .emg-gait tbody tr')].find((r) => r.querySelector('th').textContent.startsWith('Peak timing'));
      return Number(row.querySelector('td').textContent.split(' ')[0]);
    });
    assert.ok(taPeak >= 0 && taPeak < 12, `tibialis anterior peak at ${taPeak} % of the cycle`);
    assert.equal(await gp.inputValue('#dg-muscle-0'), 'Tibialis anterior');
    assert.equal(await gp.inputValue('#dg-distance'), '10', 'walk distance saved with the recording');
    const recLen = await tileVal('#d-gait', 'Mean stride length');
    assert.ok(recLen > 0.4 && recLen < 2, `Eq. 4 stride length ${recLen}`);
    const sensorLen = await gp.evaluate(() => {
      const row = [...document.querySelectorAll('#d-gait .gait-table tbody tr')].find((r) => r.querySelector('th').textContent.startsWith('Stride length, sensor'));
      return Number(row.lastElementChild.textContent.split(' ')[0]);
    });
    assert.ok(Math.abs(sensorLen - 1.2) < 0.06, `foot sensor stride length ${sensorLen} (demo walks 1.2 m strides)`);
    await gp.click('#d-gait .strides summary');
    if (shots) await gp.screenshot({ path: join(shots, 'gait-recording.png'), fullPage: true });
    const [gDl] = await Promise.all([gp.waitForEvent('download'), gp.click('#dg-csv')]);
    const gcsv = (await readFile(await gDl.path(), 'utf8')).trim().split('\n');
    assert.ok(gcsv[1].startsWith('leg,imu,stride,hs_s'));
    assert.equal(gcsv.length - 2, rowsN);
    // gaitmap's trained HMM as the stride finder finds the same strides
    await gp.selectOption('#dg-finder', 'hmm');
    // (it only takes whole toe-off-to-toe-off strides, so a recording that
    // stops mid-stride can lose the last one per leg)
    await gp.waitForFunction((n) => {
      const k = document.querySelectorAll('#d-gait .strides tbody tr').length;
      return k >= n - 2 && k <= n && document.querySelector('#dg-finder').value === 'hmm';
    }, rowsN);
    assert.ok(!(await gp.textContent('#d-gait .gait-warn')).includes('51.2'), 'HMM ran (stream above 51.2 samples/s)');
    await gp.selectOption('#dg-finder', 'peaks');
    // a person's own stride length: measured by a counted walk, then used
    await gp.fill('#dg-person', 'Rafi');
    await gp.dispatchEvent('#dg-person', 'change');
    await gp.click('#d-gait .measure summary');
    await gp.fill('#dg-m-dist', '10');
    await gp.fill('#dg-m-steps', '16');
    assert.equal(await gp.textContent('#dg-m-out'), '1.25 m per stride');
    await gp.click('#dg-m-use');
    assert.equal(await gp.inputValue('#dg-stride'), '1.25');
    await gp.fill('#dg-distance', '');
    await gp.dispatchEvent('#dg-distance', 'change');
    await gp.waitForFunction(() => document.querySelector('#d-gait .gait-tiles .tile:nth-child(3) small').textContent.includes('person'));
    assert.equal(await tileVal('#d-gait', 'Mean stride length'), 1.25);
    const people = await gp.evaluate(() => JSON.parse(localStorage.getItem('mega-myoware-prefs')).people);
    assert.deepEqual(people, { Rafi: 1.25 });
    if (shots) await gp.screenshot({ path: join(shots, 'gait-person.png'), fullPage: true });

    // the both-shanks layout is still there; changing a leg re-runs the analysis
    await gp.selectOption('#dg-layout', 'bilateral');
    await gp.selectOption('#dg-side-B', 'off');
    await gp.waitForFunction(() => document.querySelectorAll('#d-gait .gait-table:not(.emg-table) thead th').length === 3);
    await gctx.close();
  }

  // ---- 1c. raw 2 kHz EMG: record, coherence between two jacks, exports ----
  {
    const cctx = await browser.newContext({ viewport: { width: 1360, height: 1000 }, acceptDownloads: true });
    const cp = await cctx.newPage();
    watch(cp);
    await cp.goto(url);
    await cp.click('#demo');
    await cp.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Streaming'));
    await cp.check('#emg-mask input[value="2"]');
    await cp.waitForFunction(() => !document.querySelector('#raw-emg-box').hidden && !document.querySelector('#raw-emg').disabled);
    await cp.check('#raw-emg');
    await cp.waitForFunction(() => /^(19|20)\d\d samples\/s · \d+ lost/.test(document.querySelector('#raw-emg-stat').textContent), null, { timeout: 8000 });
    await cp.fill('#rec-name', 'e2e raw');
    await cp.click('#record');
    assert.ok(await cp.isDisabled('#raw-emg'), 'raw toggle locked while recording');
    await cp.waitForTimeout(16000); // stand 1.5 s, then 12 strides
    await cp.click('#record');
    await cp.waitForFunction(() => document.querySelector('#rec-count').textContent === '1');
    await cp.click('#tab-recordings');
    await cp.click('#rec-rows tr');
    await cp.waitForFunction(() => !document.querySelector('#rec-detail').hidden && document.querySelector('#d-meta').textContent.includes('raw EMG'));
    const rmeta = await cp.textContent('#d-meta');
    // the demo drops 0.2 % of its frames on purpose, and their raw samples go with them
    const rm = rmeta.match(/raw EMG 2000 Hz: ([\d,]+) samples, ([\d,]+) lost/);
    const rawN = Number(rm[1].replace(/,/g, ''));
    const rawLost = Number(rm[2].replace(/,/g, ''));
    const durS = Number(rmeta.match(/\(([\d.]+) s\)/)[1]);
    assert.ok(Math.abs(rawN + rawLost - durS * 2000) < 40, `${rawN} + ${rawLost} raw samples in ${durS} s`);
    assert.ok(rawLost < 0.02 * rawN, `${rawLost} of ${rawN} raw samples lost`);
    const cohRow = (name) =>
      cp.evaluate((n) => {
        const tr = [...document.querySelectorAll('.coh-table tbody tr')].find((r) => r.querySelector('th').textContent.startsWith(n));
        return tr ? tr.querySelector('td').textContent : null;
      }, name);
    // whole recording: the demo's A0 and A2 (two sites, one muscle) share a 20-30 Hz rhythm
    await cp.selectOption('#dc-phase', 'all');
    const segs = Number(await cohRow('Segments averaged'));
    assert.ok(segs >= 25, `${segs} segments`);
    const limit = Number(await cohRow('95 % chance limit'));
    const peak = (await cohRow('Peak in band')).match(/([\d.]+) at ([\d.]+) Hz/).slice(1).map(Number);
    assert.ok(peak[0] > 3 * limit && peak[1] >= 18 && peak[1] <= 32, `peak ${peak[0]} at ${peak[1]} Hz, limit ${limit}`);
    // (the demo's rhythm is narrow-band, so its lag plot has near-equal peaks one period apart; the lag itself is unit-tested)
    assert.match(await cohRow('Lag of the shared part'), /-?[\d.]+ ms \(size [\d.]+\)/);
    // swing only: fewer segments, taken from the gait events
    await cp.selectOption('#dc-phase', 'swing');
    const swingSegs = Number(await cohRow('Segments averaged'));
    assert.ok(swingSegs >= 3 && swingSegs < segs, `${swingSegs} swing segments`);
    if (shots) await cp.locator('#d-coh').screenshot({ path: join(shots, 'coherence.png') });

    const [rawDl] = await Promise.all([cp.waitForEvent('download'), cp.click('#d-raw-csv')]);
    const rawCsv = (await readFile(await rawDl.path(), 'utf8')).trim().split('\n').filter((l) => !l.startsWith('#'));
    assert.equal(rawCsv[0], 'time_s,sample,A0_counts,A2_counts');
    assert.equal(rawCsv.length - 1, rawN);
    const r0 = rawCsv[1].split(',').map(Number);
    const r9 = rawCsv[2001].split(',').map(Number);
    assert.ok(Math.abs(r0[0]) < 0.02, `raw EMG starts at ${r0[0]} s`);
    assert.ok(r9[1] - r0[1] >= 2000 && Math.abs(r9[0] - r0[0] - (r9[1] - r0[1]) / 2000) < 1e-4, 'time follows the sample index');
    assert.ok(r0[2] > 1500 && r0[2] < 2600, `mid-scale counts ${r0[2]}`);
    const [cohDl] = await Promise.all([cp.waitForEvent('download'), cp.click('#dc-csv')]);
    const cohCsv = await readFile(await cohDl.path(), 'utf8');
    assert.ok(cohCsv.includes('frequency_hz,coherence,phase_rad') && cohCsv.includes('lag_ms,cumulant'));

    // backup and import keep the raw EMG
    const [bk] = await Promise.all([cp.waitForEvent('download'), cp.click('#d-backup')]);
    await cp.setInputFiles('#import', await bk.path());
    await cp.waitForFunction(() => document.querySelector('#rec-count').textContent === '2');
    await cp.waitForFunction((n) => document.querySelector('#d-meta').textContent.includes(`raw EMG 2000 Hz: ${n.toLocaleString('en-US')} samples`), rawN);
    assert.ok(!(await cp.isHidden('#d-coh .coh')));
    await cp.click('#tab-live');
    await cp.click('#disconnect');
    await cctx.close();
  }

  // ---- 1d. footswitches on jacks A4 and A5 against the IMU events ----
  {
    const fctx = await browser.newContext({ viewport: { width: 1360, height: 1000 }, acceptDownloads: true });
    const fp = await fctx.newPage();
    watch(fp);
    await fp.goto(url);
    await fp.selectOption('#lg-window', '0');
    await fp.click('#demo');
    await fp.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Streaming'));
    // choosing a jack for a switch enables that jack
    await fp.selectOption('#lg-fsw-heel', '4');
    await fp.selectOption('#lg-fsw-toe', '5');
    await fp.waitForFunction(() => document.querySelector('#emg-mask input[value="4"]').checked && document.querySelector('#emg-mask input[value="5"]').checked);
    await fp.fill('#rec-name', 'e2e footswitch');
    await fp.click('#record');
    await fp.waitForTimeout(13000);
    await fp.waitForFunction(() => !document.querySelector('#live-gait .fsw-gait .table-scroll').hidden);
    await fp.click('#record');
    await fp.waitForFunction(() => document.querySelector('#rec-count').textContent === '1');
    await fp.click('#tab-recordings');
    await fp.click('#rec-rows tr');
    await fp.waitForFunction(() => document.querySelectorAll('#d-gait .fsw-table tbody tr').length > 0);
    const fswRow = (name) =>
      fp.evaluate((n) => {
        const tr = [...document.querySelectorAll('#d-gait .fsw-table tbody tr')].find((r) => r.querySelector('th').textContent.startsWith(n));
        return [...tr.querySelectorAll('td')].map((td) => td.textContent);
      }, name);
    const pairs = (await fswRow('Pairs compared')).map(Number);
    assert.ok(pairs[0] >= 6 && pairs[1] >= 5, `pairs ${pairs}`);
    // the demo's switches close 15 ms before the IMU heel strike and open 25 ms after its toe-off
    const diff = (await fswRow('Mean difference')).map((x) => Number(x.split(' ')[0]));
    assert.ok(Math.abs(diff[0] - 15) <= 8, `heel strike difference ${diff[0]} ms`);
    assert.ok(Math.abs(diff[1] + 25) <= 8, `toe-off difference ${diff[1]} ms`);
    assert.deepEqual((await fswRow('Switch events the IMU missed')).slice(0, 2), ['0', '0']);
    assert.match(await fp.textContent('#dg-fsw-contact'), /^Heel first: \d+ \(100 %\)/);
    // the switch jacks are not treated as muscles
    assert.equal(await fp.locator('#d-gait .emg-table thead th').count(), 2);
    if (shots) await fp.locator('#d-gait .fsw-gait').screenshot({ path: join(shots, 'footswitch.png') });
    const [fdl] = await Promise.all([fp.waitForEvent('download'), fp.click('#dg-fsw-csv')]);
    const fcsv = (await readFile(await fdl.path(), 'utf8')).trim().split('\n');
    assert.match(fcsv[0], /^# IMU gait events against footswitches for e2e footswitch/);
    assert.equal(fcsv[1].split(',')[4], 'hs_diff_ms');
    assert.ok(fcsv.length - 2 >= 5 && fcsv[2].startsWith('1,heel,'));
    await fp.click('#tab-live');
    await fp.click('#disconnect');
    await fctx.close();
  }

  // ---- 2. fake Web Serial port that behaves like the sketch over USB ----
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page2 = await ctx2.newPage();
  watch(page2);
  await page2.addInitScript(() => {
    const written = [];
    window.__serialWrites = written;
    const port = {
      opts: null,
      getInfo: () => ({ usbVendorId: 0x2341, usbProductId: 0x0042 }),
      async open(opts) {
        this.opts = opts;
        const { DemoTransport } = await import('/demo.js');
        const dev = new DemoTransport({ baud: opts.baudRate });
        let ctrl;
        this.readable = new ReadableStream({ start: (c) => (ctrl = c) });
        dev.onBytes = (b) => ctrl.enqueue(b);
        // A USB open resets the Mega. Its stk500v2 bootloader waits ~1 s for
        // an upload and starts again on every byte it receives, so the sketch
        // (and its banner) only starts once the line has been quiet for 1 s,
        // and never sooner than 1.6 s after the open.
        const openedAt = performance.now();
        let lastRx = openedAt;
        const boot = setInterval(() => {
          const now = performance.now();
          if (now - openedAt > 1600 && now - lastRx > 1000) {
            clearInterval(boot);
            dev.open();
          }
        }, 50);
        this.writable = new WritableStream({
          // Real serial writes complete asynchronously; a second getWriter()
          // while one is pending throws, as in Chrome.
          write: async (chunk) => {
            await new Promise((r) => setTimeout(r, 15));
            const text = new TextDecoder().decode(chunk);
            written.push(text);
            if (dev.timer) dev.write(text);
            else lastRx = performance.now(); // swallowed by the bootloader
          },
        });
        this.dev = dev;
      },
      async close() {
        await this.dev.close();
      },
    };
    Object.defineProperty(navigator, 'serial', { value: { requestPort: async () => port } });
  });
  await page2.goto(url);
  // A saved jack choice makes connect() send e<mask> right before s.
  await page2.check('#emg-mask input[value="1"]');
  await page2.click('#connect');
  await page2.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Streaming'), null, { timeout: 10000 });
  await page2.waitForTimeout(1200);
  assert.ok((await num(page2, 't-rate')) > 150);
  assert.equal(await page2.textContent('#t-link'), 'USB');
  const writes = await page2.evaluate(() => window.__serialWrites.join(''));
  assert.ok(writes.includes('?\n') && writes.includes('s\n'), JSON.stringify(writes));
  await page2.fill('#rate', '50');
  await page2.click('#rate-apply');
  await page2.waitForFunction(() => document.querySelector('#t-rate-sub').textContent === 'target 50 Hz');
  await page2.waitForTimeout(2500);
  const slow = await num(page2, 't-rate');
  assert.ok(slow > 40 && slow < 60, `rate after r50: ${slow}`);
  await page2.click('#disconnect');
  await page2.waitForFunction(() => window.__serialWrites.join('').includes('x\n'), null, { timeout: 2000 });
  await ctx2.close();

  // ---- 2b. Wi-Fi: a fake WebSocket that behaves like the ESP32 bridge ----
  const ctxW = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pw = await ctxW.newPage();
  watch(pw);
  await pw.addInitScript(() => {
    window.__wsLog = [];
    window.WebSocket = class {
      constructor(url) {
        window.__wsLog.push(`open ${url}`);
        this.readyState = 0;
        import('/demo.js').then(({ DemoTransport }) => {
          this.dev = new DemoTransport({ baud: 500000 });
          // the bridge batches the Mega's bytes into ~8 ms messages
          let pending = [];
          this.dev.onBytes = (b) => pending.push(...b);
          this.flush = setInterval(() => {
            if (!pending.length || this.readyState !== 1) return;
            const buf = new Uint8Array(pending).buffer;
            pending = [];
            this.onmessage?.({ data: buf });
          }, 8);
          this.dev.open();
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(b) {
        const text = new TextDecoder().decode(b);
        window.__wsLog.push(text);
        this.dev.write(text);
      }
      close() {
        clearInterval(this.flush);
        this.dev.close();
        this.readyState = 3;
        window.__wsLog.push('closed');
        this.onclose?.({ code: 1000 });
      }
    };
  });
  await pw.goto(url);
  await pw.fill('#wifi-host', '192.168.4.1');
  await pw.click('#wifi-connect');
  await pw.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Streaming'), null, { timeout: 10000 });
  await pw.waitForTimeout(1200);
  assert.equal(await pw.textContent('#t-link'), 'Wi-Fi');
  assert.ok((await num(pw, 't-rate')) > 200, 'full rate over the 500000 baud bridge');
  assert.ok(await pw.isHidden('#wifi-box'));
  await pw.click('#disconnect');
  const wsLog = await pw.evaluate(() => window.__wsLog);
  assert.equal(wsLog[0], 'open ws://192.168.4.1/ws');
  assert.ok(wsLog.includes('?\n') && wsLog.includes('s\n') && wsLog.includes('x\n') && wsLog.at(-1) === 'closed', JSON.stringify(wsLog));
  assert.equal(await pw.evaluate(() => JSON.parse(localStorage.getItem('mega-myoware-prefs')).wifiHost), '192.168.4.1');
  await ctxW.close();

  // ---- 3. phone width, light and dark ----
  for (const scheme of ['light', 'dark']) {
    const ctx3 = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: scheme, isMobile: true, hasTouch: true });
    const p = await ctx3.newPage();
    watch(p);
    await p.goto(url);
    await p.click('#demo');
    await p.waitForTimeout(1500);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(overflow, 0, `${scheme} phone overflow ${overflow}px`);
    if (shots) await p.screenshot({ path: join(shots, `phone-${scheme}.png`), fullPage: true });
    if (scheme === 'dark') {
      await p.setViewportSize({ width: 1360, height: 1000 });
      await p.waitForTimeout(400);
      if (shots) await p.screenshot({ path: join(shots, 'live-dark.png') });
    }
    await ctx3.close();
  }

  assert.deepEqual(errors, []);
  console.log('webapp e2e: all checks passed');
} finally {
  await browser.close();
  server.close();
}
