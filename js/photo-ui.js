/* Vectorious "Photo of art" tab: straighten and color-correct a photo of
   framed artwork using clicked corners and a color chart. The math lives in
   photo.js; this file is the screen side. */
(function () {
  'use strict';

  var P = window.VectoriousPhoto;
  var $ = function (id) { return document.getElementById(id); };
  var MAX_OUT = 120e6;         // largest output in pixels
  var SAFE_CANVAS = 16777216;  // canvas area every browser accepts (iOS Safari's limit)
  var PREVIEW_SIDE = 1600;

  var els = {};
  ['photoFile', 'pStage', 'pCanvas', 'pDrop', 'pBusy', 'pBusyBar', 'pBusyText', 'pStats', 'pviewResult',
   'pZoomIn', 'pZoomOut', 'pZoomFit', 'pZoom1', 'pZoomLabel', 'artNote', 'artRedo', 'rotLeft', 'rotRight',
   'chartType', 'corrMode', 'corrModeField', 'chartNote', 'chartRedo', 'chartTurn', 'patches',
   'sizeMode', 'sizeRow', 'realW', 'realH', 'realUnit', 'sizeNote', 'jpegQuality', 'savePhoto']
    .forEach(function (id) { els[id] = $(id); });
  var ctx = els.pCanvas.getContext('2d');

  var S = {
    name: 'photo', full: null, small: null, w: 0, h: 0, downscaled: false,
    art: [], chart: [], spot: null, rot: 0, chartRot: null,
    fit: null, corr: null, spotRgb: null,
    view: 'photo', vp: { zoom: 1, tx: 0, ty: 0 }, vr: { zoom: 1, tx: 0, ty: 0 },
    preview: null, previewJob: 0, fitJob: 0,
    drag: null, loupe: null, sel: null, pointers: {}, pinch: null,
    active: false, busy: false
  };

  // ------------------------------------------------------------------
  // Worker
  // ------------------------------------------------------------------
  var worker = null, host = null, reqId = 0, pending = {};
  function startWorker() {
    if (worker || host) return;
    if (typeof Worker !== 'undefined' && location.protocol !== 'file:') {
      try {
        worker = new Worker('js/photo-worker.js');
        worker.onmessage = function (e) {
          var m = e.data, p = pending[m.id];
          if (!p) return;
          if (m.type === 'progress') { if (p.onProgress) p.onProgress(m.fraction); return; }
          delete pending[m.id];
          if (m.type === 'done') p.resolve(m.result); else p.reject(new Error(m.message));
        };
        worker.onerror = function (e) {
          Object.keys(pending).forEach(function (k) { pending[k].reject(new Error(e.message || 'The photo worker stopped.')); delete pending[k]; });
        };
        return;
      } catch (_) { worker = null; }
    }
    host = P.createHost();
  }
  function request(msg, transfer, onProgress) {
    startWorker();
    msg.id = ++reqId;
    if (worker) {
      return new Promise(function (resolve, reject) {
        pending[msg.id] = { resolve: resolve, reject: reject, onProgress: onProgress };
        worker.postMessage(msg, transfer || []);
      });
    }
    return new Promise(function (resolve, reject) {
      setTimeout(function () {
        try { var r = host(msg, onProgress); delete r.transfer; resolve(r); } catch (err) { reject(err); }
      }, 16);
    });
  }

  // ------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------
  var SETTING_IDS = ['chartType', 'corrMode', 'sizeMode', 'realUnit', 'jpegQuality'];
  function saveSettings() {
    var s = {};
    SETTING_IDS.forEach(function (id) { s[id] = els[id].value; });
    try { localStorage.setItem('vectorious.photo', JSON.stringify(s)); } catch (_) { /* ignore */ }
  }
  function loadSettings() {
    try {
      var s = JSON.parse(localStorage.getItem('vectorious.photo') || 'null');
      if (s) SETTING_IDS.forEach(function (id) { if (s[id] != null) els[id].value = s[id]; });
    } catch (_) { /* ignore */ }
  }

  // ------------------------------------------------------------------
  // Loading
  // ------------------------------------------------------------------
  function decode(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return viaImg(file); });
    }
    return viaImg(file);
  }
  function viaImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('This browser can\'t open that file. HEIC photos open in Safari; elsewhere, export a JPEG.')); };
      img.src = url;
    });
  }
  function sizeOf(b) { return [b.naturalWidth || b.width, b.naturalHeight || b.height]; }

  /* Reads every pixel of the photo, at full size when the browser allows a
     canvas that big. */
  function readPixels(bmp) {
    var wh = sizeOf(bmp);
    var tries = [1];
    if (wh[0] * wh[1] > SAFE_CANVAS) tries.push(Math.sqrt(SAFE_CANVAS / (wh[0] * wh[1])) * 0.999);
    for (var t = 0; t < tries.length; t++) {
      var w = Math.max(1, Math.floor(wh[0] * tries[t])), h = Math.max(1, Math.floor(wh[1] * tries[t]));
      try {
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        var x = c.getContext('2d');
        x.drawImage(bmp, 0, 0, w, h);
        var d = x.getImageData(0, 0, w, h);
        // A canvas past the browser's limit reads back as transparent.
        if (d.data[3] === 0 && d.data[d.data.length - 1] === 0 && d.data[((h >> 1) * w + (w >> 1)) * 4 + 3] === 0) continue;
        c.width = c.height = 0;
        return { data: d.data, width: w, height: h, scaled: tries[t] < 1 };
      } catch (_) { /* try smaller */ }
    }
    throw new Error('This photo is too large for this browser to read.');
  }

  function loadFile(file) {
    if (!file) return;
    showBusy('Opening photo…');
    decode(file).then(function (bmp) {
      var px = readPixels(bmp);
      var name = (file.name || 'photo').replace(/\.[^.]+$/, '');
      return request({ type: 'load', buffer: px.data.buffer, width: px.width, height: px.height }, [px.data.buffer]).then(function () {
        var wh = sizeOf(bmp), s = Math.min(1, 2048 / Math.max(wh[0], wh[1]));
        var small = s < 1 && window.createImageBitmap
          ? createImageBitmap(bmp, { resizeWidth: Math.round(wh[0] * s), resizeHeight: Math.round(wh[1] * s), resizeQuality: 'high' }).catch(function () { return bmp; })
          : Promise.resolve(bmp);
        return small.then(function (sm) {
          S.full = bmp; S.small = sm; S.w = px.width; S.h = px.height; S.downscaled = px.scaled; S.name = name;
          S.art = []; S.chart = []; S.spot = null; S.rot = 0; S.chartRot = null;
          S.fit = null; S.corr = null; S.spotRgb = null; S.preview = null; S.sel = null;
          setView('photo');
          els.pDrop.hidden = true;
          hideBusy();
          fitView();
          refresh();
        });
      });
    }).catch(function (err) { hideBusy(); status(String(err && err.message || err)); });
  }

  // ------------------------------------------------------------------
  // Geometry and correction
  // ------------------------------------------------------------------
  function nextTarget() {
    if (!S.full) return null;
    if (S.art.length < 4) return 'art';
    var t = els.chartType.value;
    if (t === 'dkcpro' && S.chart.length < 4) return 'chart';
    if (t === 'spot' && !S.spot) return 'spot';
    return null;
  }

  function realSize() {
    if (els.sizeMode.value !== 'manual') return null;
    var w = parseFloat(els.realW.value), h = parseFloat(els.realH.value);
    if (!(w > 0 && h > 0)) return null;
    var k = els.realUnit.value === 'cm' ? 1 / 2.54 : 1;
    return { w: w, h: h, inW: w * k, inH: h * k, unit: els.realUnit.value };
  }

  function geometry() {
    if (S.art.length < 4) return null;
    var c = P.orderCorners(S.art);
    c = c.slice(S.rot).concat(c.slice(0, S.rot));
    var real = realSize(), est = null, ratio;
    if (real) ratio = real.w / real.h;
    else { est = P.estimateAspect(c, S.w, S.h); ratio = est.ratio; }
    var size = P.outputSize(c, ratio, MAX_OUT);
    return {
      corners: c, ratio: ratio, est: est, real: real, width: size.width, height: size.height,
      H: P.outputToPhoto(c, size.width, size.height),
      dpi: real ? size.width / real.inW : null
    };
  }

  function chartCorners() { return S.chart.length === 4 ? P.orderCorners(S.chart) : null; }

  function updateCorrection() {
    var t = els.chartType.value, job = ++S.fitJob;
    if (t === 'none' || !S.full) { S.fit = null; S.corr = null; afterCorrection(); return; }
    if (t === 'spot') {
      S.fit = null;
      if (!S.spot) { S.corr = null; afterCorrection(); return; }
      request({ type: 'spot', x: S.spot[0], y: S.spot[1], radius: spotRadius() }).then(function (r) {
        if (job !== S.fitJob) return;
        S.corr = r.corr || null; S.spotRgb = r.rgb || null;
        afterCorrection(r.error);
      }).catch(function (err) { afterCorrection(err.message); });
      return;
    }
    var c = chartCorners();
    if (!c) { S.fit = null; S.corr = null; afterCorrection(); return; }
    request({ type: 'chart', chart: t, corners: c, mode: els.corrMode.value, rotation: S.chartRot }).then(function (fit) {
      if (job !== S.fitJob) return;
      S.fit = fit; S.corr = fit.error ? null : fit.corr;
      afterCorrection(fit.error);
    }).catch(function (err) { afterCorrection(err.message); });
  }

  function spotRadius() { return Math.max(3, Math.max(S.w, S.h) * 0.006); }

  function afterCorrection(error) {
    S.corrError = error || null;
    refresh();
    schedulePreview();
  }

  var previewTimer = 0;
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(renderPreview, 120);
  }
  function renderPreview() {
    var g = geometry();
    if (!g) { S.preview = null; refresh(); return; }
    var s = Math.min(1, PREVIEW_SIDE / Math.max(g.width, g.height));
    var pw = Math.max(1, Math.round(g.width * s)), ph = Math.max(1, Math.round(g.height * s));
    var H = mulDiag(g.H, g.width / pw, g.height / ph);
    var job = ++S.previewJob;
    request({ type: 'render', preview: true, H: H, width: pw, height: ph, corr: S.corr }).then(function (r) {
      if (job !== S.previewJob) return;
      var c = document.createElement('canvas');
      c.width = r.width; c.height = r.height;
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.buffer), r.width, r.height), 0, 0);
      var first = !S.preview;
      S.preview = { canvas: c, W: g.width, H: g.height };
      if (first || S.view !== 'result') fitView('result');
      refresh();
    }).catch(function (err) { status(err.message); });
  }
  function mulDiag(H, sx, sy) {
    return [H[0] * sx, H[1] * sy, H[2], H[3] * sx, H[4] * sy, H[5], H[6] * sx, H[7] * sy, H[8]];
  }

  // ------------------------------------------------------------------
  // Saving
  // ------------------------------------------------------------------
  function save() {
    var g = geometry();
    if (!g || S.busy) return;
    showBusy('Straightening at full size…', 0);
    request({ type: 'render', preview: false, H: g.H, width: g.width, height: g.height, corr: S.corr }, [], function (f) {
      showBusy('Straightening at full size…', f);
    }).then(function (r) {
      showBusy('Encoding JPEG…', 1);
      return new Promise(function (resolve, reject) {
        setTimeout(function () {
          try {
            var c = document.createElement('canvas');
            c.width = r.width; c.height = r.height;
            var x = c.getContext('2d');
            x.putImageData(new ImageData(new Uint8ClampedArray(r.buffer), r.width, r.height), 0, 0);
            c.toBlob(function (blob) {
              c.width = c.height = 0;
              if (!blob) { reject(new Error('This browser could not encode an image that large (' + r.width + ' × ' + r.height + ').')); return; }
              resolve(blob);
            }, 'image/jpeg', parseFloat(els.jpegQuality.value));
          } catch (err) { reject(err); }
        }, 30);
      });
    }).then(function (blob) {
      if (!g.dpi) return blob;
      return blob.arrayBuffer().then(function (buf) {
        var bytes = new Uint8Array(buf);
        P.setJpegDpi(bytes, g.dpi);
        return new Blob([bytes], { type: 'image/jpeg' });
      });
    }).then(function (blob) {
      hideBusy();
      var url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url;
      a.download = S.name.replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') + '-corrected.jpg';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
      status('Saved ' + g.width + ' × ' + g.height + ' px JPEG (' + formatBytes(blob.size) + ').');
    }).catch(function (err) { hideBusy(); status(String(err && err.message || err)); });
  }

  function formatBytes(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB'; }

  // ------------------------------------------------------------------
  // Panel text
  // ------------------------------------------------------------------
  var ORD = ['first', 'second', 'third', 'fourth'];
  function refresh() {
    var has = !!S.full, t = els.chartType.value, next = nextTarget();
    els.artRedo.disabled = !S.art.length;
    els.rotLeft.disabled = els.rotRight.disabled = S.art.length < 4;
    els.corrModeField.hidden = t !== 'dkcpro';
    els.chartTurn.hidden = t !== 'dkcpro';
    els.chartRedo.disabled = t === 'none' || (t === 'dkcpro' ? !S.chart.length : !S.spot);
    els.chartTurn.disabled = !(S.fit && !S.fit.error);
    els.sizeRow.hidden = els.sizeMode.value !== 'manual';
    els.savePhoto.disabled = S.art.length < 4 || S.busy;
    els.pviewResult.disabled = !S.preview;

    if (!has) els.artNote.textContent = 'Open a photo, then click the four corners of the artwork. Click inside the frame to keep only the art, or on the frame\'s outer corners to keep the frame.';
    else if (S.art.length < 4) els.artNote.innerHTML = '<b>Click the ' + ORD[S.art.length] + ' corner of the artwork</b> (any order). Inside the frame keeps only the art; the frame\'s outer corners keep the frame. Drag a corner to adjust it, or select it and use the arrow keys.';
    else els.artNote.textContent = 'Corners set. Drag them to fine-tune; the magnifier shows the exact spot. Turn the result if the art is sideways.';

    var note = '';
    if (t === 'none') note = 'The colors are left as the camera recorded them.';
    else if (t === 'spot') {
      if (!has) note = 'You\'ll click a neutral gray or white area, such as the gray back of a DKC-Pro or a gray card.';
      else if (!S.spot) note = next === 'spot' ? '<b>Click a neutral gray or white area</b>, such as the gray back of a DKC-Pro. It sets the white balance.' : 'Set the artwork corners first, then click a neutral gray spot.';
      else if (S.spotRgb) note = 'White balance from the spot you clicked (it measured RGB ' + S.spotRgb.map(Math.round).join(', ') + '). Drag the ring to move it.';
    } else {
      if (!has) note = 'Put the chart in the shot, lit like the art, then you\'ll click the four outer corners of its block of patches.';
      else if (S.chart.length < 4) note = next === 'chart'
        ? '<b>Click the ' + ORD[S.chart.length] + ' corner of the chart\'s block of patches</b>: the outer corners of the white patch, the black patch and the two bottom-row patches below them, not the card\'s edge. It works whichever way up the card is.'
        : 'After the artwork, you\'ll click the four outer corners of the chart\'s block of patches.';
      else if (S.corrError) note = S.corrError;
      else if (S.fit) note = fitNote(S.fit);
      else note = 'Measuring the chart…';
    }
    els.chartNote.innerHTML = note;
    renderPatches();
    renderStats();
    draw();
  }

  function fitNote(fit) {
    var names = { full: 'Full color', tone: 'White balance and tone', wb: 'White balance' };
    var s = 'Average color error <b>' + fit.before.mean.toFixed(1) + '</b> before, <b>' + fit.after.mean.toFixed(1) + '</b> after (CIEDE2000; under 2 is hard to see), from ' + fit.count + ' of 18 patches.';
    if (fit.mode !== fit.requested) s += ' ' + names[fit.requested] + ' didn\'t match the chart better here, so ' + names[fit.mode].toLowerCase() + ' is applied.';
    if (fit.count < 18) s += ' Patches that are clipped to white or black are left out; if many are, the photo is over- or underexposed.';
    if (fit.after.mean > 6) s += ' That is still a large error: check that the dots sit inside the right patches, or use Turn chart.';
    return s;
  }

  function renderPatches() {
    var box = els.patches;
    box.innerHTML = '';
    var fit = S.fit;
    if (!fit || fit.error || els.chartType.value !== 'dkcpro') { box.hidden = true; return; }
    box.hidden = false;
    fit.patches.forEach(function (p) {
      var cell = document.createElement('div');
      cell.className = 'patch' + (p.used ? '' : ' unused');
      var a = document.createElement('i'), b = document.createElement('i');
      if (p.corrected) a.style.background = 'rgb(' + p.corrected.join(',') + ')';
      b.style.background = 'rgb(' + p.reference.map(function (v) { return Math.max(0, Math.min(255, v)); }).join(',') + ')';
      cell.appendChild(a); cell.appendChild(b);
      cell.title = p.name + (p.used ? '' : ' (clipped, not used)') + (p.before != null ? '\nError ' + p.before.toFixed(1) + ' before, ' + p.after.toFixed(1) + ' after' : '');
      box.appendChild(cell);
    });
    var cap = document.createElement('small');
    cap.className = 'muted';
    cap.textContent = 'Top: your photo after correction. Bottom: the chart\'s published color.';
    box.appendChild(cap);
  }

  function renderStats() {
    if (!S.full) { status('Open a photo to begin.'); els.sizeNote.textContent = ''; return; }
    var g = geometry();
    var parts = ['Photo <b>' + S.w + ' × ' + S.h + '</b>' + (S.downscaled ? ' (reduced to fit this browser)' : '')];
    if (g) {
      parts.push('Result <b>' + g.width + ' × ' + g.height + '</b> px (' + (g.width * g.height / 1e6).toFixed(1) + ' MP)');
      if (g.real) parts.push(fmt(g.real.w) + ' × ' + fmt(g.real.h) + ' ' + g.real.unit + ' at ' + Math.round(g.dpi) + ' dpi');
      var how = g.real ? 'Shape from the size you entered.' : g.est.method === 'perspective'
        ? 'Shape measured from the perspective: ' + fmtRatio(g.ratio) + '. Enter the real size if you know it.'
        : 'Shape from the corner distances (the photo is nearly square-on): ' + fmtRatio(g.ratio) + '.';
      els.sizeNote.textContent = how + ' Saved at the full resolution the photo has.';
    } else els.sizeNote.textContent = '';
    status(parts.join(' · '), true);
  }
  function fmt(v) { return String(Math.round(v * 100) / 100); }
  function fmtRatio(r) { return r >= 1 ? fmt(r) + ' : 1 (landscape)' : '1 : ' + fmt(1 / r) + ' (portrait)'; }
  function status(html, isHtml) { if (isHtml) els.pStats.innerHTML = html; else els.pStats.textContent = html; }

  function showBusy(text, f) {
    S.busy = true;
    els.pBusy.hidden = false;
    els.pBusyText.textContent = text;
    els.pBusyBar.style.width = Math.round((f || 0) * 100) + '%';
    els.savePhoto.disabled = true;
  }
  function hideBusy() { S.busy = false; els.pBusy.hidden = true; els.savePhoto.disabled = S.art.length < 4; }

  // ------------------------------------------------------------------
  // Drawing
  // ------------------------------------------------------------------
  function view() { return S.view === 'result' ? S.vr : S.vp; }
  function contentSize() { return S.view === 'result' && S.preview ? [S.preview.W, S.preview.H] : [S.w, S.h]; }

  function fitView(which) {
    var r = els.pStage.getBoundingClientRect();
    var v = which === 'result' ? S.vr : which === 'photo' ? S.vp : view();
    var wh = which === 'result' ? (S.preview ? [S.preview.W, S.preview.H] : null) : which === 'photo' ? [S.w, S.h] : contentSize();
    if (!wh || !wh[0] || !r.width) return;
    v.zoom = Math.min(r.width / wh[0], r.height / wh[1]) * 0.94;
    v.tx = (r.width - wh[0] * v.zoom) / 2; v.ty = (r.height - wh[1] * v.zoom) / 2;
    v.fitted = true;
    draw();
  }
  function setZoom(z, cx, cy) {
    var v = view();
    z = Math.max(0.005, Math.min(32, z));
    v.tx = cx - (cx - v.tx) * z / v.zoom; v.ty = cy - (cy - v.ty) * z / v.zoom; v.zoom = z;
    v.fitted = false;
    draw();
  }

  function toScreen(p) { var v = S.vp; return [p[0] * v.zoom + v.tx, p[1] * v.zoom + v.ty]; }
  function toPhoto(x, y) { var v = S.vp; return [(x - v.tx) / v.zoom, (y - v.ty) / v.zoom]; }

  function draw() {
    var r = els.pStage.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    var cw = Math.round(r.width * dpr), ch = Math.round(r.height * dpr);
    if (els.pCanvas.width !== cw || els.pCanvas.height !== ch) { els.pCanvas.width = cw; els.pCanvas.height = ch; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, r.width, r.height);
    els.pZoomLabel.textContent = Math.round(view().zoom * 100) + '%';
    if (!S.full) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (S.view === 'result' && S.preview) {
      var v = S.vr;
      ctx.drawImage(S.preview.canvas, v.tx, v.ty, S.preview.W * v.zoom, S.preview.H * v.zoom);
      return;
    }
    var vp = S.vp, sw = sizeOf(S.small)[0];
    var src = vp.zoom * S.w > sw * 1.25 ? S.full : S.small;
    ctx.imageSmoothingEnabled = vp.zoom < 3;
    ctx.drawImage(src, vp.tx, vp.ty, S.w * vp.zoom, S.h * vp.zoom);
    ctx.imageSmoothingEnabled = true;
    drawChart();
    drawSpot();
    drawArt();
    drawLoupe();
  }

  function path(pts, close) {
    ctx.beginPath();
    pts.forEach(function (p, i) { var s = toScreen(p); if (i) ctx.lineTo(s[0], s[1]); else ctx.moveTo(s[0], s[1]); });
    if (close) ctx.closePath();
  }
  function strokeTwice(color, width) {
    ctx.lineWidth = width + 2; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.stroke();
    ctx.lineWidth = width; ctx.strokeStyle = color; ctx.stroke();
  }
  function handle(p, color, selected) {
    var s = toScreen(p);
    ctx.beginPath(); ctx.arc(s[0], s[1], selected ? 9 : 7, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
    ctx.lineWidth = 2; ctx.strokeStyle = color; ctx.stroke();
    ctx.beginPath(); ctx.moveTo(s[0] - 3, s[1]); ctx.lineTo(s[0] + 3, s[1]); ctx.moveTo(s[0], s[1] - 3); ctx.lineTo(s[0], s[1] + 3);
    ctx.lineWidth = 1; ctx.stroke();
  }

  var ART = '#8b7cf6', CHART = '#ffb020';
  function drawArt() {
    if (!S.art.length) return;
    var g = geometry(), pts = g ? g.corners : S.art;
    path(pts, pts.length === 4);
    strokeTwice(ART, 1.5);
    if (g) { // mark the edge that becomes the top of the saved image
      path([g.corners[0], g.corners[1]]);
      strokeTwice(ART, 4);
      var a = toScreen(g.corners[0]), b = toScreen(g.corners[1]);
      label('Top', (a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 12, ART);
    }
    S.art.forEach(function (p, i) { handle(p, ART, S.sel && S.sel.set === 'art' && S.sel.i === i); });
  }
  function label(text, x, y, color) {
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.strokeText(text, x, y);
    ctx.fillStyle = color; ctx.fillText(text, x, y);
  }

  function drawChart() {
    if (els.chartType.value !== 'dkcpro' || !S.chart.length) return;
    var c = chartCorners();
    if (c) {
      var rot = S.fit && S.fit.rotation != null ? S.fit.rotation : 0;
      var rc = c.slice(rot).concat(c.slice(0, rot));
      var H = P.homography([[0, 0], [1, 0], [1, 1], [0, 1]], rc);
      var chart = P.CHARTS.dkcpro;
      chart.patches.forEach(function (p, i) {
        var q = p.rect, dx = (q[2] - q[0]) * 0.25, dy = (q[3] - q[1]) * 0.25;
        var pts = [[q[0] + dx, q[1] + dy], [q[2] - dx, q[1] + dy], [q[2] - dx, q[3] - dy], [q[0] + dx, q[3] - dy]]
          .map(function (u) { return P.applyH(H, u[0], u[1]); });
        path(pts, true);
        var used = !S.fit || S.fit.error || S.fit.patches[i].used;
        strokeTwice(used ? '#fff' : '#ff4d4d', 1);
        // A dot of the color this patch should be, to check the match by eye.
        var m = P.applyH(H, (q[0] + q[2]) / 2, (q[1] + q[3]) / 2), s = toScreen(m);
        var ref = P.labToLinear(p.lab).map(function (v) { return Math.round(255 * P.linearToSrgb(v)); });
        ctx.beginPath(); ctx.arc(s[0], s[1], 4, 0, Math.PI * 2);
        ctx.fillStyle = 'rgb(' + ref.join(',') + ')'; ctx.fill();
        ctx.lineWidth = 1; ctx.strokeStyle = '#000'; ctx.stroke();
      });
      path(c, true);
      strokeTwice(CHART, 1.5);
    } else {
      path(S.chart, false);
      strokeTwice(CHART, 1.5);
    }
    S.chart.forEach(function (p, i) { handle(p, CHART, S.sel && S.sel.set === 'chart' && S.sel.i === i); });
  }

  function drawSpot() {
    if (els.chartType.value !== 'spot' || !S.spot) return;
    var s = toScreen(S.spot), rad = Math.max(6, spotRadius() * S.vp.zoom);
    ctx.beginPath(); ctx.arc(s[0], s[1], rad, 0, Math.PI * 2);
    strokeTwice(CHART, 2);
    handle(S.spot, CHART, S.sel && S.sel.set === 'spot');
  }

  function drawLoupe() {
    var L = S.loupe;
    if (!L) return;
    var R = 64, mag = Math.max(4 * S.vp.zoom, 2);
    var r = els.pStage.getBoundingClientRect();
    var cx = L.sx - R - 28, cy = L.sy - R - 28;
    if (cx < R + 4) cx = L.sx + R + 28;
    if (cy < R + 4) cy = L.sy + R + 28;
    if (cx > r.width - R - 4) cx = r.width - R - 4;
    if (cy > r.height - R - 4) cy = r.height - R - 4;
    var k = sizeOf(S.full)[0] / S.w, half = R / mag;
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
    ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R);
    ctx.imageSmoothingEnabled = mag < 6;
    ctx.drawImage(S.full, (L.p[0] - half) * k, (L.p[1] - half) * k, 2 * half * k, 2 * half * k, cx - R, cy - R, 2 * R, 2 * R);
    ctx.restore();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.lineWidth = 2; ctx.strokeStyle = L.color; ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - R, cy); ctx.lineTo(cx - 5, cy); ctx.moveTo(cx + 5, cy); ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy - 5); ctx.moveTo(cx, cy + 5); ctx.lineTo(cx, cy + R);
    ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.stroke();
  }

  // ------------------------------------------------------------------
  // Pointer input
  // ------------------------------------------------------------------
  function localPos(e) { var r = els.pStage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  function clampPhoto(p) { return [Math.max(0, Math.min(S.w, p[0])), Math.max(0, Math.min(S.h, p[1]))]; }

  function hit(pos, touch) {
    var lim = touch ? 26 : 13, best = null, bd = lim;
    function test(set, pts) {
      pts.forEach(function (p, i) {
        var s = toScreen(p), d = Math.hypot(s[0] - pos[0], s[1] - pos[1]);
        if (d < bd) { bd = d; best = { set: set, i: i }; }
      });
    }
    var t = els.chartType.value;
    if (t === 'dkcpro') test('chart', S.chart);
    if (t === 'spot' && S.spot) test('spot', [S.spot]);
    test('art', S.art);
    return best;
  }
  function pointsOf(set) { return set === 'art' ? S.art : set === 'chart' ? S.chart : null; }
  function setPoint(sel, p) {
    if (sel.set === 'spot') S.spot = p; else pointsOf(sel.set)[sel.i] = p;
  }
  function getPoint(sel) { return sel.set === 'spot' ? S.spot : pointsOf(sel.set)[sel.i]; }
  function colorOf(set) { return set === 'art' ? ART : CHART; }

  function changed(set) {
    if (set === 'art') { refresh(); schedulePreview(); }
    else { S.fit = null; updateCorrection(); refresh(); }
  }

  els.pStage.addEventListener('pointerdown', function (e) {
    if (!S.full) return;
    els.pStage.focus({ preventScroll: true });
    var pos = localPos(e);
    S.pointers[e.pointerId] = pos;
    try { els.pStage.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    var ids = Object.keys(S.pointers);
    if (ids.length === 2) {
      var a = S.pointers[ids[0]], b = S.pointers[ids[1]];
      S.pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), zoom: view().zoom, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
      S.drag = null; S.loupe = null; draw();
      return;
    }
    var h = S.view === 'photo' ? hit(pos, e.pointerType === 'touch') : null;
    if (h) {
      S.sel = h;
      S.drag = { type: 'point', sel: h, off: [getPoint(h)[0] - toPhoto(pos[0], pos[1])[0], getPoint(h)[1] - toPhoto(pos[0], pos[1])[1]] };
      S.loupe = { sx: pos[0], sy: pos[1], p: getPoint(h), color: colorOf(h.set) };
      draw();
    } else {
      var v = view();
      S.drag = { type: 'pan', x: pos[0], y: pos[1], tx: v.tx, ty: v.ty, moved: false };
    }
  });

  els.pStage.addEventListener('pointermove', function (e) {
    if (!S.full) return;
    var pos = localPos(e);
    if (S.pointers[e.pointerId]) S.pointers[e.pointerId] = pos;
    if (S.pinch) {
      var ids = Object.keys(S.pointers);
      if (ids.length < 2) return;
      var a = S.pointers[ids[0]], b = S.pointers[ids[1]];
      var d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      setZoom(S.pinch.zoom * d / S.pinch.d, S.pinch.mid[0], S.pinch.mid[1]);
      return;
    }
    var D = S.drag;
    if (D && D.type === 'point') {
      var p = toPhoto(pos[0], pos[1]);
      p = clampPhoto([p[0] + D.off[0], p[1] + D.off[1]]);
      setPoint(D.sel, p);
      S.loupe = { sx: pos[0], sy: pos[1], p: p, color: colorOf(D.sel.set) };
      renderStats();
      draw();
      return;
    }
    if (D && D.type === 'pan') {
      if (Math.hypot(pos[0] - D.x, pos[1] - D.y) > 4) D.moved = true;
      if (D.moved) {
        var v = view();
        v.tx = D.tx + pos[0] - D.x; v.ty = D.ty + pos[1] - D.y;
        v.fitted = false;
        els.pStage.classList.add('panning');
        S.loupe = null;
        draw();
      }
      return;
    }
    // Hovering with a mouse while a point is to be placed: show the magnifier.
    if (e.pointerType === 'mouse' && S.view === 'photo') {
      var t = nextTarget(), over = hit(pos, false);
      els.pStage.classList.toggle('placing', !!t && !over);
      els.pStage.classList.toggle('on-handle', !!over);
      S.loupe = t && !over ? { sx: pos[0], sy: pos[1], p: toPhoto(pos[0], pos[1]), color: t === 'art' ? ART : CHART } : null;
      draw();
    }
  });

  function endPointer(e) {
    delete S.pointers[e.pointerId];
    if (S.pinch) { if (Object.keys(S.pointers).length < 2) S.pinch = null; S.drag = null; return; }
    var D = S.drag;
    S.drag = null;
    els.pStage.classList.remove('panning');
    if (!D) return;
    if (D.type === 'point') {
      if (e.pointerType !== 'mouse') S.loupe = null;
      changed(D.sel.set === 'spot' ? 'chart' : D.sel.set);
      return;
    }
    if (D.type === 'pan' && !D.moved && e.type === 'pointerup' && S.view === 'photo') {
      var t = nextTarget();
      if (!t) { S.sel = null; draw(); return; }
      var p = clampPhoto(toPhoto(D.x, D.y));
      if (t === 'spot') { S.spot = p; S.sel = { set: 'spot' }; }
      else { pointsOf(t).push(p); S.sel = { set: t, i: pointsOf(t).length - 1 }; }
      if (e.pointerType !== 'mouse') S.loupe = null;
      changed(t === 'spot' ? 'chart' : t);
    }
  }
  els.pStage.addEventListener('pointerup', endPointer);
  els.pStage.addEventListener('pointercancel', endPointer);
  els.pStage.addEventListener('pointerleave', function (e) {
    if (e.pointerType === 'mouse' && !S.drag) { S.loupe = null; els.pStage.classList.remove('placing'); draw(); }
  });
  els.pStage.addEventListener('wheel', function (e) {
    if (!S.full) return;
    e.preventDefault();
    var pos = localPos(e);
    setZoom(view().zoom * Math.pow(1.0015, -e.deltaY), pos[0], pos[1]);
  }, { passive: false });
  els.pStage.addEventListener('dblclick', function (e) { if (S.full && !nextTarget()) { e.preventDefault(); fitView(); } });

  var nudgeTimer = 0;
  els.pStage.addEventListener('keydown', function (e) {
    var d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!d || !S.sel || S.view !== 'photo') return;
    var p = getPoint(S.sel);
    if (!p) return;
    e.preventDefault();
    var step = e.shiftKey ? 10 : 1;
    p = clampPhoto([p[0] + d[0] * step, p[1] + d[1] * step]);
    setPoint(S.sel, p);
    S.loupe = { sx: toScreen(p)[0], sy: toScreen(p)[1], p: p, color: colorOf(S.sel.set) };
    renderStats();
    draw();
    clearTimeout(nudgeTimer);
    var set = S.sel.set;
    nudgeTimer = setTimeout(function () { changed(set === 'spot' ? 'chart' : set); }, 250);
  });

  // ------------------------------------------------------------------
  // Controls
  // ------------------------------------------------------------------
  function setView(v) {
    if (v === 'result' && !S.preview) v = 'photo';
    S.view = v;
    document.querySelectorAll('[data-pview]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-pview') === v); });
    S.loupe = null;
    draw();
  }
  document.querySelectorAll('[data-pview]').forEach(function (b) {
    b.onclick = function () { setView(b.getAttribute('data-pview')); };
  });
  function zoomBy(f) { var r = els.pStage.getBoundingClientRect(); setZoom(view().zoom * f, r.width / 2, r.height / 2); }
  els.pZoomIn.onclick = function () { zoomBy(1.5); };
  els.pZoomOut.onclick = function () { zoomBy(1 / 1.5); };
  els.pZoomFit.onclick = function () { fitView(); };
  els.pZoom1.onclick = function () {
    // One photo (or saved) pixel per device pixel.
    var r = els.pStage.getBoundingClientRect();
    setZoom(1 / (window.devicePixelRatio || 1), r.width / 2, r.height / 2);
  };

  els.artRedo.onclick = function () { S.art = []; S.rot = 0; S.preview = null; S.sel = null; setView('photo'); refresh(); };
  els.rotLeft.onclick = function () { S.rot = (S.rot + 1) % 4; S.preview = null; refresh(); schedulePreview(); };
  els.rotRight.onclick = function () { S.rot = (S.rot + 3) % 4; S.preview = null; refresh(); schedulePreview(); };
  els.chartRedo.onclick = function () {
    S.chart = []; S.spot = null; S.chartRot = null; S.fit = null; S.sel = null;
    setView('photo');
    updateCorrection();
  };
  els.chartTurn.onclick = function () {
    var cur = S.fit && S.fit.rotation != null ? S.fit.rotation : 0;
    S.chartRot = (cur + 1) % 4;
    updateCorrection();
  };
  els.chartType.addEventListener('change', function () { saveSettings(); S.chartRot = null; setView('photo'); updateCorrection(); });
  els.corrMode.addEventListener('change', function () { saveSettings(); updateCorrection(); });
  els.sizeMode.addEventListener('change', function () { saveSettings(); refresh(); schedulePreview(); });
  ['realW', 'realH'].forEach(function (id) {
    els[id].addEventListener('input', function () { refresh(); schedulePreview(); });
  });
  els.realUnit.addEventListener('change', function () { saveSettings(); refresh(); });
  var qOut = document.querySelector('output[for="jpegQuality"]');
  function showQuality() { qOut.textContent = Math.round(parseFloat(els.jpegQuality.value) * 100) + '%'; }
  els.jpegQuality.addEventListener('input', function () { showQuality(); saveSettings(); });
  els.savePhoto.onclick = save;
  els.photoFile.addEventListener('change', function () {
    var f = els.photoFile.files[0];
    els.photoFile.value = '';
    if (f) loadFile(f);
  });
  ['dragenter', 'dragover'].forEach(function (t) {
    els.pStage.addEventListener(t, function (e) { e.preventDefault(); els.pStage.classList.add('dragover'); });
  });
  ['dragleave', 'drop'].forEach(function (t) {
    els.pStage.addEventListener(t, function (e) { e.preventDefault(); els.pStage.classList.remove('dragover'); });
  });
  els.pStage.addEventListener('drop', function (e) {
    var f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });
  window.addEventListener('resize', function () {
    if (!S.active) return;
    if (S.vp.fitted) fitView('photo');
    if (S.vr.fitted) fitView('result');
    draw();
  });

  loadSettings();
  showQuality();

  window.VectoriousPhotoUI = {
    activate: function () {
      S.active = true;
      requestAnimationFrame(function () {
        if (S.full && S.vp.fitted !== false) fitView('photo');
        if (S.preview && S.vr.fitted !== false) fitView('result');
        refresh();
      });
    },
    deactivate: function () { S.active = false; },
    loadFile: loadFile
  };
})();
