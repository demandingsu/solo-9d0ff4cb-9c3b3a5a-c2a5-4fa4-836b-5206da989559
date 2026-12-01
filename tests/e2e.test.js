/*
 * End-to-end self-test against a running Flask server.
 * Requires: PLAYWRIGHT_BROWSERS_PATH set when browsers live outside ~/.cache.
 * Run: BASE_URL=http://127.0.0.1:8000 node tests/e2e.test.js
 */
'use strict';

const { chromium } = require('/tmp/pw/node_modules/playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8000';
let passed = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('  ok - ' + name);
  } else {
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.log('  FAIL - ' + name + (extra ? ' :: ' + extra : ''));
  }
}

// Concatenate the visible text of a screen page, dropping marker tag text.
async function visibleText(page) {
  return page.evaluate(() => {
    const root = document.getElementById('page');
    const clone = root.cloneNode(true);
    clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
    return clone.textContent;
  });
}

async function pageCount(page) {
  return page.evaluate(() => window.__reader.state.pages.length);
}

async function currentIndex(page) {
  return page.evaluate(() => window.__reader.state.index);
}

// Build a tiny PCM WAV (mono, 8kHz, 12s) as a browser File, pick it as the
// local recording, fill the timing rows and enter follow mode.
async function startFollow(page, map) {
  await page.evaluate(async (m) => {
    const r = window.__reader;
    r.setAudioFile(await (async () => {
      const rate = 8000, dur = 12, n = rate * dur;
      const buf = new ArrayBuffer(44 + n * 2);
      const dv = new DataView(buf);
      const ws = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
      ws(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); ws(8, 'WAVE');
      ws(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true); dv.setUint32(24, rate, true);
      dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
      ws(36, 'data'); dv.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), true);
      return new File([buf], 'follow-demo.wav', { type: 'audio/wav' });
    })());
    Object.entries(m).forEach(([num, sec]) => r.setTiming(Number(num), sec));
    r.startFollow();
    // wait for metadata + initial seek to settle
    await new Promise((res) => setTimeout(res, 600));
  }, map);
}

async function followInfo(page) {
  return page.evaluate(() => {
    const s = window.__reader.state;
    if (!s.follow) return null;
    const a = s.follow.audio;
    return {
      active: !!s.follow,
      currentPage: s.follow.currentPage,
      pending: s.follow.pending,
      paused: a.paused,
      t: a.currentTime,
      idx: s.index,
      barHidden: document.getElementById('followBar').hidden
    };
  });
}

// Wait until the read-along locate machinery reports no pending seek.
async function waitSettled(page) {
  await page.waitForFunction(() => {
    const f = window.__reader.state.follow;
    return !f || (!f.pending && !f.audio.seeking);
  }, null, { timeout: 5000 });
  await page.waitForTimeout(60);
}

