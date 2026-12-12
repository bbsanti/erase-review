/* Erase Review (web). Pick an ORIGINAL frames folder and an ERASED frames folder; flip between the two versions of
   every frame, give it a verdict, write a comment and draw on it. Port of the desktop erase_review.py: the feedback
   folder it writes (feedback.json, FEEDBACK.md, annotated/) has the same layout, and each tool reads the other's.

   Saving: in Chrome / Edge the feedback is written to <erased>/_feedback (or a folder you pick). Elsewhere it is kept
   in the browser and you download it as a .zip. A copy always goes to localStorage, so a reload loses nothing. */
'use strict';
(() => {
  const IMG_RE = /\.(png|jpe?g|bmp|webp|gif|tiff?)$/i;
  const MAX_DEPTH = 4;
  const COLORS = [['red', '#ff3b30'], ['yellow', '#ffd60a'], ['cyan', '#32d4ff'], ['lime', '#4cd964'],
                  ['magenta', '#ff2dff'], ['white', '#ffffff']];
  const COLOR_NAME = Object.fromEntries(COLORS.map(([n, h]) => [h, n]));
  const VERDICTS = [['ok', 'OK', '#34c759', '1'], ['fix', 'Needs fix', '#ff453a', '2'],
                    ['unsure', 'Unsure', '#ff9f0a', '3'], ['', 'No verdict', '#9a9a9a', '0']];
  const VLABEL = Object.fromEntries(VERDICTS.map(v => [v[0], v[1]]));
  const VCOLOR = Object.fromEntries(VERDICTS.map(v => [v[0], v[2]]));
  const TOOLS = [['pen', 'Pen', 'P'], ['box', 'Box', 'B'], ['ellipse', 'Ellipse', 'O'], ['arrow', 'Arrow', 'A'],
                 ['text', 'Text', 'T'], ['eraser', 'Erase drawing', 'X'], ['pan', 'Pan', 'H']];
  const MARK = { ok: '✓', fix: '✗', unsure: '?' };
  const FONT = '"Segoe UI", Arial, sans-serif';
  const CAN_PICK = typeof window.showDirectoryPicker === 'function';

  const $ = id => document.getElementById(id);
  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
  const clone = o => JSON.parse(JSON.stringify(o));
  const pad2 = n => String(n).padStart(2, '0');
  const nowIso = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:` +
           `${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const dirname = p => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
  const basename = p => p.slice(p.lastIndexOf('/') + 1);
  const stripExt = p => p.replace(/\.[^./]+$/, '');
  const stemKey = p => stripExt(p).toLowerCase();

  const S = {
    started: false,
    src: { orig: null, erased: null, masks: null },     // {name, entries:[{path, getFile}], handle, feedbackFile}
    fbDir: null, fbWhere: '',
    pairs: [], byKey: new Map(), keys: [], subs: [],
    frames: {}, viewKeys: [], idx: 0, itemEls: null,
    zoom: null, cx: 0.5, cy: 0.5,
    view: 'erased', mask: false, keepZoom: false,
    diffMode: 'amount', gain: 2, under: false, prevView: 'erased',
    tool: 'pen', color: COLORS[0][1], width: 3,
    undo: {}, redo: {}, dirty: new Set(), saveTimer: null, pending: 0,
    shownKey: null, warn: '', panels: [], draft: null, drag: null,
    cache: new Map(), loading: new Map(), sizes: new Map(), md5s: new Map(),
    storeKey: '', cssW: 1, cssH: 1, dpr: 1, rafPending: false, loadErr: '',
  };

  // ================================================================ folder scanning and pairing
  async function scanHandle(dir) {
    const entries = [];
    let feedbackFile = null;
    async function walk(d, prefix, depth) {
      for await (const [name, h] of d.entries()) {
        if (name.startsWith('.')) continue;
        if (h.kind === 'directory') {
          if (depth === 0 && name === '_feedback') {
            try { feedbackFile = await (await h.getFileHandle('feedback.json')).getFile(); } catch (e) { /* none */ }
            continue;
          }
          if (name.startsWith('_') || depth >= MAX_DEPTH) continue;
          await walk(h, prefix + name + '/', depth + 1);
        } else if (IMG_RE.test(name)) {
          entries.push({ path: prefix + name, getFile: () => h.getFile() });
        }
      }
    }
    await walk(dir, '', 0);
    return { name: dir.name, entries, handle: dir, feedbackFile };
  }

  function scanFileList(files) {
    const list = [...files];
    if (!list.length) return null;
    const name = (list[0].webkitRelativePath || list[0].name).split('/')[0];
    const entries = [];
    let feedbackFile = null;
    for (const f of list) {
      const parts = (f.webkitRelativePath || f.name).split('/').slice(1);
      if (!parts.length) continue;
      const dirs = parts.slice(0, -1), fname = parts[parts.length - 1];
      if (dirs.length === 1 && dirs[0] === '_feedback' && fname === 'feedback.json') { feedbackFile = f; continue; }
      if (fname.startsWith('.') || dirs.length > MAX_DEPTH || dirs.some(d => d.startsWith('_') || d.startsWith('.'))) continue;
      if (IMG_RE.test(fname)) entries.push({ path: parts.join('/'), getFile: async () => f });
    }
    return { name, entries, handle: null, feedbackFile };
  }

  function uniqueByName(list) {
    const m = new Map();
    for (const x of list) {
      const k = stemKey(basename(x.path));
      m.set(k, m.has(k) ? null : x);
    }
    return m;
  }

  function pairUp(o, e, m) {
    const exact = new Map(), byStem = new Map();
    for (const x of o.entries) {
      exact.set(x.path.toLowerCase(), x);
      if (!byStem.has(stemKey(x.path))) byStem.set(stemKey(x.path), x);
    }
    let pairs = [];
    for (const x of e.entries) {
      const oo = exact.get(x.path.toLowerCase()) || byStem.get(stemKey(x.path));
      if (oo) pairs.push({ key: x.path, e: x, o: oo, m: null });
    }
    let byName = false;
    if (!pairs.length) {          // folders picked at different levels: pair by file name where it is unique
      const ou = uniqueByName(o.entries);
      for (const [k, x] of uniqueByName(e.entries)) {
        const oo = x && ou.get(k);
        if (oo) pairs.push({ key: x.path, e: x, o: oo, m: null });
      }
      byName = pairs.length > 0;
    }
    if (m) {
      const mx = new Map(), ms = new Map();
      for (const x of m.entries) { mx.set(x.path.toLowerCase(), x); ms.set(stemKey(x.path), x); }
      const mn = uniqueByName(m.entries);
      for (const p of pairs) {
        p.m = mx.get(p.key.toLowerCase()) || ms.get(stemKey(p.key)) || mn.get(stemKey(basename(p.key))) || null;
      }
    }
    pairs.sort((a, b) => {
      const da = dirname(a.key), db = dirname(b.key);
      if (!da !== !db) return da ? 1 : -1;          // frames directly in the folder first, like the desktop tool
      return collator.compare(da, db) || collator.compare(basename(a.key), basename(b.key));
    });
    return { pairs, byName };
  }

  // ================================================================ file system helpers (Chrome / Edge)
  async function dirFor(root, rel, create) {
    const parts = rel.split('/');
    let d = root;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create });
    return [d, parts[parts.length - 1]];
  }
  async function writeFile(root, rel, data) {
    const [d, n] = await dirFor(root, rel, true);
    const fh = await d.getFileHandle(n, { create: true });
    const w = await fh.createWritable();
    try { await w.write(data); await w.close(); } catch (err) { try { await w.abort(); } catch (e) { /* ignore */ } throw err; }
  }
  async function removeFile(root, rel) {
    try { const [d, n] = await dirFor(root, rel, false); await d.removeEntry(n); }
    catch (err) { if (err.name !== 'NotFoundError') throw err; }
  }
  async function fileExists(root, rel) {
    try { const [d, n] = await dirFor(root, rel, false); await d.getFileHandle(n); return true; }
    catch (e) { return false; }
  }

  // serial queue for disk writes and annotated-image exports
  let jobChain = Promise.resolve();
  function queueJob(fn) {
    S.pending++;
    const p = jobChain.then(fn).finally(() => { S.pending--; });
    jobChain = p.catch(() => {});
    return p;
  }

  async function logError(err, where) {
    console.error(where, err);
    setSaveLbl('err', `⚠ ${where}: ${err && err.message ? err.message : err}`);
    if (!S.fbDir) return;
    try {
      const fh = await S.fbDir.getFileHandle('erase_review_errors.log', { create: true });
      const size = (await fh.getFile()).size;
      const w = await fh.createWritable({ keepExistingData: true });
      await w.seek(size);
      await w.write(`--- ${nowIso()} ${where}\n${err && err.stack ? err.stack : err}\n\n`);
      await w.close();
    } catch (e) { /* the log is best effort */ }
  }

  // ================================================================ shapes
  function shapeBbox(sh) {
    const xs = sh.points.map(p => p[0]), ys = sh.points.map(p => p[1]);
    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    if (sh.type === 'text') { x1 += 9 * (sh.text || '').length + 10; y0 -= 12; y1 += 12; }
    return [x0, y0, x1, y1];
  }

  function describeShape(sh) {
    const col = COLOR_NAME[sh.color] || sh.color;
    const r = Math.round;
    if (sh.type === 'text') {
      const [x, y] = sh.points[0];
      return `${col} text "${sh.text || ''}" at x ${r(x)}, y ${r(y)}`;
    }
    if (sh.type === 'arrow') {
      const [ax, ay] = sh.points[0], [bx, by] = sh.points[sh.points.length - 1];
      return `${col} arrow from (${r(ax)}, ${r(ay)}) pointing at (${r(bx)}, ${r(by)})`;
    }
    const [x0, y0, x1, y1] = shapeBbox(sh);
    const extra = sh.type === 'pen' ? ` (${sh.points.length} pts)` : '';
    return `${col} ${sh.type}${extra} around x ${r(x0)}-${r(x1)}, y ${r(y0)}-${r(y1)}`;
  }

  /* Draw shapes with a dark outline so every colour reads on any background. tf: frame xy -> canvas xy. */
  function drawShapes(ctx, shapes, tf, widthFn, fontPx) {
    ctx.save();
    ctx.lineJoin = 'round';
    const stroke = (col, w) => { ctx.strokeStyle = col; ctx.lineWidth = w; ctx.stroke(); };
    for (const sh of shapes) {
      const col = sh.color || '#ff3b30';
      const w = Math.max(1, Math.round(widthFn(sh.width || 3)));
      const pts = sh.points.map(([x, y]) => tf(x, y));
      const [x0, y0] = pts[0], [x1, y1] = pts[pts.length - 1];
      ctx.lineCap = 'round';
      if (sh.type === 'pen') {
        if (pts.length === 1) {
          const r = w / 2 + 1;
          ctx.beginPath(); ctx.arc(x0, y0, r + 1, 0, 2 * Math.PI); ctx.fillStyle = '#000'; ctx.fill();
          ctx.beginPath(); ctx.arc(x0, y0, r, 0, 2 * Math.PI); ctx.fillStyle = col; ctx.fill();
          continue;
        }
        ctx.beginPath(); ctx.moveTo(x0, y0);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        stroke('#000', w + 2); stroke(col, w);
      } else if (sh.type === 'box' || sh.type === 'ellipse') {
        const bx = Math.min(x0, x1), by = Math.min(y0, y1), bw = Math.abs(x1 - x0), bh = Math.abs(y1 - y0);
        if (bw < 1 || bh < 1) continue;
        ctx.beginPath();
        if (sh.type === 'box') ctx.rect(bx, by, bw, bh);
        else ctx.ellipse(bx + bw / 2, by + bh / 2, bw / 2, bh / 2, 0, 0, 2 * Math.PI);
        stroke('#000', w + 2); stroke(col, w);
      } else if (sh.type === 'arrow') {
        const ang = Math.atan2(y1 - y0, x1 - x0), L = 8 + 3 * w;
        const ex = x1 - 0.7 * L * Math.cos(ang), ey = y1 - 0.7 * L * Math.sin(ang);
        ctx.lineCap = 'butt';
        ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(ex, ey);
        stroke('#000', w + 2); stroke(col, w);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - L * Math.cos(ang - 0.45), y1 - L * Math.sin(ang - 0.45));
        ctx.lineTo(x1 - L * Math.cos(ang + 0.45), y1 - L * Math.sin(ang + 0.45));
        ctx.closePath();
        ctx.fillStyle = col; ctx.fill(); ctx.strokeStyle = '#000'; ctx.lineWidth = 1; ctx.stroke();
      } else if (sh.type === 'text') {
        ctx.font = `bold ${fontPx}px ${FONT}`;
        ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
        ctx.lineWidth = 4; ctx.strokeStyle = '#000'; ctx.strokeText(sh.text || '', x0, y0);
        ctx.fillStyle = col; ctx.fillText(sh.text || '', x0, y0);
      }
    }
    ctx.restore();
  }

  // ================================================================ images
  async function loadImages(key) {
    if (S.cache.has(key)) {
      const v = S.cache.get(key);
      S.cache.delete(key); S.cache.set(key, v);
      return v;
    }
    if (S.loading.has(key)) return S.loading.get(key);
    const pr = (async () => {
      const p = S.byKey.get(key);
      const [ef, of] = await Promise.all([p.e.getFile(), p.o.getFile()]);
      const [e, o] = await Promise.all([createImageBitmap(ef), createImageBitmap(of)]);
      let m = null;
      if (p.m) {
        try {
          m = await createImageBitmap(await p.m.getFile());
          if (m.width !== e.width || m.height !== e.height) m = null;
        } catch (err) { m = null; }
      }
      const v = { o, e, m, w: e.width, h: e.height };
      S.sizes.set(key, [v.w, v.h]);
      S.cache.set(key, v);
      while (S.cache.size > 10) S.cache.delete(S.cache.keys().next().value);
      return v;
    })();
    S.loading.set(key, pr);
    try { return await pr; } finally { S.loading.delete(key); }
  }

  function prefetch() {
    for (const j of [S.idx + 1, S.idx - 1]) {
      if (j >= 0 && j < S.viewKeys.length) loadImages(S.viewKeys[j]).catch(() => {});
    }
  }

  async function fileMd5(key) {
    const f = await S.byKey.get(key).e.getFile();
    const c = S.md5s.get(key);
    if (c && c.lm === f.lastModified && c.size === f.size) return c.md5;
    const md5 = MD5.hex(new Uint8Array(await f.arrayBuffer())).slice(0, 12);
    S.md5s.set(key, { lm: f.lastModified, size: f.size, md5 });
    return md5;
  }

  // ================================================================ view geometry
  const curKey = () => (S.viewKeys.length ? S.viewKeys[S.idx] : null);

  function layout() {
    const n = S.view === 'split' ? 2 : 1, gap = n === 2 ? 6 : 0;
    return { n, gap, pw: (S.cssW - gap * (n - 1)) / n, cw: S.cssW, ch: S.cssH };
  }
  function panelIndex(x) {
    const { n, pw, gap } = layout();
    return Math.min(n - 1, Math.max(0, Math.floor(x / (pw + gap))));
  }
  function toFrame(x, y) {
    const P = S.panels[Math.min(panelIndex(x), S.panels.length - 1)];
    const fx = clamp((x - P.ox) / P.z, 0, P.w - 1), fy = clamp((y - P.oy) / P.z, 0, P.h - 1);
    return [Math.round(fx * 10) / 10, Math.round(fy * 10) / 10];
  }
  const toScreen = (P, fx, fy) => [P.ox + fx * P.z, P.oy + fy * P.z];

  // ================================================================ render
  function requestRender() {
    if (S.rafPending) return;
    S.rafPending = true;
    requestAnimationFrame(() => { S.rafPending = false; render(); });
  }

  function maskEdge(m, vx0, vy0, vw, vh, outW, outH) {
    const c = S.edgeCanvas || (S.edgeCanvas = document.createElement('canvas'));
    c.width = outW; c.height = outH;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = false;
    x.clearRect(0, 0, outW, outH);
    x.drawImage(m, vx0, vy0, vw, vh, 0, 0, outW, outH);
    const id = x.getImageData(0, 0, outW, outH), d = id.data;
    const on = new Uint8Array(outW * outH);
    for (let i = 0; i < on.length; i++) on[i] = d[4 * i] > 127 ? 1 : 0;
    for (let yy = 0, i = 0; yy < outH; yy++) {
      for (let xx = 0; xx < outW; xx++, i++) {
        const edge = on[i] && ((yy > 0 && !on[i - outW]) || (yy < outH - 1 && !on[i + outW]) ||
                               (xx > 0 && !on[i - 1]) || (xx < outW - 1 && !on[i + 1]));
        const j = 4 * i;
        if (edge) { d[j] = 0; d[j + 1] = 255; d[j + 2] = 0; d[j + 3] = 255; } else d[j + 3] = 0;
      }
    }
    x.putImageData(id, 0, 0);
    return c;
  }

  // ================================================================ difference view
  // Full-resolution difference of ERASED vs ORIGINAL, computed once per frame and kept with the cached images.
  function diffData(v) {
    if (v.diff) return v.diff;
    const { w, h } = v, n = w * h;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(v.o, 0, 0, w, h); const od = x.getImageData(0, 0, w, h).data;
    x.clearRect(0, 0, w, h); x.drawImage(v.e, 0, 0); const ed = x.getImageData(0, 0, w, h).data;
    const d = new Uint8Array(n), s = new Int16Array(n), le = new Uint8Array(n), hist = new Uint32Array(511);
    let changed = 0, ident = 0;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const dr = Math.abs(ed[j] - od[j]), dg = Math.abs(ed[j + 1] - od[j + 1]), db = Math.abs(ed[j + 2] - od[j + 2]);
      const m = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
      d[i] = m;
      const ly = (ed[j] * 299 + ed[j + 1] * 587 + ed[j + 2] * 114) / 1000 | 0;
      const lo = (od[j] * 299 + od[j + 1] * 587 + od[j + 2] * 114) / 1000 | 0;
      s[i] = ly - lo; le[i] = ly; hist[ly - lo + 255]++;
      if (m > 12) changed++; else if (m <= 1) ident++;
    }
    let acc = 0, med = 0;                         // median brightness change = global colour shift
    for (let k = 0; k < 511; k++) { acc += hist[k]; if (acc >= n / 2) { med = k - 255; break; } }
    v.diff = { d, s, le, changed: 100 * changed / n, identical: 100 * ident / n, tone: med, canvas: null, sig: '' };
    return v.diff;
  }

  function diffCanvas(v) {
    const D = diffData(v), sig = `${S.diffMode}|${S.gain}|${S.under}`;
    if (D.canvas && D.sig === sig) return D.canvas;
    const { w, h } = v, n = w * h, g = S.gain, under = S.under;
    const c = D.canvas || document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d');
    const id = x.createImageData(w, h), px = id.data;
    if (S.diffMode === 'amount') {
      const stops = [[0, 0, 0], [110, 30, 150], [235, 95, 35], [255, 240, 90], [255, 255, 255]];
      const lut = new Float32Array(256 * 4);
      for (let k = 0; k < 256; k++) {
        const t = Math.min(1, k * g / 255), xx = t * (stops.length - 1), i = Math.min(stops.length - 2, xx | 0), f = xx - i;
        for (let ch = 0; ch < 3; ch++) lut[4 * k + ch] = stops[i][ch] * (1 - f) + stops[i + 1][ch] * f;
        lut[4 * k + 3] = Math.min(1, t * 3);
      }
      for (let i = 0, j = 0; i < n; i++, j += 4) {
        const k = 4 * D.d[i], a = lut[k + 3], b = under ? D.le[i] * 0.35 * (1 - a) : 0, m = under ? a : 1;
        px[j] = b + lut[k] * m; px[j + 1] = b + lut[k + 1] * m; px[j + 2] = b + lut[k + 2] * m; px[j + 3] = 255;
      }
    } else {
      for (let i = 0, j = 0; i < n; i++, j += 4) {
        const sv = D.s[i] * g / 255, t = Math.min(1, Math.abs(sv)), a = Math.min(1, 2 * t);
        const col = sv < 0 ? [50, 140, 255] : [255, 70, 50];
        if (under) {
          const b = D.le[i] * 0.35 * (1 - a);
          px[j] = b + col[0] * a; px[j + 1] = b + col[1] * a; px[j + 2] = b + col[2] * a;
        } else { px[j] = col[0] * t; px[j + 1] = col[1] * t; px[j + 2] = col[2] * t; }
        px[j + 3] = 255;
      }
    }
    x.putImageData(id, 0, 0);
    D.canvas = c; D.sig = sig;
    return c;
  }

  function render() {
    const cv = $('cv'), ctx = cv.getContext('2d');
    ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, S.cssW, S.cssH);
    S.panels = [];
    const key = curKey();
    if (!key) { setStatus(S.started ? 'No frames match this filter' : ''); return; }
    const v = S.cache.get(key);
    if (!v) {
      setStatus(S.loadErr || `Loading ${key}…`, !!S.loadErr);
      if (!S.loadErr) {
        loadImages(key).then(() => { if (curKey() === key) requestRender(); })
          .catch(err => { S.loadErr = `Could not load ${key}: ${err.message || err}`; requestRender(); });
      }
      return;
    }
    const { o, e, m, w, h } = v;
    const { n, pw, gap, ch } = layout();
    const z = S.zoom || Math.min(pw / w, ch / h);
    const sw = Math.min(w, pw / z), sh = Math.min(h, ch / z);
    S.cx = clamp(S.cx, sw / 2 / w, 1 - sw / 2 / w);
    S.cy = clamp(S.cy, sh / 2 / h, 1 - sh / 2 / h);
    const kinds = n === 2 ? ['original', 'erased'] : [S.view];
    const ent = S.frames[key] || {};
    let shapes = ent.shapes || [];
    if (S.draft && S.draft.points.length) shapes = shapes.concat([S.draft]);
    let edge = null, ex0 = 0, ey0 = 0, evw = 0, evh = 0;
    for (let i = 0; i < kinds.length; i++) {
      const px0 = i * (pw + gap);
      const ox = px0 + pw / 2 - S.cx * w * z, oy = ch / 2 - S.cy * h * z;
      ctx.save();
      ctx.beginPath(); ctx.rect(px0, 0, pw, ch); ctx.clip();
      ctx.imageSmoothingEnabled = z < 2; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(kinds[i] === 'original' ? o : kinds[i] === 'diff' ? diffCanvas(v) : e, ox, oy, w * z, h * z);
      if (S.mask && m) {
        if (!edge) {
          ex0 = clamp((px0 - ox) / z, 0, w); ey0 = clamp(-oy / z, 0, h);
          evw = clamp((px0 + pw - ox) / z, 0, w) - ex0; evh = clamp((ch - oy) / z, 0, h) - ey0;
          const outW = Math.max(1, Math.round(evw * z * S.dpr)), outH = Math.max(1, Math.round(evh * z * S.dpr));
          if (evw > 0 && evh > 0) edge = maskEdge(m, ex0, ey0, evw, evh, outW, outH);
        }
        if (edge) { ctx.imageSmoothingEnabled = false; ctx.drawImage(edge, ox + ex0 * z, oy + ey0 * z, evw * z, evh * z); }
      }
      drawShapes(ctx, shapes, (fx, fy) => [ox + fx * z, oy + fy * z], wd => wd, 15);
      ctx.restore();
      S.panels.push({ ox, oy, z, w, h });
      const label = kinds[i] === 'original' ? 'ORIGINAL' : kinds[i] === 'erased' ? 'ERASED'
        : S.diffMode === 'amount' ? `DIFFERENCE  ×${S.gain}` : `DARKER (blue) / BRIGHTER (red)  ×${S.gain}`;
      ctx.font = `bold 15px ${FONT}`; ctx.textBaseline = 'top'; ctx.textAlign = 'left';
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = '#000'; ctx.fillRect(px0 + 6, 9, tw + 12, 24);
      ctx.fillStyle = { original: '#ffcc00', erased: '#4fc3f7' }[kinds[i]] || '#ff8a65'; ctx.fillText(label, px0 + 12, 13);
    }
    if (n === 2) { ctx.fillStyle = '#3c3c3c'; ctx.fillRect(pw, 0, gap, ch); }
    const st = ent.status || '';
    const ztxt = S.zoom == null ? 'fit' : `${Math.round(S.zoom * 100)}%`;
    let dtxt = '';
    if (kinds[0] === 'diff') {
      const D = diffData(v);
      dtxt = `   |  changed ${D.changed.toFixed(1)}%   identical ${D.identical.toFixed(1)}%   ` +
             `overall brightness shift ${D.tone >= 0 ? '+' : ''}${D.tone}`;
    }
    setStatus(`${S.idx + 1}/${S.viewKeys.length}   ${key}   view: ${n === 1 ? kinds[0] : 'side by side'}` +
              `   zoom ${ztxt}   verdict: ${VLABEL[st] ?? st}   drawings: ${(ent.shapes || []).length}${dtxt}` +
              `${S.mask && !m ? '   mask: none' : ''}${S.warn}`, !!S.warn);
  }

  function setStatus(text, warn) {
    const el = $('status');
    el.textContent = text;
    el.classList.toggle('warn', !!warn);
  }

  // ================================================================ list
  function itemText(key) {
    const ent = S.frames[key];
    const mark = MARK[(ent || {}).status || ''] || (ent ? '•' : ' ');
    const pen = ent && ((ent.comment || '').trim() || (ent.shapes || []).length) ? ' ✎' : '';
    const name = $('subSel').value === '/' ? key : basename(key);
    return [mark, name + pen];
  }
  function fillItem(el, key) {
    const [mark, txt] = itemText(key);
    el.innerHTML = '';
    const mk = document.createElement('span'); mk.className = 'mk'; mk.textContent = mark;
    el.append(mk, document.createTextNode(txt));
    el.title = key;
    const st = (S.frames[key] || {}).status || '';
    el.style.color = st ? VCOLOR[st] : '';
  }
  function passes(key) {
    const sub = $('subSel').value;
    if (sub !== '/' && dirname(key) !== sub) return false;
    const ent = S.frames[key], st = (ent || {}).status || '';
    switch ($('filterSel').value) {
      case 'Not reviewed': return !ent;
      case 'With feedback': return !!ent;
      case 'Needs fix': return st === 'fix';
      case 'Unsure': return st === 'unsure';
      case 'OK': return st === 'ok';
      default: return true;
    }
  }
  function refillList(keep) {
    const cur = keep ? curKey() : null;
    pullComment();
    flush();
    S.viewKeys = S.keys.filter(passes);
    const list = $('list');
    list.textContent = '';
    const frag = document.createDocumentFragment();
    S.viewKeys.forEach((k, i) => {
      const d = document.createElement('div');
      d.className = 'item'; d.dataset.i = i;
      fillItem(d, k);
      frag.appendChild(d);
    });
    list.appendChild(frag);
    S.itemEls = list.children;
    updateCounts();
    if (keep) {
      const i = cur ? S.viewKeys.indexOf(cur) : -1;
      S.idx = i >= 0 ? i : 0;
      if (S.viewKeys.length) show(S.idx);
      else { S.shownKey = null; $('comment').value = ''; requestRender(); }
    }
  }
  function updateItem(key) {
    const i = S.viewKeys.indexOf(key);
    if (i >= 0 && S.itemEls[i]) fillItem(S.itemEls[i], key);
    updateCounts();
  }
  function updateCounts() {
    const fr = Object.values(S.frames);
    const c = s => fr.filter(e => (e.status || '') === s).length;
    $('counts').textContent = `${S.viewKeys.length} shown of ${S.keys.length}   ·   reviewed ${fr.length}\n` +
                              `✗ fix ${c('fix')}   ? unsure ${c('unsure')}   ✓ ok ${c('ok')}`;
  }
  function selectItem() {
    for (const el of $('list').querySelectorAll('.item.sel')) el.classList.remove('sel');
    const el = S.itemEls && S.itemEls[S.idx];
    if (el) { el.classList.add('sel'); el.scrollIntoView({ block: 'nearest' }); }
  }

  // ================================================================ navigation and view
  function show(i) {
    if (!S.viewKeys.length) return;
    pullComment();
    flush();
    S.idx = clamp(i, 0, S.viewKeys.length - 1);
    const key = curKey();
    selectItem();
    const ent = S.frames[key] || {};
    setVerdictUI(ent.status || '');
    $('comment').value = ent.comment || '';
    S.shownKey = key;
    S.warn = '';
    S.loadErr = '';
    S.draft = null;
    if (!S.keepZoom) { S.zoom = null; S.cx = S.cy = 0.5; }
    requestRender();
    prefetch();
    if (ent.erased_md5) {
      const want = ent.erased_md5;
      fileMd5(key).then(md5 => {
        if (md5 !== want && curKey() === key) {
          S.warn = '   ⚠ the erased image has CHANGED since this feedback was written';
          requestRender();
        }
      }).catch(() => {});
    }
  }
  const step = d => show(S.idx + d);

  function setView(v) {
    S.view = v;
    for (const r of document.querySelectorAll('input[name=view]')) r.checked = r.value === v;
    requestRender();
  }
  const flip = () => setView(S.view === 'erased' ? 'original' : 'erased');
  const cycleView = () => { const o = ['erased', 'original', 'split', 'diff']; setView(o[(o.indexOf(S.view) + 1) % o.length]); };
  function toggleDiff() {
    if (S.view === 'diff') setView(S.prevView || 'erased');
    else { S.prevView = S.view; setView('diff'); }
  }
  function diffChanged() {                     // changing a difference setting shows the difference
    if (S.view !== 'diff') { S.prevView = S.view; setView('diff'); } else requestRender();
  }
  function setGain(g) {
    S.gain = clamp(Math.round(g), 1, 64);
    $('gainRange').value = S.gain; $('gainVal').textContent = S.gain;
    diffChanged();
  }
  const toggleMask = () => { S.mask = !S.mask; $('maskChk').checked = S.mask; requestRender(); };
  const fit = () => { S.zoom = null; S.cx = S.cy = 0.5; requestRender(); };

  function setTool(t) {
    S.tool = t;
    for (const b of $('tools').children) b.classList.toggle('on', b.dataset.tool === t);
    $('cv').style.cursor = { pan: 'grab', eraser: 'pointer', text: 'text' }[t] || 'crosshair';
  }
  function setColor(c) {
    S.color = c;
    for (const b of $('colors').children) b.classList.toggle('on', b.dataset.color === c);
  }
  function setVerdictUI(v) {
    for (const b of $('verdicts').children) {
      const on = b.dataset.v === v;
      b.style.background = on ? VCOLOR[v] : '';
      b.style.color = on ? '#fff' : '';
      b.style.borderColor = on ? VCOLOR[v] : '';
    }
  }

  // ================================================================ editing
  function ensure(key) {
    return S.frames[key] || (S.frames[key] = { status: '', comment: '', shapes: [] });
  }
  const shapesOf = key => ((S.frames[key] || {}).shapes || []);

  function pushUndo(key) {
    (S.undo[key] || (S.undo[key] = [])).push(clone(shapesOf(key)));
    S.redo[key] = [];
  }
  function addShape(key, sh) {
    pushUndo(key);
    const ent = ensure(key);
    (ent.shapes || (ent.shapes = [])).push(sh);
    changed(key);
  }
  function undo() {
    const key = curKey(), st = S.undo[key];
    if (!st || !st.length) return;
    (S.redo[key] || (S.redo[key] = [])).push(clone(shapesOf(key)));
    ensure(key).shapes = st.pop();
    changed(key);
  }
  function redo() {
    const key = curKey(), st = S.redo[key];
    if (!st || !st.length) return;
    (S.undo[key] || (S.undo[key] = [])).push(clone(shapesOf(key)));
    ensure(key).shapes = st.pop();
    changed(key);
  }
  function clearShapes() {
    const key = curKey();
    if (key && shapesOf(key).length) { pushUndo(key); ensure(key).shapes = []; changed(key); }
  }
  function setVerdict(v) {
    const key = curKey();
    if (!key) return;
    ensure(key).status = v;
    setVerdictUI(v);
    changed(key);
  }

  function eraseAt(x, y) {
    const key = curKey(), shapes = shapesOf(key);
    if (!shapes.length) return;
    const P = S.panels[Math.min(panelIndex(x), S.panels.length - 1)];
    let best = 12, bi = -1;
    shapes.forEach((sh, i) => {
      const pts = sh.points.map(p => toScreen(P, p[0], p[1]));
      let dd;
      if (sh.type === 'text') {
        const [tx, ty] = pts[0];
        dd = tx - 4 <= x && x <= tx + 9 * (sh.text || '').length + 4 && Math.abs(y - ty) <= 12 ? 0 : 99;
      } else if (sh.type === 'box' || sh.type === 'ellipse') {
        const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1];
        const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
        const inside = x0 <= x && x <= x1 && y0 <= y && y <= y1;
        dd = inside ? Math.min(Math.abs(x - x0), Math.abs(x - x1), Math.abs(y - y0), Math.abs(y - y1))
                    : Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1));
      } else {
        dd = 99;
        const segs = pts.length > 1 ? pts.slice(1).map((p, j) => [pts[j], p]) : [[pts[0], pts[0]]];
        for (const [[ax, ay], [bx, by]] of segs) {
          const vx = bx - ax, vy = by - ay, L2 = vx * vx + vy * vy;
          const t = L2 ? clamp(((x - ax) * vx + (y - ay) * vy) / L2, 0, 1) : 0;
          dd = Math.min(dd, Math.hypot(x - (ax + t * vx), y - (ay + t * vy)));
        }
      }
      if (dd <= best) { best = dd; bi = i; }
    });
    if (bi >= 0) { pushUndo(key); shapes.splice(bi, 1); changed(key); }
  }

  function changed(key) {
    markDirty(key);
    updateItem(key);
    requestRender();
  }

  // ================================================================ saving
  function setSaveLbl(kind, text) {
    const el = $('saveLbl');
    el.className = kind;
    el.textContent = text || { ok: '✓ saved', busy: '● saving…', err: '⚠ not saved' }[kind];
  }
  function markDirty(key) {
    key = key || curKey();
    if (!key) return;
    S.dirty.add(key);
    setSaveLbl('busy');
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(flush, 700);
  }
  function pullComment() {
    const key = S.shownKey;
    if (!key) return;
    const txt = $('comment').value;
    if (((S.frames[key] || {}).comment || '') !== txt) {
      ensure(key).comment = txt;
      S.dirty.add(key);
      updateItem(key);
    }
  }
  const isEmpty = ent => !ent.status && !(ent.comment || '').trim() && !(ent.shapes || []).length;

  function annotatedPaths(key) {
    const sub = dirname(key), stem = stripExt(basename(key));
    const ad = 'annotated/' + (sub ? sub + '/' : '');
    return { full: ad + stem + '.jpg', zoom: ad + stem + '_zoom.jpg' };
  }

  let flushChain = Promise.resolve();
  function flush() {
    flushChain = flushChain.then(doFlush).catch(err => logError(err, 'save'));
    return flushChain;
  }
  async function doFlush() {
    clearTimeout(S.saveTimer); S.saveTimer = null;
    pullComment();
    if (!S.dirty.size) return;
    const keys = [...S.dirty].sort();
    S.dirty.clear();
    const t = nowIso(), exports = [];
    for (const key of keys) {
      const ent = S.frames[key];
      const p = S.byKey.get(key);
      if (!ent || !p) continue;
      if (isEmpty(ent)) { delete S.frames[key]; exports.push([key, null]); updateItem(key); continue; }
      const ap = annotatedPaths(key);
      Object.assign(ent, {
        updated: t,
        original: `${S.src.orig.name}/${p.o.path}`,
        erased: `${S.src.erased.name}/${p.e.path}`,
        mask: p.m ? `${S.src.masks.name}/${p.m.path}` : null,
        annotated: ap.full,
        annotated_zoom: (ent.shapes || []).length ? ap.zoom : null,
      });
      if (S.sizes.has(key)) ent.image_size = S.sizes.get(key);
      try { ent.erased_md5 = await fileMd5(key); } catch (err) { /* unreadable: keep the old one */ }
      exports.push([key, clone(ent)]);
    }
    await saveAll();
    if (S.fbDir) {
      for (const [key, ent] of exports) {
        queueJob(() => (ent ? exportAnnotated(key, ent) : removeAnnotated(key))).catch(err => logError(err, `export ${key}`));
      }
    }
  }

  function feedbackDoc() {
    return {
      version: 1, tool: 'erase-review-web',
      original_root: S.src.orig.name, erased_root: S.src.erased.name,
      masks_root: S.src.masks ? S.src.masks.name : null,
      coords: 'frame pixels, origin top-left', saved: nowIso(), frames: S.frames,
    };
  }

  function saveLocal(json) {
    try { localStorage.setItem(S.storeKey, json); return true; } catch (e) { return false; }
  }

  async function saveAll() {
    const json = JSON.stringify(feedbackDoc(), null, 1);
    const localOk = saveLocal(json);
    if (S.fbDir) {
      const md = buildMd();
      await queueJob(async () => {
        await writeFile(S.fbDir, 'feedback.json', json);
        await writeFile(S.fbDir, 'FEEDBACK.md', md);
      });
      setSaveLbl('ok', '✓ saved');
    } else {
      setSaveLbl(localOk ? 'ok' : 'err', localOk ? '✓ saved in this browser' : '⚠ browser storage full: download the feedback');
    }
    updateCounts();
  }

  function buildMd() {
    const fr = S.frames;
    const cnt = { fix: 0, unsure: 0, ok: 0, '': 0 };
    for (const e of Object.values(fr)) cnt[e.status || ''] = (cnt[e.status || ''] || 0) + 1;
    const L = ['# Erase review feedback', '',
      `- Original frames: \`${S.src.orig.name}\``,
      `- Erased frames: \`${S.src.erased.name}\``,
      S.src.masks ? `- Masks: \`${S.src.masks.name}\`` : '- Masks: (none)',
      `- Feedback folder: \`${S.fbWhere || 'downloaded zip'}\``,
      `- Written: ${nowIso()} by Erase Review (web)`,
      `- Frames with feedback: ${Object.keys(fr).length} of ${S.keys.length} - needs fix ${cnt.fix}, ` +
        `unsure ${cnt.unsure}, OK ${cnt.ok}, no verdict ${cnt['']}`, '',
      'Folder names only: the browser never sees full paths. Frame keys are `<subfolder>/<file>` inside the erased ' +
      'folder. Drawing coordinates are frame pixels (0,0 = top-left). Each frame has `annotated/<folder>/<name>.jpg` ' +
      '(ORIGINAL | ERASED side by side, drawings on both, comment in the header) and, when it has drawings, ' +
      '`<name>_zoom.jpg` cropped around them; paths are relative to this file. Full detail incl. every stroke point: ' +
      '`feedback.json`. If the erased file was re-delivered after the review, its md5 no longer matches `reviewed md5`.', ''];
    for (const [st, title] of [['fix', 'Needs fix'], ['unsure', 'Unsure'], ['', 'No verdict (comment / drawing only)'], ['ok', 'OK']]) {
      const keys = Object.keys(fr).filter(k => (fr[k].status || '') === st).sort();
      if (!keys.length) continue;
      L.push(`## ${title} (${keys.length})`, '');
      const plain = [];
      for (const k of keys) {
        const e = fr[k];
        const comment = (e.comment || '').trim();
        if (st === 'ok' && !comment && !(e.shapes || []).length) { plain.push(k); continue; }
        L.push(`### ${k}`);
        if (comment) L.push('', ...comment.split(/\r?\n/).map(ln => '> ' + ln), '');
        for (const sh of e.shapes || []) L.push('- ' + describeShape(sh));
        const ap = annotatedPaths(k);
        L.push(`- images: \`${ap.full}\`` + ((e.shapes || []).length ? `  zoom: \`${ap.zoom}\`` : ''),
               `- reviewed md5 ${e.erased_md5 || 'None'}  ·  ${e.updated || ''}`, '');
      }
      if (plain.length) L.push('OK, no comment: ' + plain.join(', '), '');
    }
    return L.join('\n') + '\n';
  }

  // ---------------------------------------------------------------- annotated images
  function wrapText(ctx, text, width) {
    const out = [];
    for (const para of text.split(/\r?\n/)) {
      let cur = '';
      for (const wd of para.split(' ')) {
        const t = cur ? cur + ' ' + wd : wd;
        if (ctx.measureText(t).width <= width || !cur) cur = t;
        else { out.push(cur); cur = wd; }
      }
      out.push(cur);
    }
    return out;
  }

  function buildAnnotated(v, key, ent, crop, s) {
    const [x0, y0, x1, y1] = crop;
    const pw = Math.round((x1 - x0) * s), ph = Math.round((y1 - y0) * s), gap = 8;
    const hf = clamp(Math.floor((2 * pw) / 70), 18, 34), tfz = clamp(Math.floor((2 * pw) / 80), 16, 30);
    const c = document.createElement('canvas'), ctx = c.getContext('2d');
    const comment = (ent.comment || '').trim();
    ctx.font = `${tfz}px ${FONT}`;
    const lines = comment ? wrapText(ctx, comment, 2 * pw + gap - 30) : [];
    const lh = Math.round(tfz * 1.3), hh = Math.round(hf * 1.4);
    const hdr = 14 + hh + lh * lines.length + 10;
    c.width = 2 * pw + gap; c.height = ph + hdr;
    ctx.fillStyle = '#1c1c1e'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    const sx = v.o.width / v.w, sy = v.o.height / v.h;
    ctx.drawImage(v.o, x0 * sx, y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy, 0, hdr, pw, ph);
    ctx.drawImage(v.e, x0, y0, x1 - x0, y1 - y0, pw + gap, hdr, pw, ph);
    const shapes = ent.shapes || [], st = ent.status || '';
    const head = `${key}    ${(VLABEL[st] ?? st).toUpperCase()}    ${shapes.length} drawing(s)    ${ent.updated || ''}`;
    ctx.textBaseline = 'top'; ctx.textAlign = 'left';
    ctx.font = `bold ${hf}px ${FONT}`; ctx.fillStyle = st ? VCOLOR[st] || '#fff' : '#fff';
    ctx.fillText(head, 14, 10);
    ctx.font = `${tfz}px ${FONT}`; ctx.fillStyle = '#f2f2f2';
    let y = 14 + hh;
    for (const ln of lines) { ctx.fillText(ln, 14, y); y += lh; }
    const sfont = clamp(Math.floor(17 * Math.max(s, 1.4)), 24, 40), lf = clamp(Math.floor(pw / 45), 16, 28);
    for (const [px, label] of [[0, 'ORIGINAL'], [pw + gap, 'ERASED']]) {
      ctx.save();
      ctx.beginPath(); ctx.rect(px, hdr, pw, ph); ctx.clip();
      drawShapes(ctx, shapes, (fx, fy) => [px + (fx - x0) * s, hdr + (fy - y0) * s], wd => Math.max(2, wd * 1.5), sfont);
      ctx.restore();
      ctx.font = `bold ${lf}px ${FONT}`; ctx.textBaseline = 'top';
      ctx.lineWidth = 6; ctx.lineJoin = 'round'; ctx.strokeStyle = '#000';
      ctx.strokeText(label, px + 10, hdr + 8);
      ctx.fillStyle = '#fff'; ctx.fillText(label, px + 10, hdr + 8);
    }
    return c;
  }

  const toJpeg = (c, q) => new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('JPEG encode failed'))), 'image/jpeg', q));

  async function renderAnnotated(key, ent) {
    const v = await loadImages(key);
    const { w, h } = v;
    const full = await toJpeg(buildAnnotated(v, key, ent, [0, 0, w, h], 1), 0.88);
    let zoom = null;
    const shapes = ent.shapes || [];
    if (shapes.length) {
      const bbs = shapes.map(shapeBbox);
      const x0 = Math.min(...bbs.map(b => b[0])), y0 = Math.min(...bbs.map(b => b[1]));
      const x1 = Math.max(...bbs.map(b => b[2])), y1 = Math.max(...bbs.map(b => b[3]));
      const mg = Math.max(40, 0.35 * Math.max(x1 - x0, y1 - y0));
      let cx0 = Math.floor(Math.max(0, x0 - mg)), cy0 = Math.floor(Math.max(0, y0 - mg));
      let cx1 = Math.floor(Math.min(w, x1 + mg)), cy1 = Math.floor(Math.min(h, y1 + mg));
      if (cx1 - cx0 < 40) { cx0 = Math.max(0, cx0 - 20); cx1 = Math.min(w, cx1 + 20); }
      if (cy1 - cy0 < 40) { cy0 = Math.max(0, cy0 - 20); cy1 = Math.min(h, cy1 + 20); }
      const s = Math.min(6, 1000 / (cx1 - cx0), 800 / (cy1 - cy0));
      zoom = await toJpeg(buildAnnotated(v, key, ent, [cx0, cy0, cx1, cy1], s), 0.9);
    }
    return { full, zoom };
  }

  async function exportAnnotated(key, ent) {
    const { full, zoom } = await renderAnnotated(key, ent);
    const ap = annotatedPaths(key);
    await writeFile(S.fbDir, ap.full, full);
    if (zoom) await writeFile(S.fbDir, ap.zoom, zoom);
    else await removeFile(S.fbDir, ap.zoom);
  }
  async function removeAnnotated(key) {
    const ap = annotatedPaths(key);
    await removeFile(S.fbDir, ap.full);
    await removeFile(S.fbDir, ap.zoom);
  }
  async function exportMissing() {
    for (const [key, ent] of Object.entries(S.frames)) {
      if (!S.byKey.has(key)) continue;
      if (!(await fileExists(S.fbDir, annotatedPaths(key).full))) {
        const snap = clone(ent);
        queueJob(() => exportAnnotated(key, snap)).catch(err => logError(err, `export ${key}`));
      }
    }
  }

  // ---------------------------------------------------------------- zip download, feedback folder, import
  async function downloadZip() {
    const btn = $('zipBtn');
    btn.disabled = true;
    try {
      await flush();
      const enc = new TextEncoder();
      const files = [{ name: 'feedback.json', data: enc.encode(JSON.stringify(feedbackDoc(), null, 1)) },
                     { name: 'FEEDBACK.md', data: enc.encode(buildMd()) }];
      const keys = Object.keys(S.frames).filter(k => S.byKey.has(k)).sort();
      for (let i = 0; i < keys.length; i++) {
        btn.textContent = `Building images ${i + 1}/${keys.length}…`;
        const { full, zoom } = await renderAnnotated(keys[i], S.frames[keys[i]]);
        const ap = annotatedPaths(keys[i]);
        files.push({ name: ap.full, data: new Uint8Array(await full.arrayBuffer()) });
        if (zoom) files.push({ name: ap.zoom, data: new Uint8Array(await zoom.arrayBuffer()) });
      }
      const blob = ZIP.makeZip(files);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `erase_review_feedback_${S.src.erased.name.replace(/[^\w.-]+/g, '_')}.zip`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      S.lastZip = { name: a.download, size: blob.size, files: files.map(f => f.name) };
    } catch (err) {
      logError(err, 'zip');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Download feedback (.zip)';
    }
  }

  async function useFeedbackDir(dir, where) {
    S.fbDir = dir;
    S.fbWhere = where;
    updateWhere();
    await saveAll();
    for (const [key, ent] of Object.entries(S.frames)) {
      if (!S.byKey.has(key)) continue;
      const snap = clone(ent);
      queueJob(() => exportAnnotated(key, snap)).catch(err => logError(err, `export ${key}`));
    }
  }
  async function pickFeedbackFolder() {
    let dir;
    try { dir = await window.showDirectoryPicker({ id: 'er-feedback', mode: 'readwrite' }); }
    catch (err) { if (err.name !== 'AbortError') logError(err, 'folder'); return; }
    await flush();
    await useFeedbackDir(dir, dir.name);
  }

  async function importFeedback(file) {
    let doc;
    try { doc = JSON.parse(await file.text()); } catch (err) { alert(`Not a feedback.json: ${err.message}`); return; }
    const fr = doc && doc.frames;
    if (!fr || typeof fr !== 'object') { alert('No "frames" in that file.'); return; }
    const keys = Object.keys(fr), known = keys.filter(k => S.byKey.has(k)).length;
    if (!confirm(`Import ${keys.length} frame(s) from ${file.name}? ${known} of them are in these folders.\n` +
                 'Frames that already have feedback here are replaced by the imported version.')) return;
    await flush();
    for (const k of keys) { S.frames[k] = fr[k]; delete S.undo[k]; delete S.redo[k]; }
    await saveAll();
    if (S.fbDir) {
      for (const k of keys) {
        if (!S.byKey.has(k)) continue;
        const snap = clone(fr[k]);
        queueJob(() => exportAnnotated(k, snap)).catch(err => logError(err, `export ${k}`));
      }
    }
    refillList(true);
  }

  function updateWhere() {
    const el = $('where');
    if (S.fbDir) {
      el.textContent = `Saving to ${S.fbWhere}: FEEDBACK.md, feedback.json and annotated images.`;
      el.classList.remove('local');
    } else {
      el.textContent = 'Saving in this browser only. Use "Download feedback" to get the files' +
                       (CAN_PICK ? ', or pick a folder to save to.' : '.');
      el.classList.add('local');
    }
  }

  // ================================================================ start
  function sourceInfo(src) {
    if (!src) return '';
    return `${src.name}  ·  ${src.entries.length} image${src.entries.length === 1 ? '' : 's'}` +
           (src.feedbackFile ? '  ·  has earlier feedback' : '');
  }
  function refreshStart() {
    for (const el of document.querySelectorAll('.pick')) {
      const slot = el.dataset.slot, src = S.src[slot], info = el.querySelector('.info');
      if (src) {
        info.textContent = sourceInfo(src) || src.name;
        info.className = 'info ' + (src.entries.length ? 'good' : 'bad');
        if (!src.entries.length) info.textContent = `${src.name}: no images found (subfolders starting with _ are skipped)`;
      }
      const cb = el.querySelector('.clearbtn');
      if (cb) cb.hidden = !src;
    }
    const { orig, erased, masks } = S.src;
    const pi = $('pairInfo');
    $('startBtn').disabled = true;
    pi.textContent = ''; pi.className = 'pairinfo';
    if (!orig || !erased) return;
    const { pairs, byName } = pairUp(orig, erased, masks);
    if (pairs.length) {
      const nm = pairs.filter(p => p.m).length;
      pi.textContent = `${pairs.length} frame pair${pairs.length === 1 ? '' : 's'} found` +
                       (byName ? ' (paired by file name)' : '') + (masks ? `, ${nm} with a mask` : '') + '.';
      pi.classList.add('good');
      $('startBtn').disabled = false;
    } else {
      const ex = l => l.entries.slice(0, 3).map(x => x.path).join(', ') || '(none)';
      pi.textContent = `No pairs: no erased image has an original with the same name.\n` +
                       `original: ${ex(orig)}\nerased: ${ex(erased)}`;
      pi.classList.add('bad');
      pi.style.whiteSpace = 'pre-wrap';
    }
  }

  let pendingSlot = null;
  async function pick(slot) {
    $('startMsg').textContent = '';
    if (!CAN_PICK) {
      pendingSlot = slot;
      $('dirInput').value = '';
      $('dirInput').click();
      return;
    }
    let h;
    try { h = await window.showDirectoryPicker({ id: 'er-' + slot, mode: 'read' }); }
    catch (err) { if (err.name !== 'AbortError') $('startMsg').textContent = err.message; return; }
    const info = document.querySelector(`.pick[data-slot=${slot}] .info`);
    info.textContent = `${h.name}: scanning…`; info.className = 'info';
    try { S.src[slot] = await scanHandle(h); }
    catch (err) { $('startMsg').textContent = `Could not read ${h.name}: ${err.message}`; return; }
    refreshStart();
  }

  async function loadFeedback() {
    let disk = null, diskText = null, local = null;
    const f = S.src.erased.feedbackFile;
    if (f) {
      try { diskText = await f.text(); disk = JSON.parse(diskText); }
      catch (err) { throw new Error(`${S.src.erased.name}/_feedback/feedback.json could not be read (${err.message}). ` +
                                    'Fix or move it, then start again.'); }
    }
    try { local = JSON.parse(localStorage.getItem(S.storeKey) || 'null'); } catch (e) { local = null; }
    let pickDoc = disk;
    if (local && local.frames && (!disk || (local.saved || '') > (disk.saved || ''))) pickDoc = local;
    S.frames = (pickDoc && pickDoc.frames) || {};
    for (const ent of Object.values(S.frames)) if (!Array.isArray(ent.shapes)) ent.shapes = [];
    return { diskText, fromLocal: !!pickDoc && pickDoc === local };
  }

  async function start() {
    const { orig, erased, masks } = S.src;
    const btn = $('startBtn');
    btn.disabled = true;
    $('startMsg').textContent = '';
    try {
      let canWrite = false;
      if (erased.handle && erased.handle.requestPermission) {      // first await: needs the click's user activation
        try { canWrite = (await erased.handle.requestPermission({ mode: 'readwrite' })) === 'granted'; }
        catch (err) { console.warn(err); }
      }
      const { pairs } = pairUp(orig, erased, masks);
      if (!pairs.length) throw new Error('No frame pairs found.');
      S.pairs = pairs;
      S.byKey = new Map(pairs.map(p => [p.key, p]));
      S.keys = pairs.map(p => p.key);
      S.subs = [...new Set(S.keys.map(dirname))].sort(collator.compare);
      S.storeKey = `erase-review|${erased.name}|${pairs.length}|${pairs[0].key}`;
      const { diskText } = await loadFeedback();
      S.fbDir = null;
      if (canWrite) {
        try {
          S.fbDir = await erased.handle.getDirectoryHandle('_feedback', { create: true });
          S.fbWhere = `${erased.name}/_feedback`;
          if (diskText) await writeFile(S.fbDir, 'feedback.json.bak', diskText);    // one backup per session
        } catch (err) { console.warn(err); S.fbDir = null; }
      }
      buildUi();
      S.started = true;
      $('start').hidden = true;
      $('app').hidden = false;
      onResize();
      refillList(false);
      updateWhere();
      if (S.fbDir) { await saveAll(); exportMissing(); }
      else setSaveLbl('ok', Object.keys(S.frames).length ? '✓ loaded' : '✓ nothing to save yet');
      show(0);
    } catch (err) {
      $('startMsg').textContent = err.message || String(err);
      btn.disabled = false;
    }
  }

  // ================================================================ UI wiring
  function buildUi() {
    const subSel = $('subSel');
    subSel.innerHTML = '';
    const optAll = new Option('All', '/');
    subSel.add(optAll);
    for (const s of S.subs) subSel.add(new Option(s || '(top level)', s));
    subSel.hidden = S.subs.length < 2;
    subSel.parentElement.hidden = S.subs.length < 2;

    const vd = $('verdicts');
    vd.innerHTML = '';
    for (const [v, label, , key] of VERDICTS) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.v = v; b.textContent = `${label}  (${key})`;
      b.addEventListener('click', () => setVerdict(v));
      vd.appendChild(b);
    }
    const tl = $('tools');
    tl.innerHTML = '';
    for (const [t, label, key] of TOOLS) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.tool = t;
      b.innerHTML = `${label}<span class="k">${key}</span>`;
      b.addEventListener('click', () => setTool(t));
      tl.appendChild(b);
    }
    const cl = $('colors');
    cl.innerHTML = '';
    for (const [n, h] of COLORS) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.color = h; b.title = n; b.style.background = h;
      b.addEventListener('click', () => setColor(h));
      cl.appendChild(b);
    }
    $('fbFolderBtn').hidden = !CAN_PICK;
    setTool(S.tool); setColor(S.color);
    document.title = `Erase Review: ${S.src.erased.name}`;
  }

  function onResize() {
    const st = $('stage'), cv = $('cv');
    const r = st.getBoundingClientRect();
    S.dpr = window.devicePixelRatio || 1;
    S.cssW = Math.max(2, r.width); S.cssH = Math.max(2, r.height);
    cv.width = Math.round(S.cssW * S.dpr); cv.height = Math.round(S.cssH * S.dpr);
    render();
  }

  function local(ev) {
    const r = $('cv').getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top];
  }

  function wireCanvas() {
    const cv = $('cv');
    cv.addEventListener('contextmenu', e => e.preventDefault());
    cv.addEventListener('pointerdown', ev => {
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      const [x, y] = local(ev);
      const key = curKey();
      if (!key || !S.panels.length) return;
      if (ev.button === 1 || ev.button === 2 || (ev.button === 0 && S.tool === 'pan')) {
        ev.preventDefault();
        S.drag = { x, y, cx: S.cx, cy: S.cy };
        cv.setPointerCapture(ev.pointerId);
        if (S.tool === 'pan') cv.style.cursor = 'grabbing';
        return;
      }
      if (ev.button !== 0) return;
      if (S.tool === 'eraser') { eraseAt(x, y); return; }
      const fp = toFrame(x, y);
      if (S.tool === 'text') {
        const txt = window.prompt('Label to place here:');
        if (txt && txt.trim()) addShape(key, { type: 'text', color: S.color, width: S.width, points: [fp], text: txt.trim() });
        return;
      }
      S.draft = { type: S.tool, color: S.color, width: S.width, points: [fp], last: [x, y] };
      cv.setPointerCapture(ev.pointerId);
      requestRender();
    });
    cv.addEventListener('pointermove', ev => {
      const [x, y] = local(ev);
      if (S.drag) {
        const v = S.cache.get(curKey());
        if (!v || S.zoom == null) return;
        S.cx = S.drag.cx - (x - S.drag.x) / (S.zoom * v.w);
        S.cy = S.drag.cy - (y - S.drag.y) / (S.zoom * v.h);
        requestRender();
        return;
      }
      const d = S.draft;
      if (!d || !S.panels.length) return;
      const fp = toFrame(x, y);
      if (d.type === 'pen') {
        if (Math.abs(x - d.last[0]) + Math.abs(y - d.last[1]) < 2) return;
        d.points.push(fp);
        d.last = [x, y];
      } else {
        d.points = [d.points[0], fp];
      }
      requestRender();
    });
    const end = ev => {
      if (S.drag) {
        S.drag = null;
        if (S.tool === 'pan') $('cv').style.cursor = 'grab';
        return;
      }
      const d = S.draft;
      S.draft = null;
      if (!d) return;
      delete d.last;
      if (d.type !== 'pen') {
        if (d.points.length < 2) { requestRender(); return; }
        const [[x0, y0], [x1, y1]] = d.points, z = S.panels[0].z;
        if (Math.abs(x1 - x0) * z < 4 && Math.abs(y1 - y0) * z < 4) { requestRender(); return; }   // a click
      }
      if (ev.type === 'pointercancel') { requestRender(); return; }
      addShape(curKey(), d);
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('wheel', ev => {
      ev.preventDefault();
      const key = curKey(), v = key && S.cache.get(key);
      if (!v) return;
      const [x, y] = local(ev);
      const { pw, gap, ch } = layout();
      const fitZ = Math.min(pw / v.w, ch / v.h), z = S.zoom || fitZ;
      const dy = ev.deltaY * (ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? 400 : 1);
      const nz = clamp(z * clamp(Math.pow(1.25, -dy / 100), 0.5, 2), fitZ, 16);
      const pcx = panelIndex(x) * (pw + gap) + pw / 2;
      const px = S.cx * v.w + (x - pcx) / z, py = S.cy * v.h + (y - ch / 2) / z;
      S.cx = (px - (x - pcx) / nz) / v.w;
      S.cy = (py - (y - ch / 2) / nz) / v.h;
      S.zoom = nz <= fitZ * 1.001 ? null : nz;
      if (S.zoom == null) S.cx = S.cy = 0.5;
      requestRender();
    }, { passive: false });
  }

  const KEYS = {
    ArrowLeft: () => step(-1), ArrowRight: () => step(1), PageUp: () => step(-1), PageDown: () => step(1),
    ' ': flip, v: cycleView, m: toggleMask, f: fit, d: toggleDiff,
    '[': () => setGain(S.gain / 2), ']': () => setGain(S.gain * 2),
    1: () => setVerdict('ok'), 2: () => setVerdict('fix'), 3: () => setVerdict('unsure'), 0: () => setVerdict(''),
    p: () => setTool('pen'), b: () => setTool('box'), o: () => setTool('ellipse'), a: () => setTool('arrow'),
    t: () => setTool('text'), x: () => setTool('eraser'), h: () => setTool('pan'),
  };

  function wire() {
    for (const el of document.querySelectorAll('.pick')) {
      el.querySelector('.pickbtn').addEventListener('click', () => pick(el.dataset.slot));
      const cb = el.querySelector('.clearbtn');
      if (cb) cb.addEventListener('click', () => {
        S.src[el.dataset.slot] = null;
        const info = el.querySelector('.info');
        info.textContent = 'optional: shows the erase-mask outline (M)'; info.className = 'info';
        refreshStart();
      });
    }
    $('dirInput').addEventListener('change', () => {
      const src = scanFileList($('dirInput').files);
      if (src && pendingSlot) { S.src[pendingSlot] = src; refreshStart(); }
    });
    $('startBtn').addEventListener('click', start);
    $('saveNote').innerHTML = CAN_PICK
      ? 'Feedback is written into <code>&lt;erased folder&gt;/_feedback</code> (the browser asks once for permission to ' +
        'edit that folder). Say no and it stays in the browser; you can download it as a .zip or pick another folder.'
      : 'This browser cannot write to folders, so feedback is kept in the browser: use <b>Download feedback</b> to get the ' +
        'files. In Chrome or Edge it is written straight into <code>&lt;erased folder&gt;/_feedback</code>.';

    $('subSel').addEventListener('change', () => { $('subSel').blur(); refillList(true); });
    $('filterSel').addEventListener('change', () => { $('filterSel').blur(); refillList(true); });
    $('list').addEventListener('click', e => {
      const it = e.target.closest('.item');
      if (it) show(+it.dataset.i);
    });
    for (const r of document.querySelectorAll('input[name=view]')) r.addEventListener('change', () => setView(r.value));
    $('maskChk').addEventListener('change', () => { S.mask = $('maskChk').checked; requestRender(); });
    for (const r of document.querySelectorAll('input[name=dmode]')) {
      r.addEventListener('change', () => { S.diffMode = r.value; diffChanged(); });
    }
    $('gainRange').addEventListener('input', () => setGain(+$('gainRange').value));
    $('underChk').addEventListener('change', () => { S.under = $('underChk').checked; diffChanged(); });
    $('keepZoomChk').addEventListener('change', () => { S.keepZoom = $('keepZoomChk').checked; });
    $('fitBtn').addEventListener('click', fit);
    $('widthRange').addEventListener('input', () => { S.width = +$('widthRange').value; $('widthVal').textContent = S.width; });
    $('undoBtn').addEventListener('click', undo);
    $('redoBtn').addEventListener('click', redo);
    $('clearBtn').addEventListener('click', clearShapes);
    $('comment').addEventListener('input', () => { if (S.shownKey) { markDirty(S.shownKey); pullComment(); } });
    $('zipBtn').addEventListener('click', downloadZip);
    $('fbFolderBtn').addEventListener('click', pickFeedbackFolder);
    $('importBtn').addEventListener('click', () => { $('importInput').value = ''; $('importInput').click(); });
    $('importInput').addEventListener('change', () => { const f = $('importInput').files[0]; if (f) importFeedback(f); });

    // clicked controls give focus back to the page, so Space / arrows keep driving the review
    document.addEventListener('click', e => {
      if (!S.started) return;
      const c = e.target.closest('#right button, #right input[type=checkbox], #right input[type=radio], #right input[type=range], #list');
      if (c && document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    });
    document.addEventListener('keydown', ev => {
      if (!S.started) return;
      const t = ev.target, tag = t.tagName;
      if (tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && /^(text|search|number|email)$/.test(t.type))) {
        if (ev.key === 'Escape' && tag !== 'SELECT') { t.blur(); ev.preventDefault(); }
        return;
      }
      let fn = null;
      if (ev.ctrlKey || ev.metaKey) {
        const k = ev.key.toLowerCase();
        if (k === 'z') fn = ev.shiftKey ? redo : undo;
        else if (k === 'y') fn = redo;
        else if (k === 's') fn = flush;
      } else if (!ev.altKey) {
        fn = KEYS[ev.key] || KEYS[ev.key.toLowerCase()];
      }
      if (fn) { ev.preventDefault(); fn(); }
    });
    wireCanvas();
    new ResizeObserver(() => { if (S.started) onResize(); }).observe($('stage'));
    window.addEventListener('beforeunload', ev => {
      if (!S.started) return;
      pullComment();
      saveLocal(JSON.stringify(feedbackDoc(), null, 1));
      if (S.fbDir && (S.dirty.size || S.saveTimer || S.pending)) { flush(); ev.preventDefault(); ev.returnValue = ''; }
    });
    document.addEventListener('visibilitychange', () => { if (S.started && document.hidden) { pullComment(); flush(); } });
  }

  wire();
  // test seam: lets a page script drive the app without the folder pickers
  window.EraseReview = {
    S, scanHandle, scanFileList, pairUp, start, flush, buildMd, renderAnnotated, downloadZip, refreshStart,
    show, setVerdict, setView, setTool, addShape, get jobs() { return jobChain; },
  };
})();
