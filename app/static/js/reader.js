/* reader DOM layer: measure, paginate against the real reading box, render. */
(function () {
  'use strict';

  var C = window.ReaderCore;

  var LS_TEXT = 'bigreader.text.v1';
  var LS_SIZE = 'bigreader.size.v1';
  var LS_ANCHOR = 'bigreader.anchor.v1';
  var LS_TIMINGS = 'bigreader.timings.v1';

  var state = {
    parsed: null,      // { paras, markers, length }
    lines: [],         // measured lines
    pages: [],         // pagination result for current layout
    index: 0,          // current screen page index
    anchor: 0,         // first visible char offset; survives reflow
    size: 32,
    flashNum: null,    // printed page number whose break marker should flash
    seq: 0,            // reflow generation guard
    follow: null       // read-along state, or null when not following
  };

  /*
   * follow state shape:
   * {
   *   audio: HTMLAudioElement, objectUrl, fileName,
   *   timings: [{ num, seconds }] (validated, seconds ascending, first is 0),
   *   currentPage: num of the printed page the recording is on,
   *   locateSeq: generation counter for seek requests,
   *   pending: true while a seek is still settling (text page stays put)
   * }
   */

  var els = {};

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function toast(msg) {
    var t = els.toast;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.classList.remove('show'); }, 1800);
  }

  /* ---------- hidden ribbon: full text laid out with the real reading typography ---------- */

  function buildRibbon() {
    var p = state.parsed;
    var parts = [];
    for (var i = 0; i < p.paras.length; i++) {
      var para = p.paras[i];
      if (para.blank) {
        parts.push('<p class="para blank" data-idx="' + i + '"></p>');
        continue;
      }
      var chars = C.codePoints(para.text);
      var html = '<p class="para" data-idx="' + i + '">';
      for (var k = 0; k < chars.length; k++) {
        html += '<span class="ch">' + esc(chars[k]) + '</span>';
      }
      html += '</p>';
      parts.push(html);
    }
    els.ribbon.innerHTML = parts.join('');
  }

  // Measure the ribbon and turn it into ordered lines with global char offsets.
  function measureLines() {
    var p = state.parsed;
    var lines = [];
    var paraEls = els.ribbon.querySelectorAll('p.para');
    for (var i = 0; i < paraEls.length; i++) {
      var node = paraEls[i];
      var para = p.paras[i];
      if (para.blank) {
        lines.push({
          para: i, blank: true,
          start: para.start, end: para.start,
          top: node.offsetTop, bottom: node.offsetTop + node.offsetHeight
        });
        continue;
      }
      var spans = node.querySelectorAll('.ch');
      var cur = null;
      for (var k = 0; k < spans.length; k++) {
        var sp = spans[k];
        var top = sp.offsetTop;
        var off = para.start + k;
        if (!cur || cur.top !== top) {
          if (cur) lines.push(cur);
          cur = {
            para: i, blank: false, top: top,
            bottom: top + sp.offsetHeight,
            start: off, end: off + 1
          };
        } else {
          cur.end = off + 1;
        }
      }
      if (cur) lines.push(cur);
    }
    // sanity: offsets must cover every visible character once, in order
    var last = -1;
    for (var li = 0; li < lines.length; li++) {
      var L = lines[li];
      if (!L.blank) {
        if (L.start !== last && last !== -1) {
          // blank lines sit between content lines; only strict regressions fail
          if (L.start < last) throw new Error('line order corrupted at ' + L.start);
        }
        last = L.end;
      }
    }
    return lines;
  }

  function contentBox() {
    var cs = getComputedStyle(els.reader);
    var pt = parseFloat(cs.paddingTop) || 0;
    var pb = parseFloat(cs.paddingBottom) || 0;
    var pl = parseFloat(cs.paddingLeft) || 0;
    var pr = parseFloat(cs.paddingRight) || 0;
    return {
      width: els.reader.clientWidth - pl - pr,
      height: els.reader.clientHeight - pt - pb
    };
  }

  /* ---------- (re)layout ---------- */

  function relayout(preserveAnchor) {
    if (!state.parsed || !state.parsed.paras.length) return;
    var gen = ++state.seq;
    buildRibbon();
    // force layout synchronously so measurements are final
    void els.ribbon.offsetHeight;
    var lines = measureLines();
    var box = contentBox();
    if (box.height <= 0 || box.width <= 0) return;
    var pages = C.paginate(lines, box.height);
    // A newer relayout may have been queued while we measured. Its own run
    // owns the state update; never write partial results from this generation.
    if (gen !== state.seq) return;

    state.lines = lines;
    state.pages = pages;

    // The anchor (last page's first char) may now sit mid-line after reflow.
    // Open the page containing it, then realign the anchor to that page's
    // first char so subsequent reflows keep starting from the same screen page.
    var target = preserveAnchor ? state.anchor : 0;
    var idx = C.findPageForOffset(pages, target);
    if (idx < 0) idx = 0;
    state.index = idx;
    state.anchor = pages[idx].start;
    render();
  }

  var relayoutQueued = false;
  function scheduleRelayout() {
    if (relayoutQueued) return;
    relayoutQueued = true;
    requestAnimationFrame(function () {
      relayoutQueued = false;
      relayout(true);
    });
  }

  /* ---------- render the current screen page as a top-aligned slice ---------- */

  function linesOfPage(pageIdx) {
    var page = state.pages[pageIdx];
    var out = [];
    for (var i = 0; i < state.lines.length; i++) {
      var L = state.lines[i];
      if (L.blank) {
        if (L.top >= page.top && L.bottom <= page.bottom) out.push(L);
      } else if (L.start >= page.start && L.end <= page.end) {
        out.push(L);
      }
      if (!L.blank && L.start >= page.end) break;
    }
    return out;
  }

  function markerAt(offset) {
    var ms = state.parsed.markers;
    for (var i = 0; i < ms.length; i++) if (ms[i].offset === offset) return ms[i].num;
    return null;
  }

  function render() {
    var parsed = state.parsed;
    if (!parsed || !state.pages.length) {
      els.page.innerHTML = '<div class="empty">粘贴按纸书页号分段的文本后开始阅读</div>';
      updateChrome();
      return;
    }
    var page = state.pages[state.index];
    var isLast = state.index === state.pages.length - 1;
    var pageLines = linesOfPage(state.index);

    // group lines per paragraph
    var byPara = new Map();
    pageLines.forEach(function (L) {
      if (!byPara.has(L.para)) byPara.set(L.para, []);
      byPara.get(L.para).push(L);
    });

    var html = '';
    var paras = parsed.paras;
    byPara.forEach(function (ls, paraIdx) {
      var para = paras[paraIdx];
      if (para.blank) {
        html += '<p class="para blank"></p>';
        return;
      }
      var startOff = ls[0].start;
      var endOff = ls[ls.length - 1].end;
      var chars = C.codePoints(para.text);
      var localStart = startOff - para.start;
      var localEnd = endOff - para.start;
      html += '<p class="para">';
      for (var o = localStart; o < localEnd; o++) {
        var globalOff = para.start + o;
        var num = markerAt(globalOff);
        if (num !== null && (globalOff < page.end || (isLast && globalOff === page.end))) {
          var flash = state.flashNum === num ? ' flash' : '';
          html += '<span class="pbreak' + flash + '" data-num="' + num + '" title="纸书第 ' + num + ' 页开始">' +
            '<span class="pbreak-tag">纸书第 ' + num + ' 页</span></span>';
        }
        html += '<span class="ch">' + esc(chars[o]) + '</span>';
      }
      html += '</p>';
    });

    // marker trailing at EOF on the last page
    if (isLast) {
      var tail = markerAt(parsed.length);
      if (tail !== null) {
        html += '<span class="pbreak"><span class="pbreak-tag">纸书第 ' + tail + ' 页（文末）</span></span>';
      }
    }

    els.page.innerHTML = html;
    updateChrome();
    try { localStorage.setItem(LS_ANCHOR, String(state.anchor)); } catch (e) {}
  }

  function updateChrome() {
    var n = state.pages.length;
    if (!n) {
      els.pos.textContent = '未载入文本';
      els.printedInfo.textContent = '';
      els.btnPrev.disabled = true;
      els.btnNext.disabled = true;
      return;
    }
    var page = state.pages[state.index];
    els.pos.textContent = '屏幕页 ' + (state.index + 1) + ' / ' + n +
      '（字 ' + page.start + '–' + page.end + '）';
    var nums = C.printedPagesOnScreen(state.parsed.markers, page.start, page.end);
    els.printedInfo.textContent = nums.length ? '本屏含纸书页：' + nums.join('、') : '';
    els.btnPrev.disabled = state.index === 0;
    els.btnNext.disabled = state.index === state.pages.length - 1;
  }

  /* ---------- navigation ---------- */

  function go(delta) {
    var ni = state.index + delta;
    if (ni < 0 || ni >= state.pages.length) return;
    state.index = ni;
    state.anchor = state.pages[ni].start;
    render();
  }

  // Open the screen page containing a printed page's first char.
  // Flash = user-initiated jump; render = visible page change.
  function showPrintedPage(num, flash) {
    var offset = C.findMarkerOffset(state.parsed.markers, num);
    if (offset < 0) return false;
    var idx = C.findPageForOffset(state.pages, offset);
    state.index = idx;
    state.anchor = state.pages[idx].start;
    if (flash) {
      state.flashNum = num; // render() highlights exactly this printed-page marker
    }
    render();
    if (flash) {
      setTimeout(function () {
        state.flashNum = null;
        var tag = els.page.querySelector('.pbreak.flash');
        if (tag) tag.classList.remove('flash');
      }, 2000);
    }
    return true;
  }

  function jumpToPrintedPage(num) {
    if (!state.parsed) { toast('请先粘贴文本'); return; }
    var n = parseInt(num, 10);
    if (!isFinite(n) || n <= 0) {
      toast('请输入有效的纸书页号，留在原处');
      return;
    }
    var offset = C.findMarkerOffset(state.parsed.markers, n);
    if (offset < 0) {
      toast('找不到纸书第 ' + num + ' 页，留在原处');
      return;
    }
    if (state.follow) {
      // Read-along: the recording must move to that page's start.
      var timing = C.findTimingForPage(state.follow.timings, n);
      if (!timing) {
        // No time configured: nothing moves — neither text nor recording.
        toast('纸书第 ' + n + ' 页没有配置开读秒数，正文和录音都不跳转');
        return;
      }
      // Play/pause state is untouched; the text only flips once the seek settles.
      requestLocate(timing.seconds, n, true);
      return;
    }
    showPrintedPage(n, true);
    toast('已跳到纸书第 ' + n + ' 页首字');
  }

  function setSize(px) {
    state.size = Math.max(14, Math.min(96, Math.round(px)));
    els.reader.style.setProperty('--reader-font', state.size + 'px');
    try { localStorage.setItem(LS_SIZE, String(state.size)); } catch (e) {}
    scheduleRelayout(); // keeps state.anchor: current page's first char stays on screen
  }

  function loadText(text) {
    var parsed = C.parseInput(text);
    if (!parsed.paras.length) {
      toast('没有可显示的正文');
      return false;
    }
    if (state.follow) exitFollow('正文已更换，已退出跟读');
    state.parsed = parsed;
    state.anchor = 0;
    state.index = 0;
    try { localStorage.setItem(LS_TEXT, text); } catch (e) {}
    relayout(false);
    rebuildTimingRows();
    return true;
  }

  /* ---------- read-along (录音跟读) ---------- */

  var audioFile = null; // chosen File, kept across panel open/close
  var audioObjectUrl = null;

  function fmtTime(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var m = Math.floor(s / 60);
    s = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  // Rebuild one editable row per printed-page marker; first row is pinned at 0.
  function rebuildTimingRows() {
    var host = els.timingRows;
    if (!host) return;
    if (!state.parsed || !state.parsed.markers.length) {
      host.innerHTML = '<p class="hint" style="margin:0">载入带纸书页号的正文后，才能配置开读秒数。</p>';
      return;
    }
    var saved = {};
    try {
      var raw = localStorage.getItem(LS_TIMINGS);
      if (raw) {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) arr.forEach(function (t) { saved[t.num] = t.seconds; });
      }
    } catch (e) {}

    var rows = C.buildTimingRows(state.parsed.markers);
    var html = '';
    for (var i = 0; i < rows.length; i++) {
      var num = rows[i].num;
      var val = i === 0 ? 0 : (saved[num] !== undefined ? saved[num] : '');
      var readonly = i === 0 ? ' readonly' : '';
      html += '<div class="timing-row">' +
        '<span class="t-num">纸书第 ' + num + ' 页</span>' +
        '<input type="number" min="0" step="0.1" inputmode="decimal" data-num="' + num +
        '" data-first="' + (i === 0 ? '1' : '0') + '" value="' + val + '"' + readonly + '>' +
        '<span class="t-unit">秒</span></div>';
    }
    host.innerHTML = html;
  }

  function readTimingRows() {
    var rows = [];
    var inputs = els.timingRows.querySelectorAll('input[data-num]');
    for (var i = 0; i < inputs.length; i++) {
      var inp = inputs[i];
      var v = inp.value.trim();
      rows.push({
        num: parseInt(inp.getAttribute('data-num'), 10),
        seconds: v === '' ? null : Number(v)
      });
    }
    return rows;
  }

  function persistTimings(timings) {
    try { localStorage.setItem(LS_TIMINGS, JSON.stringify(timings)); } catch (e) {}
  }

  function setFollowChrome(on) {
    els.followBar.hidden = !on;
    els.followState.hidden = !on;
    els.btnStartFollow.textContent = on ? '跟读进行中…' : '开始跟读';
    els.btnStartFollow.disabled = !!on;
    els.btnExitFollow.hidden = !on;
  }

  function updateFollowChrome() {
    if (!state.follow) return;
    var a = state.follow.audio;
    els.followState.textContent = '跟读中 · 纸书第 ' + state.follow.currentPage + ' 页';
    els.btnPlay.textContent = a.paused ? '▶ 播放' : '⏸ 暂停';
    var dur = isFinite(a.duration) ? a.duration : 0;
    els.seekTime.textContent = fmtTime(a.currentTime) + ' / ' + fmtTime(dur);
    if (!els.seekBar.disabled && dur > 0) {
      els.seekBar.value = String((a.currentTime / dur) * 100);
    }
  }

  function startFollow() {
    if (!state.parsed) { toast('请先粘贴文本'); return; }
    if (!state.parsed.markers.length) { toast('正文里没有纸书页号，无法跟读'); return; }
    if (!audioFile) { toast('请先选择一份本地朗读录音'); return; }

    var check = C.validateTimings(readTimingRows());
    if (!check.ok) { toast(check.message); return; }
    var timings = check.timings;

    var audio;
    if (state.follow && state.follow.audio) {
      audio = state.follow.audio;
    } else {
      audio = new Audio();
      audio.preload = 'auto';
    }
    if (audioObjectUrl) URL.revokeObjectURL(audioObjectUrl);
    audioObjectUrl = URL.createObjectURL(audioFile);
    audio.src = audioObjectUrl;

    state.follow = {
      audio: audio,
      objectUrl: audioObjectUrl,
      fileName: audioFile.name,
      timings: timings,
      currentPage: timings[0].num,
      locateSeq: 0,
      pending: false,
      pendingTimer: null
    };
    wireAudioEvents(audio);
    persistTimings(timings);
    setFollowChrome(true);
    els.followPanel.classList.remove('open');
    els.seekBar.disabled = true; // enabled once metadata (duration) is known

    // First timing is 0 by validation: start from the first page's first char.
    requestLocate(0, timings[0].num, false);
    toast('跟读开始：录音播到页首标记即自动翻页');
  }

  function exitFollow(message) {
    if (!state.follow) return;
    var f = state.follow;
    if (f.pendingTimer) { clearTimeout(f.pendingTimer); f.pendingTimer = null; }
    try { f.audio.pause(); } catch (e) {}
    f.audio.onloadedmetadata = null;
    f.audio.ontimeupdate = null;
    f.audio.onseeked = null;
    f.audio.onerror = null;
    f.audio.onplay = null;
    f.audio.onpause = null;
    f.audio.removeAttribute('src');
    try { f.audio.load(); } catch (e) {}
    if (f.objectUrl) { try { URL.revokeObjectURL(f.objectUrl); } catch (e) {} }
    audioObjectUrl = null;
    state.follow = null;
    setFollowChrome(false);
    if (message) toast(message);
    // The text on screen is deliberately left untouched.
  }

  /* ----- audio element events ----- */

  function wireAudioEvents(audio) {
    audio.onloadedmetadata = function () {
      if (!state.follow || state.follow.audio !== audio) return;
      els.seekBar.disabled = !isFinite(audio.duration) || audio.duration === 0;
      updateFollowChrome();
    };
    audio.ontimeupdate = onTimeUpdate;
    audio.onseeked = onSeeked;
    audio.onerror = onAudioError;
    audio.onplay = updateFollowChrome;
    audio.onpause = updateFollowChrome;
    audio.onended = updateFollowChrome;
  }

  function onAudioError() {
    // Recording failed to load/decode: stop following, keep the current text.
    exitFollow('录音无法播放，已退出跟读；当前正文保留不变');
  }

  function onTimeUpdate() {
    var f = state.follow;
    if (!f) return;
    var audio = f.audio;
    // While a requested seek is still settling, keep the text where it is:
    // the pending locate decides the page when 'seeked' fires.
    if (f.pending || audio.seeking) { updateFollowChrome(); return; }
    // At natural end some browsers reset currentTime toward 0; the last page
    // reached during playback must stay on screen.
    if (audio.ended) { updateFollowChrome(); return; }
    var hit = C.findTimingForTime(f.timings, audio.currentTime);
    if (hit && hit.num !== f.currentPage) {
      // Reached a page-start marker: flip to that printed page.
      f.currentPage = hit.num;
      showPrintedPage(hit.num, false);
    }
    updateFollowChrome();
  }

  function onSeeked() {
    var f = state.follow;
    if (!f) return;
    if (f.pendingTimer) { clearTimeout(f.pendingTimer); f.pendingTimer = null; }
    var job = f.job;
    f.pending = false;
    if (!job) { updateFollowChrome(); return; }
    f.job = null;
    // Only the most recent locate request flips the text.
    if (job.seq !== f.locateSeq) { updateFollowChrome(); return; }
    f.currentPage = job.num;
    showPrintedPage(job.num, job.flash);
    if (job.flash) toast('已跳到纸书第 ' + job.num + ' 页首字');
    updateFollowChrome();
  }

  // Settle callback shared by 'seeked' and the safety timer; bail out if the
  // follow session ended (e.g. recording error) while a seek was still pending,
  // so an expiring timer can never move the text after exit.
  function settleLocate(seq) {
    if (!state.follow || state.follow.pending !== true) return;
    if (seq !== state.follow.locateSeq) return;
    onSeeked();
  }

  /*
   * Move the recording to time `seconds` and, once the seek settles, open
   * printed page `num`. Rapid consecutive requests share one generation
   * counter: earlier results are discarded and the visible text does not move
   * until the last request finishes. Play/pause state is never changed here.
   */
  function requestLocate(seconds, num, flash) {
    var f = state.follow;
    if (!f) return;
    var seq = ++f.locateSeq;
    var audio = f.audio;
    f.pending = true;
    f.job = { seq: seq, num: num, flash: !!flash };

    var doSeek = function () {
      if (!state.follow || state.follow !== f) return;
      if (seq !== f.locateSeq) return; // superseded while waiting for metadata
      if (f.pendingTimer) { clearTimeout(f.pendingTimer); f.pendingTimer = null; }
      try {
        audio.currentTime = Math.max(0, seconds);
      } catch (e) {
        onAudioError();
        return;
      }
      // Safety net: if no 'seeked' ever fires, settle with the latest request.
      f.pendingTimer = setTimeout(function () { settleLocate(seq); }, 800);
    };

    if (audio.readyState >= 1 && isFinite(audio.duration)) {
      doSeek();
    } else {
      // metadata not ready yet; seek once it arrives
      audio.addEventListener('loadedmetadata', doSeek, { once: true });
      f.pendingTimer = setTimeout(function () {
        if (!state.follow || state.follow !== f || !f.pending) return;
        if (seq !== f.locateSeq) return;
        doSeek();
      }, 800);
    }
  }

  /* ---------- boot ---------- */

  function init() {
    els.reader = $('reader');
    els.page = $('page');
    els.ribbon = $('ribbon');
    els.toast = $('toast');
    els.pos = $('pos');
    els.printedInfo = $('printedInfo');
    els.btnPrev = $('btnPrev');
    els.btnNext = $('btnNext');
    els.followPanel = $('followPanel');
    els.timingRows = $('timingRows');
    els.audioFile = $('audioFile');
    els.audioFileName = $('audioFileName');
    els.followBar = $('followBar');
    els.followState = $('followState');
    els.seekBar = $('seekBar');
    els.seekTime = $('seekTime');
    els.btnPlay = $('btnPlay');
    els.btnStartFollow = $('btnStartFollow');
    els.btnExitFollow = $('btnExitFollow');
    els.btnStopFollow = $('btnStopFollow');

    $('btnPrev').addEventListener('click', function () { go(-1); });
    $('btnNext').addEventListener('click', function () { go(1); });

    $('btnJump').addEventListener('click', function () {
      jumpToPrintedPage($('jumpInput').value);
    });
    $('jumpInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') jumpToPrintedPage(this.value);
    });

    $('btnFontMinus').addEventListener('click', function () { setSize(state.size - 2); });
    $('btnFontPlus').addEventListener('click', function () { setSize(state.size + 2); });

    var panel = $('inputPanel');
    $('btnToggleInput').addEventListener('click', function () {
      panel.classList.toggle('open');
    });
    $('btnLoad').addEventListener('click', function () {
      if (loadText($('sourceText').value)) panel.classList.remove('open');
    });
    $('btnSample').addEventListener('click', function () {
      fetch('/api/sample').then(function (r) { return r.text(); }).then(function (t) {
        $('sourceText').value = t;
        if (loadText(t)) panel.classList.remove('open');
      });
    });

    /* ----- read-along panel & controls ----- */
    $('btnToggleFollow').addEventListener('click', function () {
      if (!state.parsed) { toast('请先粘贴文本再配置录音跟读'); return; }
      els.followPanel.classList.toggle('open');
    });

    els.audioFile.addEventListener('change', function () {
      var file = this.files && this.files[0];
      if (!file) return;
      audioFile = file;
      els.audioFileName.textContent = file.name;
    });

    els.btnStartFollow.addEventListener('click', startFollow);
    els.btnExitFollow.addEventListener('click', function () { exitFollow('已退出跟读'); });
    els.btnStopFollow.addEventListener('click', function () { exitFollow('已退出跟读'); });

    els.btnPlay.addEventListener('click', function () {
      if (!state.follow) return;
      var a = state.follow.audio;
      if (a.paused) {
        var p = a.play();
        if (p && typeof p.catch === 'function') p.catch(onAudioError);
      } else {
        a.pause();
      }
    });

    // Dragging the progress bar locates by the drop point. Works while paused:
    // the text follows the same locate path, play/pause state is untouched.
    // Between two markers the previous marker's page wins.
    function seekFromBar() {
      if (!state.follow || els.seekBar.disabled) return;
      var a = state.follow.audio;
      if (!isFinite(a.duration) || a.duration <= 0) return;
      var t = (Number(els.seekBar.value) / 100) * a.duration;
      var hit = C.findTimingForTime(state.follow.timings, t);
      if (!hit) return;
      requestLocate(t, hit.num, false);
    }
    els.seekBar.addEventListener('input', seekFromBar);
    els.seekBar.addEventListener('change', seekFromBar);

    document.addEventListener('keydown', function (e) {
      if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); go(-1); }
      else if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault(); go(1);
      } else if (e.key === 'Home') { e.preventDefault(); state.index = 0; state.anchor = state.pages[0].start; render(); }
      else if (e.key === 'End') {
        e.preventDefault();
        state.index = state.pages.length - 1;
        state.anchor = state.pages[state.index].start; render();
      }
    });

    var ro = new ResizeObserver(function () { scheduleRelayout(); });
    ro.observe(els.reader);

    // restore preferences / text
    try {
      var savedSize = parseInt(localStorage.getItem(LS_SIZE) || '', 10);
      if (savedSize) setSize(savedSize);
      var savedText = localStorage.getItem(LS_TEXT);
      if (savedText) {
        $('sourceText').value = savedText;
        var parsed = C.parseInput(savedText);
        if (parsed.paras.length) {
          state.parsed = parsed;
          state.anchor = Math.min(parseInt(localStorage.getItem(LS_ANCHOR) || '0', 10) || 0, parsed.length);
          relayout(true);
        }
      } else {
        updateChrome();
      }
      rebuildTimingRows();
    } catch (e) {
      updateChrome();
    }

    // expose for end-to-end tests
    window.__reader = {
      state: state,
      loadText: loadText,
      jump: jumpToPrintedPage,
      go: go,
      setSize: setSize,
      relayout: function () { relayout(true); },
      startFollow: startFollow,
      exitFollow: exitFollow,
      requestLocate: function (seconds, num, flash) { requestLocate(seconds, num, flash); },
      setAudioFile: function (file) {
        audioFile = file;
        if (els.audioFileName) els.audioFileName.textContent = file ? file.name : '未选择文件';
      },
      setTiming: function (num, seconds) {
        var inp = els.timingRows.querySelector('input[data-num="' + num + '"]');
        if (inp) inp.value = seconds === null || seconds === undefined ? '' : String(seconds);
      },
      readTimings: function () { return C.validateTimings(readTimingRows()); },
      simulateAudioError: function () { onAudioError(); },
      core: C
    };
  }

  document.addEventListener('DOMContentLoaded', init);
})();