async function screenSignature(page) {
  return page.evaluate(() => {
    const s = window.__reader.state;
    return { idx: s.index, anchor: s.anchor, page: JSON.stringify(s.pages[s.index]) };
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => failures.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') failures.push('console: ' + m.text()); });

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });

  // load the shipped sample via the API + reader entry point
  const sample = await (await fetch(BASE + '/api/sample')).text();
  await page.evaluate((t) => window.__reader.loadText(t), sample);
  await page.waitForTimeout(150);

  /* ---------- 1. pagination sanity: pages exist, coverage no dup/no gap ---------- */
  const layoutInfo = await page.evaluate(() => {
    const s = window.__reader.state;
    const pages = s.pages;
    let noGap = true;
    for (let i = 1; i < pages.length; i++) {
      if (pages[i].start !== pages[i - 1].end) noGap = false;
    }
    const lastEnd = pages[pages.length - 1].end;
    return {
      n: pages.length,
      first: pages[0].start,
      lastEnd,
      total: s.parsed.length,
      noGap,
      startsSorted: pages.every((p, i) => i === 0 || p.start > pages[i - 1].start)
    };
  });
  ok('paginated into multiple screen pages', layoutInfo.n > 1, JSON.stringify(layoutInfo));
  ok('pages start at offset 0 and end exactly at EOF', layoutInfo.first === 0 && layoutInfo.lastEnd === layoutInfo.total);
  ok('page intervals have no gap and no overlap', layoutInfo.noGap && layoutInfo.startsSorted);

  /* ---------- 2. every screen page: rendered text equals the offsets it claims ---------- */
  const renderChecks = await page.evaluate(async () => {
    const s = window.__reader;
    const C = s.core;
    const all = [];
    // rebuild the full visible string from paragraphs
    const full = s.state.parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
    for (let i = 0; i < s.state.pages.length; i++) {
      s.go(i - s.state.index); // walk to page i
      await new Promise((r) => setTimeout(r, 0));
      const pg = s.state.pages[s.state.index];
      const clone = document.getElementById('page').cloneNode(true);
      clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
      const shown = clone.textContent;
      const expected = full.slice(pg.start, pg.end);
      all.push({ i, match: shown === expected, shownLen: shown.length, wantLen: expected.length });
    }
    return all;
  });
  ok('every screen page renders exactly its [start,end) slice',
    renderChecks.every((r) => r.match),
    JSON.stringify(renderChecks.find((r) => !r.match)));
  // concatenation equals whole text -> 不重不漏
  const concat = await page.evaluate(async () => {
    const s = window.__reader;
    let out = '';
    for (let i = 0; i < s.state.pages.length; i++) {
      s.go(i - s.state.index);
      await new Promise((r) => setTimeout(r, 0));
      const clone = document.getElementById('page').cloneNode(true);
      clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
      out += clone.textContent;
    }
    const full = s.state.parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
    return { equal: out === full, outLen: out.length, fullLen: full.length };
  });
  ok('concatenation of all screen pages equals the full text (不重不漏)', concat.equal,
    `len ${concat.outLen} vs ${concat.fullLen}`);

  /* ---------- 3. jump by printed page number ---------- */
  await page.evaluate(() => window.__reader.go(-window.__reader.state.index)); // back to first
  await page.fill('#jumpInput', '3');
  await page.click('#btnJump');
  await page.waitForTimeout(100);
  const jump3 = await page.evaluate(() => {
    const s = window.__reader.state;
    const marker = s.parsed.markers.find((m) => m.num === 3);
    const pg = s.pages[s.index];
    return { offset: marker.offset, pageStart: pg.start, pageEnd: pg.end, anchor: s.anchor };
  });
  ok('jump to printed p3 opens the screen page containing p3 first char',
    jump3.pageStart <= jump3.offset && jump3.offset < jump3.pageEnd && jump3.anchor === jump3.pageStart,
    JSON.stringify(jump3));
  const firstChar3 = await page.evaluate(() => {
    const s = window.__reader.state;
    const m = s.parsed.markers.find((x) => x.num === 3);
    const full = s.parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
    return full[m.offset];
  });
  const shown3 = (await visibleText(page)).trimStart();
  ok('p3 screen renders from the printed page first char (page start == marker offset)',
    shown3.startsWith(firstChar3),
    `first=${firstChar3} shown=${shown3.slice(0, 6)}`);
  const breakTags = await page.locator('.pbreak-tag').allTextContents();
  ok('printed break marker for p3 is shown on the page', breakTags.some((t) => t.includes('3')), JSON.stringify(breakTags));
  // the flash animation must target the requested printed page, not just the first marker
  await page.fill('#jumpInput', '4');
  await page.click('#btnJump');
  await page.waitForTimeout(100);
  const flashNum = await page.evaluate(() => {
    const f = document.querySelector('.pbreak.flash');
    return f ? f.getAttribute('data-num') : null;
  });
  ok('jump highlights exactly the requested printed-page marker (p4)', flashNum === '4', 'flash=' + flashNum);

  /* ---------- 4. missing page number: stay where you are ---------- */
  const before = await screenSignature(page);
  await page.fill('#jumpInput', '99');
  await page.click('#btnJump');
  await page.waitForTimeout(300);
  const after = await screenSignature(page);
  ok('missing printed page 99 leaves reader on the same page',
    JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }));
  const toastText = await page.locator('#toast').textContent();
  ok('toast explains the page number was not found', /找不到/.test(toastText), toastText);

  // a number input cannot carry non-numeric text; simulate empty submit (parseInt -> NaN)
  await page.fill('#jumpInput', '');
  await page.click('#btnJump');
  await page.waitForTimeout(100);
  const after2 = await screenSignature(page);
  ok('empty page number also leaves reader in place', JSON.stringify(after2) === JSON.stringify(after));

  /* ---------- 5. round trip: next then prev restores exactly the same page ---------- */
  const sigBefore = await screenSignature(page);
  const textBefore = await visibleText(page);
  await page.click('#btnNext');
  await page.waitForTimeout(80);
  const moved = await currentIndex(page);
  await page.click('#btnPrev');
  await page.waitForTimeout(80);
  const sigAfter = await screenSignature(page);
  const textAfter = await visibleText(page);
  ok('next-page actually moved forward', moved === sigBefore.idx + 1);
  ok('prev returns to the exact same page (same index/anchor/page interval)',
    JSON.stringify(sigBefore) === JSON.stringify(sigAfter));
  ok('returned page shows identical text', textBefore === textAfter);

  // multi-step round trip from first to last and back
  await page.evaluate(() => { const s = window.__reader; s.go(-s.state.index); });
  const firstSig = await screenSignature(page);
  const n = await pageCount(page);
  for (let i = 0; i < n - 1; i++) await page.click('#btnNext');
  await page.waitForTimeout(50);
  ok('reached last screen page', (await currentIndex(page)) === n - 1);
  for (let i = 0; i < n - 1; i++) await page.click('#btnPrev');
  await page.waitForTimeout(50);
  ok('walk back to first restores the exact first page',
    JSON.stringify(await screenSignature(page)) === JSON.stringify(firstSig));

  /* ---------- 6. reflow: font size / area change keeps current first char on screen ----------
   * Invariant: the char that was the first visible char before a reflow must
   * (a) still be on the screen page afterwards, and (b) the new page must start
   * at that char's line start in the NEW layout. Line breaks themselves change
   * with width/font, so the line start is recomputed from the new line list.
   */
  async function anchorInvariants(label, oldFirstVisible) {
    const info = await page.evaluate((oldFirst) => {
      const s = window.__reader.state;
      const pg = s.pages[s.index];
      const lineStarts = new Set(s.lines.filter((L) => !L.blank).map((L) => L.start));
      return {
        pageStart: pg.start,
        anchor: s.anchor,
        onScreen: pg.start <= oldFirst && oldFirst < pg.end,
        startIsLineStart: lineStarts.has(pg.start),
        anchorEqualsStart: s.anchor === pg.start
      };
    }, oldFirstVisible);
    ok(label + ': old first char stays on screen', info.onScreen, JSON.stringify(info));
    ok(label + ': new page start is a valid line start and equals the anchor',
      info.startIsLineStart && info.anchorEqualsStart, JSON.stringify(info));
  }

  await page.evaluate(() => window.__reader.jump(4)); // go somewhere mid-book
  await page.waitForTimeout(100);
  const firstVisibleBeforeFont = await page.evaluate(
    () => window.__reader.state.pages[window.__reader.state.index].start);

  await page.click('#btnFontPlus');
  await page.click('#btnFontPlus');
  await page.waitForTimeout(300); // allow rAF relayout
  await anchorInvariants('font growth', firstVisibleBeforeFont);

  // resize the reading area (viewport change), same invariant
  const firstVisibleBeforeResize = await page.evaluate(
    () => window.__reader.state.pages[window.__reader.state.index].start);
  await page.setViewportSize({ width: 900, height: 700 });
  await page.waitForTimeout(400);
  await anchorInvariants('area resize', firstVisibleBeforeResize);

  // still full coverage after reflow
  const reflowCoverage = await page.evaluate(() => {
    const pages = window.__reader.state.pages;
    for (let i = 1; i < pages.length; i++) if (pages[i].start !== pages[i - 1].end) return false;
    return pages[0].start === 0 && pages[pages.length - 1].end === window.__reader.state.parsed.length;
  });
  ok('after reflow, pages still cover all chars without gap/overlap', reflowCoverage);

  // round trip still exact under the new layout
  const rSig = await screenSignature(page);
  await page.click('#btnNext');
  await page.waitForTimeout(80);
  await page.click('#btnPrev');
  await page.waitForTimeout(80);
  ok('round trip stays exact after reflow', JSON.stringify(await screenSignature(page)) === JSON.stringify(rSig));

  /* ---------- 7. all printed markers remain visible somewhere across pages ---------- */
  const markerCoverage = await page.evaluate(async () => {
    const s = window.__reader;
    const seen = new Set();
    for (let i = 0; i < s.state.pages.length; i++) {
      s.go(i - s.state.index);
      await new Promise((r) => setTimeout(r, 0));
      document.querySelectorAll('.pbreak-tag').forEach((t) => {
        const m = t.textContent.match(/第\s*(\d+)\s*页/);
        if (m) seen.add(Number(m[1]));
      });
    }
    const expected = s.state.parsed.markers.map((m) => m.num);
    return { seen: [...seen].sort((a, b) => a - b), expected };
  });
  ok('all 5 printed-page markers rendered across screen pages (p5 is EOF tail)',
    markerCoverage.expected.every((x) => markerCoverage.seen.includes(x)),
    JSON.stringify(markerCoverage));

  /* ---------- 8. mixed CN/EN: English words never split mid-word by our spans ---------- */
  const wordCheck = await page.evaluate(async () => {
    const s = window.__reader;
    s.go(-s.state.index);
    await new Promise((r) => setTimeout(r, 0));
    // every .ch span containing letters must contain a whole contiguous latin run
    const bad = [];
    document.querySelectorAll('#page .ch').forEach((sp) => {
      if (/[A-Za-z]/.test(sp.textContent) && !/^[A-Za-z0-9’'.-]+$/.test(sp.textContent)) {
        // a latin char must not share a span with CJK; spans are per code point anyway
        bad.push(sp.textContent);
      }
    });
    return { bad, sample: document.getElementById('page').textContent.slice(0, 40) };
  });
  ok('per-char spans keep latin letters isolated from CJK chars', wordCheck.bad.length === 0,
    JSON.stringify(wordCheck.bad));

  /* ---------- 9. read-along: recording drives page flips ---------- */

  // timing map: p1=0, p2=2, p3=4, p4=6, p5=8 (page 2's row will be blanked later)
  await startFollow(page, { 1: 0, 2: 2, 3: 4, 4: 6, 5: 8 });
  let info = await followInfo(page);
  ok('start follow: bar visible, first page open, recording paused at 0',
    info && info.barHidden === false && info.currentPage === 1 && info.paused === true && info.t === 0,
    JSON.stringify(info));
  const p1Idx = await currentIndex(page);
  ok('start follow: text screen opens the printed p1 first-char page',
    (await page.evaluate(() => {
      const s = window.__reader.state;
      const m = s.parsed.markers.find((x) => x.num === 1);
      const pg = s.pages[s.index];
      return pg.start <= m.offset && m.offset < pg.end;
    })), 'idx=' + p1Idx);

  // timeupdate crossing a marker flips the text; staying inside a segment does not
  await page.evaluate(() => {
    const a = window.__reader.state.follow.audio;
    a.currentTime = 1.0; a.dispatchEvent(new Event('timeupdate'));
  });
  await page.waitForTimeout(60);
  ok('timeupdate inside segment p1 keeps the same printed page',
    (await followInfo(page)).currentPage === 1);
  await page.evaluate(() => {
    const a = window.__reader.state.follow.audio;
    a.currentTime = 2.0; a.dispatchEvent(new Event('timeupdate'));
  });
  await page.waitForTimeout(60);
  info = await followInfo(page);
  ok('timeupdate at p2 marker flips to printed p2', info.currentPage === 2, JSON.stringify(info));
  const p2MarkerOn = await page.evaluate(() => {
    const s = window.__reader.state;
    const m = s.parsed.markers.find((x) => x.num === 2);
    const pg = s.pages[s.index];
    return pg.start <= m.offset && m.offset < pg.end;
  });
  ok('flipped screen page contains the p2 first char', p2MarkerOn);

  // jump by printed page number while paused: recording moves, pause state kept
  const pausedBefore = (await followInfo(page)).paused;
  await page.fill('#jumpInput', '4');
  await page.click('#btnJump');
  await waitSettled(page);
  info = await followInfo(page);
  ok('jump to p4 while following: recording seeks to p4 start (6s), stays paused',
    info.currentPage === 4 && Math.abs(info.t - 6) < 0.05 && info.paused === pausedBefore,
    JSON.stringify(info));
  const p4MarkerOn = await page.evaluate(() => {
    const s = window.__reader.state;
    const m = s.parsed.markers.find((x) => x.num === 4);
    const pg = s.pages[s.index];
    return pg.start <= m.offset && m.offset < pg.end;
  });
  ok('after settle, text shows the p4 first-char page', p4MarkerOn);

  // play state is preserved across a jump as well
  const playPromise = page.evaluate(() => window.__reader.state.follow.audio.play());
  await page.waitForTimeout(120);
  ok('recording can play during follow mode', (await followInfo(page)).paused === false);
  await page.fill('#jumpInput', '3');
  await page.click('#btnJump');
  await waitSettled(page);
  info = await followInfo(page);
  ok('jump to p3 while playing: seeks to 4s and keeps playing',
    info.currentPage === 3 && Math.abs(info.t - 4) < 0.05 && info.paused === false,
    JSON.stringify(info));
  await page.evaluate(() => window.__reader.state.follow.audio.pause());

  /* ---------- 10. progress bar: paused drag locates text, gap keeps previous page ---------- */

  // blank page 2's timing: a drop between p1(0) and p3(4) must resolve to p1
  await page.evaluate(() => window.__reader.exitFollow());
  await page.waitForTimeout(80);
  ok('exit follow hides the bar', (await followInfo(page)) === null);
  await page.evaluate(() => {
    const r = window.__reader;
    // explicitly clear every row first, then configure without p2
    r.state.parsed.markers.forEach((m) => r.setTiming(m.num, null));
  });
  await startFollow(page, { 1: 0, 3: 4, 4: 6, 5: 8 }); // p2 row stays blank
  // drop at 3s -> between p1 and p3 markers -> previous marker p1
  const dur = await page.evaluate(() => window.__reader.state.follow.audio.duration);
  await page.evaluate((d) => {
    const bar = document.getElementById('seekBar');
    bar.value = String((3 / d) * 100);
    bar.dispatchEvent(new Event('input', { bubbles: true }));
    bar.dispatchEvent(new Event('change', { bubbles: true }));
  }, dur);
  await waitSettled(page);
  info = await followInfo(page);
  ok('paused progress drag into a gap flips to the previous marker page (p1)',
    info.currentPage === 1 && info.paused === true && Math.abs(info.t - 3) < 0.05,
    JSON.stringify(info));
  // drop exactly at p4 marker
  await page.evaluate((d) => {
    const bar = document.getElementById('seekBar');
    bar.value = String((6 / d) * 100);
    bar.dispatchEvent(new Event('input', { bubbles: true }));
    bar.dispatchEvent(new Event('change', { bubbles: true }));
  }, dur);
  await waitSettled(page);
  info = await followInfo(page);
  ok('progress drag exactly on p4 marker flips to p4',
    info.currentPage === 4 && Math.abs(info.t - 6) < 0.05, JSON.stringify(info));

  /* ---------- 11. page number without configured timing: nothing moves ---------- */

  const sigBeforeDrag = await screenSignature(page);
  const tBefore = (await followInfo(page)).t;
  await page.fill('#jumpInput', '2'); // p2 timing row is blank
  await page.click('#btnJump');
  await page.waitForTimeout(250);
  info = await followInfo(page);
  ok('jump to unconfigured p2: recording time unchanged', Math.abs(info.t - tBefore) < 0.001,
    JSON.stringify(info));
  ok('jump to unconfigured p2: text screen unchanged',
    JSON.stringify(await screenSignature(page)) === JSON.stringify(sigBeforeDrag));
  const toastNoTime = await page.locator('#toast').textContent();
  ok('toast explains the page has no configured start time', /没有配置开读秒数/.test(toastNoTime), toastNoTime);

  /* ---------- 12. rapid consecutive locates: only the last one flips the text ---------- */

  const textBeforeRapid = await visibleText(page);
  const seqBefore = await page.evaluate(() => window.__reader.state.follow.locateSeq);
  const gate = await page.evaluate(() => {
    const r = window.__reader;
    const a = r.state.follow.audio;
    // Hold every 'seeked' dispatch until release(): while pending, the text
    // must stay on the current screen regardless of how many locates queue up.
    const held = [];
    a.addEventListener('seeked', (e) => { e.stopImmediatePropagation(); held.push(e); }, true);
    window.__releaseHeldSeeked = () => {
      held.splice(0);
      a.dispatchEvent(new Event('seeked'));
    };
    r.requestLocate(4, 3, false);
    r.requestLocate(6, 4, false);
    r.requestLocate(8, 5, false); // last request wins
    return { pending: r.state.follow.pending, seq: r.state.follow.locateSeq };
  });
  ok('three rapid locates register one pending generation',
    gate.pending === true && gate.seq === seqBefore + 3, JSON.stringify(gate));
  ok('rapid locates keep the current text until the seek settles',
    (await visibleText(page)) === textBeforeRapid);
  await page.evaluate(() => window.__releaseHeldSeeked());
  await waitSettled(page);
  info = await followInfo(page);
  ok('after settling, only the last locate (p5 @8s) is applied',
    info.currentPage === 5 && Math.abs(info.t - 8) < 0.05, JSON.stringify(info));
  const p5MarkerOn = await page.evaluate(() => {
    const s = window.__reader.state;
    const m = s.parsed.markers.find((x) => x.num === 5);
    const pg = s.pages[s.index];
    return pg.start <= m.offset && m.offset <= pg.end;
  });
  ok('final screen page contains the p5 marker', p5MarkerOn);

  /* ---------- 13. manual screen paging inside one recording segment ---------- */

  await page.evaluate(() => {
    const a = window.__reader.state.follow.audio;
    a.currentTime = 8.5; // still inside segment p5
  });
  const segPage = (await followInfo(page)).currentPage;
  await page.click('#btnPrev');
  await page.waitForTimeout(60);
  await page.evaluate(() => {
    const a = window.__reader.state.follow.audio;
    a.dispatchEvent(new Event('timeupdate'));
  });
  info = await followInfo(page);
  ok('manual prev screen inside one segment is allowed and recording keeps its place',
    info.currentPage === segPage && Math.abs(info.t - 8.5) < 0.05, JSON.stringify(info));

  /* ---------- 14. font / resize reflow while following: text reflows, recording untouched ---------- */

  const recT = (await followInfo(page)).t;
  const anchorBefore = await page.evaluate(
    () => window.__reader.state.pages[window.__reader.state.index].start);
  await page.click('#btnFontPlus');
  await page.click('#btnFontPlus');
  await page.waitForTimeout(300);
  info = await followInfo(page);
  const anchorAfter = await page.evaluate(
    () => window.__reader.state.pages[window.__reader.state.index].start);
  ok('reflow during follow: recording position unchanged',
    info.active && Math.abs(info.t - recT) < 0.05, JSON.stringify(info));
  ok('reflow during follow: old first char stays on screen (anchor rule)',
    (await page.evaluate((oldFirst) => {
      const pg = window.__reader.state.pages[window.__reader.state.index];
      return pg.start <= oldFirst && oldFirst < pg.end;
    }, anchorBefore)), JSON.stringify({ anchorBefore, anchorAfter }));

  /* ---------- 15. recording error: exit follow with a toast, text kept ---------- */

  // open a known, stable screen page first, snapshot it, then break the recording
  await page.evaluate(() => window.__reader.jump(3));
  await waitSettled(page);
  const keptText = await visibleText(page);
  await page.evaluate(() => window.__reader.simulateAudioError());
  await page.waitForTimeout(120);
  ok('audio error exits follow mode', (await followInfo(page)) === null);
  ok('audio error leaves the current text on screen', (await visibleText(page)) === keptText);
  const errToast = await page.locator('#toast').textContent();
  ok('toast explains the recording failed and follow mode ended', /录音/.test(errToast) && /退出跟读/.test(errToast), errToast);

  /* ---------- 16. validation: timing rows must start at 0 and increase ---------- */

  await page.evaluate(() => {
    const r = window.__reader;
    r.setTiming(1, 0); r.setTiming(3, 3); r.setTiming(4, 3);
  });
  const invalid = await page.evaluate(() => window.__reader.readTimings());
  ok('equal adjacent seconds fail validation', invalid.ok === false && /递增/.test(invalid.message));

  await page.screenshot({ path: '/tmp/reader-shot.png', fullPage: false });
  await browser.close();

  console.log('\n' + passed + ' e2e checks passed, ' + failures.length + ' failed');
  if (failures.length) {
    failures.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
