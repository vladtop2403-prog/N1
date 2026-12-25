/*
 * Санта-бот для nz.ua/xmas  (демо-режим, БЕЗ відправки результатів у рейтинг)
 * Вставити в F12 -> Console -> Enter. Повторна вставка вмикає/вимикає бота.
 * Працює "очима": читає картинку з canvas і сам тисне -> та Пробіл.
 */
(() => {
  'use strict';
  if (window.__santaBot) { window.__santaBot.toggle(); return; }

  const cv = document.getElementById('cv') || document.querySelector('canvas');
  if (!cv) { alert('Не знайшов canvas гри. Відкрий nz.ua/xmas/ і натисни «Грати».'); return; }
  const ctx = cv.getContext('2d');
  if (!ctx) { alert('Canvas гри не 2D — бот тут не запрацює.'); return; }

  /* ---------- налаштування (можна міняти з консолі: __santaBot.cfg.lead = 20) ---------- */
  const cfg = {
    lead: 14,        // за скільки px до краю даху стрибати
    scan: 420,       // як далеко вперед шукати прірви
    refDist: 60,     // наскільки колір має бути схожий на "мій дах"
    snow: 200,       // яскравість "снігу" (вважається дахом)
    gapRun: 8,       // скільки px поспіль "не даху" = прірва
    collect: false,  // стрибати до подарунків над головою (небезпечно: там літають Двійки)
    enemies: true,   // розпізнавати ворогів і перестрибувати/топтати їх
    useSizes: true,  // додатково впізнавати ворогів за розміром (з довідки гри)
    stuckFrames: 12, // скільки кадрів без руху світу = застряг (комін, ящик)
    restart: true,   // після кінця гри сам тиснути «Зіграти ще раз»
    debug: false,
  };

  /* ---------- 1. блок відправки результату на сервер (завжди, до перезавантаження) ---------- */
  let blocked = 0;
  const isRead = m => { m = String(m || 'GET').toUpperCase(); return m === 'GET' || m === 'HEAD'; };
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const m = (init && init.method) || (input && input.method) || 'GET';
    if (!isRead(m)) {
      blocked++; ui();
      return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return origFetch.apply(this, arguments);
  };
  const xOpen = XMLHttpRequest.prototype.open, xSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m) { this.__m = m; return xOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    if (!isRead(this.__m)) { blocked++; ui(); setTimeout(() => this.dispatchEvent(new Event('error')), 0); return; }
    return xSend.apply(this, arguments);
  };
  if (navigator.sendBeacon) navigator.sendBeacon = () => { blocked++; ui(); return true; };

  /* ---------- 2. перехоплення малювання спрайтів ---------- */
  const P = CanvasRenderingContext2D.prototype;
  const origDraw = P.drawImage;
  let cur = [], last = [];
  P.drawImage = function (img, ...a) {
    if (this.canvas === cv) {
      let dx, dy, dw, dh;
      if (a.length >= 8) { dx = a[4]; dy = a[5]; dw = a[6]; dh = a[7]; }
      else if (a.length >= 4) { dx = a[0]; dy = a[1]; dw = a[2]; dh = a[3]; }
      else { dx = a[0]; dy = a[1]; dw = img.width || 0; dh = img.height || 0; }
      const m = this.getTransform();
      cur.push({ x: m.a * dx + m.e, y: m.d * dy + m.f, w: Math.abs(m.a * dw), h: Math.abs(m.d * dh) });
    }
    return origDraw.call(this, img, ...a);
  };

  /* ---------- 3. клавіші ---------- */
  const KEYS = {
    right: { key: 'ArrowRight', code: 'ArrowRight', kc: 39 },
    jump: { key: ' ', code: 'Space', kc: 32 },
  };
  const held = {};
  function fire(type, k, repeat) {
    const e = new KeyboardEvent(type, { key: k.key, code: k.code, keyCode: k.kc, which: k.kc, bubbles: true, cancelable: true, repeat: !!repeat });
    try { Object.defineProperty(e, 'keyCode', { get: () => k.kc }); Object.defineProperty(e, 'which', { get: () => k.kc }); } catch (_) {}
    cv.dispatchEvent(e);
  }
  function press(name) { if (!held[name]) { held[name] = true; fire('keydown', KEYS[name]); } }
  function release(name) { if (held[name]) { held[name] = false; fire('keyup', KEYS[name]); } }
  function tap(name, ms) { release(name); press(name); setTimeout(() => release(name), ms); }
  function releaseAll() { Object.keys(KEYS).forEach(release); }

  /* ---------- 4. піксельні хелпери ---------- */
  const W = cv.width, H = cv.height;
  function region(x, y, w, h) {
    x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
    w = Math.min(W - x, Math.round(w)); h = Math.min(H - y, Math.round(h));
    if (w <= 0 || h <= 0) return null;
    try { return { d: ctx.getImageData(x, y, w, h).data, w, h }; } catch (e) { return null; }
  }
  const at = (r, x, y) => { const i = (y * r.w + x) * 4; return [r.d[i], r.d[i + 1], r.d[i + 2]]; };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const lum = c => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
  const isSnow = c => Math.min(c[0], c[1], c[2]) > cfg.snow;
  const isRoof = (c, refs) => isSnow(c) || refs.some(r => dist(c, r) < cfg.refDist);

  /* ---------- 5. стан бота ---------- */
  const S = {
    on: true, phase: 'wait', santa: null, size: null,
    prevY: null, still: 0, groundY: null, refs: [], dbl: false, airSince: 0,
    cal: null, lastJump: 0, status: 'чекаю старт гри', jumps: 0,
    prevR: null, prevSprites: null, worldDx: 0, hist: {}, unit: 0, frames: 0, enemyJumps: 0, stuck: 0, lastUnstick: 0, played: false, overAt: 0, games: 0,
  };

  const gameRunning = () => !document.querySelector('.ov.show');

  /* пошук Санти: серед спрайтів, що малюються по 1 за кадр, обираємо той, що найбільше змінив y після нашого стрибка */
  function startCalibration() {
    S.cal = { t0: performance.now(), frames: [], jumped: false };
    S.phase = 'calibrate'; S.status = 'шукаю Санту…';
  }
  function calStep(now) {
    const c = S.cal;
    c.frames.push(last.map(s => ({ k: Math.round(s.w) + 'x' + Math.round(s.h), x: s.x, y: s.y })));
    if (!c.jumped && now - c.t0 > 400) { c.jumped = true; tap('jump', 160); }
    if (now - c.t0 < 1500) return;
    const track = {};
    c.frames.forEach(fr => {
      const cnt = {}; fr.forEach(s => cnt[s.k] = (cnt[s.k] || 0) + 1);
      fr.forEach(s => { if (cnt[s.k] === 1) (track[s.k] = track[s.k] || []).push(s); });
    });
    let best = null, bestScore = 0;
    for (const k in track) {
      const t = track[k]; if (t.length < c.frames.length * 0.6) continue;
      const ys = t.map(s => s.y), xs = t.map(s => s.x);
      const yr = Math.max(...ys) - Math.min(...ys), xr = Math.max(...xs) - Math.min(...xs);
      const sc = yr - xr * 0.15;
      if (yr > 12 && sc > bestScore) { bestScore = sc; best = k; }
    }
    if (!best) { S.status = 'не знайшов Санту, пробую ще'; startCalibration(); return; }
    S.size = best; S.phase = 'play'; S.status = 'граю'; S.played = true;
    console.log('[santa-bot] Санта = спрайт', best);
  }

  function findSanta() {
    const c = last.filter(s => Math.round(s.w) + 'x' + Math.round(s.h) === S.size);
    if (!c.length) return null;
    if (!S.santa || c.length === 1) return c[0];
    return c.sort((a, b) => Math.abs(a.x - S.santa.x) - Math.abs(b.x - S.santa.x))[0];
  }

  /* ---------- 6. головний цикл ---------- */
  function jump(ms) {
    const now = performance.now();
    if (now - S.lastJump < 90) return;
    S.lastJump = now; S.jumps++; tap('jump', ms);
  }

  /* спрайти: рух відносно світу + розмірний класифікатор (розміри з довідки гри: подарунок 40x40, Двійка 48x48,
     Одиниця 36x48, сніговик 56x56, клякса 56x24, будильник 48x48, ворона 48x24) */
  function isEnemyBySize(o) {
    const u = S.unit; if (!cfg.useSizes || !u) return false;
    const r = o.w / u, ar = o.w / o.h;
    return (ar > 0.9 && ar < 1.1 && r > 1.15 && r < 1.5) ||
           (ar > 0.72 && ar < 0.78 && r > 0.85 && r < 0.95) ||
           (ar > 2.1 && ar < 2.6 && r > 1.3 && r < 1.5) ||
           (ar > 1.8 && ar < 2.2 && r > 1.1 && r < 1.3);
  }
  function analyseSprites(s, fx, gy) {
    const prev = S.prevSprites; S.prevSprites = last.slice();
    const res = { worldMove: false, enemies: [] };
    /* одиниця виміру = найчастіший квадратний спрайт (подарунок) */
    if (cfg.useSizes) {
      for (const o of last) {
        if (o === s || o.w < 16 || o.w > 90) continue;
        const ar = o.w / o.h; if (ar < 0.9 || ar > 1.1) continue;
        const k = Math.round(o.w / 2) * 2; S.hist[k] = (S.hist[k] || 0) + 1;
      }
      if (++S.frames % 90 === 0) {
        let best = 0, tot = 0, bk = 0;
        for (const k in S.hist) { tot += S.hist[k]; if (S.hist[k] > best) { best = S.hist[k]; bk = +k; } }
        S.unit = (best >= 60 && best / tot > 0.3) ? bk : 0;
      }
    }
    if (!prev) return res;
    const cand = last.filter(o => o !== s && o.w <= 150 && o.x > fx - 30 && o.x < fx + 700);
    const pm = prev.filter(q => q.w <= 150);
    const rows = [];
    for (const o of cand) {
      let best = null;
      for (const q of pm) {
        if (Math.abs(q.w - o.w) > 1 || Math.abs(q.h - o.h) > 1 || Math.abs(q.y - o.y) > 3) continue;
        const d = o.x - q.x; if (Math.abs(d) > 40) continue;
        if (best === null || Math.abs(d - S.worldDx) < Math.abs(best - S.worldDx)) best = d;
      }
      rows.push({ o, d: best });
    }
    const ds = rows.filter(r => r.d !== null).map(r => r.d).sort((a, b) => a - b);
    if (ds.length >= 3) S.worldDx = ds[Math.floor(ds.length / 2)];
    for (const r of rows) {
      const bottom = r.o.y + r.o.h;
      if (r.d !== null && Math.abs(r.d) > 0.8 && bottom > gy - 120 && bottom < gy + 20) res.worldMove = true;
      const movingEnemy = r.d !== null && Math.abs(r.d - S.worldDx) > 0.7;
      if (movingEnemy || isEnemyBySize(r.o))
        res.enemies.push({ o: r.o, d: r.d !== null ? r.d : S.worldDx });
    }
    return res;
  }

  function think(now) {
    const s = findSanta(); if (!s) { S.status = 'не бачу Санту'; return; }
    const vy = S.prevY == null ? 0 : s.y - S.prevY;
    S.prevY = s.y;
    S.santa = s;

    S.still = Math.abs(vy) < 0.6 ? S.still + 1 : 0;
    const feet = s.y + s.h - 1, fx = s.x + s.w, cx = s.x + s.w / 2;
    const grounded = S.still >= 3;
    if (grounded) {
      S.groundY = feet; S.dbl = false;
      const r = region(cx - 4, feet + 2, 9, 16);
      if (r) S.refs = [at(r, 4, 2), at(r, 4, 10)];
    }
    const gy = S.groundY == null ? feet : S.groundY;
    const refs = S.refs;

    /* --- чи рухається світ? (якщо ні — застрягли об комін/ящик) --- */
    let moving = false;
    const R = region(fx + 8, gy + 30, 200, 60);
    if (R && S.prevR && S.prevR.w === R.w && S.prevR.h === R.h) {
      let ch = 0;
      for (let i = 0; i < R.d.length; i += 16)
        if (Math.abs(R.d[i] - S.prevR.d[i]) + Math.abs(R.d[i + 1] - S.prevR.d[i + 1]) > 40) ch++;
      moving = ch > (R.w * R.h / 4) * 0.006;
    }
    S.prevR = R;
    const sp = analyseSprites(s, fx, gy);
    if (sp.worldMove) moving = true;
    S.stuck = (grounded && !moving) ? S.stuck + 1 : 0;
    if (S.stuck >= cfg.stuckFrames && now - S.lastUnstick > 500) {
      S.lastUnstick = now; S.stuck = 0;
      jump(260);
      S.status = 'застряг — стрибаю через перешкоду';
      return;
    }

    /* --- прірва/стіна попереду --- */
    const strip = region(fx, gy + 2, cfg.scan, 12);
    let gapAt = -1, gapW = 0;
    if (strip && refs.length) {
      const roofAt = x => x >= 0 && x < strip.w && (isRoof(at(strip, x, 2), refs) || isRoof(at(strip, x, 10), refs));
      let run = 0;
      for (let x = 0; x < strip.w; x++) {
        if (!roofAt(x)) { run++; if (run >= cfg.gapRun && gapAt < 0) gapAt = x - run + 1; }
        else { if (gapAt >= 0 && run >= 0) { gapW = x - gapAt; break; } run = 0; }
      }
      if (gapAt >= 0 && gapW === 0) gapW = strip.w - gapAt;
      /* сходинка вниз (комін/нижчий дах), а не прірва: під краєм є білий сніговий карниз */
      if (gapAt >= 0 && gapAt < 160) {
        const sd = region(fx + gapAt, gy + 6, 24, 110);
        if (sd) {
          for (let y = 0; y < sd.h; y++) {
            let n = 0;
            for (let x = 0; x < sd.w; x++) if (isSnow(at(sd, x, y))) n++;
            if (n >= 16) { gapAt = -1; gapW = 0; S.stepDown = now; break; }
          }
        }
      }
    }
    let wall = false;
    if (refs.length) {
      const w = region(fx + 6, gy - 34, 4, 26);
      if (w) wall = [4, 14, 24].some(y => isRoof(at(w, 1, y), refs));
    }

    /* --- вороги попереду (рух відносно світу + розміри з довідки) --- */
    let hazard = false, airEnemy = false;
    if (cfg.enemies) {
      for (const e of sp.enemies) {
        const dxo = e.o.x - fx; if (dxo < -6) continue;
        const bottom = e.o.y + e.o.h, closing = Math.max(2, -e.d);
        const reach = Math.max(50, Math.min(140, closing * 14));
        if (bottom > gy - 60 && bottom < gy + 14) { if (dxo > 10 && dxo < reach) hazard = true; }       // на землі: топчемо / перестрибуємо
        else if (bottom < gy - 60 && bottom > gy - 220 && dxo < 90) airEnemy = true;                      // у повітрі: не лізти назустріч
      }
    }

    /* --- рішення --- */
    S.status = grounded ? 'біжу' : 'у повітрі';
    if (grounded) {
      if (gapAt >= 0 && gapAt <= cfg.lead) {
        const ms = Math.max(150, Math.min(460, 140 + gapW * 0.95));
        jump(ms); S.airSince = now; S.status = 'стрибок через прірву ' + Math.round(gapW) + 'px';
      } else if (wall) { jump(190); S.status = 'стрибок на стіну'; }
      else if (hazard && !airEnemy) { jump(250); S.enemyJumps++; S.status = 'стрибок на ворога'; }
      else if (hazard && airEnemy) { S.status = 'ворог і вгорі, і внизу — чекаю'; }
    } else if (vy > 0.8 && !S.dbl && now - S.lastJump > 140) {
      /* падаємо: якщо під нами порожньо — другий стрибок */
      const col = region(cx, feet + 4, 1, 170);
      let ground = false;
      if (col && refs.length) for (let y = 0; y < col.h; y += 3) if (isRoof(at(col, 0, y), refs)) { ground = true; break; }
      const low = feet > gy + 8;
      if ((!ground && low) || (wall && feet > gy - 20)) { S.dbl = true; jump(300); S.status = 'подвійний стрибок'; }
    }
    if (cfg.debug) draw(s, fx, gy, gapAt, wall);
  }

  /* ---------- 7. налагоджувальний шар ---------- */
  const ov = document.createElement('canvas');
  ov.width = W; ov.height = H;
  ov.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:50';
  const octx = ov.getContext('2d');
  (cv.parentElement || document.body).appendChild(ov);
  function draw(s, fx, gy, gapAt, wall) {
    octx.clearRect(0, 0, W, H);
    octx.strokeStyle = '#0f0'; octx.strokeRect(s.x, s.y, s.w, s.h);
    octx.strokeStyle = '#ff0'; octx.beginPath(); octx.moveTo(fx, gy + 8); octx.lineTo(fx + cfg.scan, gy + 8); octx.stroke();
    if (gapAt >= 0) { octx.fillStyle = '#f00'; octx.fillRect(fx + gapAt, gy, 6, 30); }
    if (wall) { octx.fillStyle = '#f0f'; octx.fillRect(fx + 6, gy - 34, 6, 26); }
  }

  /* ---------- 8. панель ---------- */
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:10px;bottom:10px;z-index:99999;background:rgba(0,0,0,.75);color:#fff;font:12px/1.4 system-ui;padding:8px 10px;border-radius:8px;width:230px';
  box.innerHTML = '<b>🎅 Санта-бот</b> <button id="sb-t" style="margin-left:6px;cursor:pointer">вимк.</button> <button id="sb-d" style="cursor:pointer">debug</button><div id="sb-s"></div><div style="opacity:.7">Рейтинг: відправку заблоковано (до F5)</div>';
  document.body.appendChild(box);
  const elS = box.querySelector('#sb-s');
  function ui() { elS.textContent = (S.on ? 'ON · ' : 'OFF · ') + S.status + ' · стрибків ' + S.jumps + (S.games ? ' · ігор ' + (S.games + 1) : '') + (blocked ? ' · заблоковано запитів: ' + blocked : ''); box.querySelector('#sb-t').textContent = S.on ? 'вимк.' : 'увімк.'; }
  box.querySelector('#sb-t').onclick = () => api.toggle();
  box.querySelector('#sb-d').onclick = () => { cfg.debug = !cfg.debug; if (!cfg.debug) octx.clearRect(0, 0, W, H); };
  ['keydown', 'keyup'].forEach(t => box.addEventListener(t, e => e.stopPropagation()));

  /* ---------- 9. запуск ---------- */
  function frame(now) {
    requestAnimationFrame(frame);
    last = cur; cur = [];
    if (!S.on) return;
    if (!gameRunning()) {
      if (cfg.restart && S.played) {
        const over = document.getElementById('ov-over');
        if (over && over.classList.contains('show')) {
          if (!S.overAt) S.overAt = now;
          if (now - S.overAt > 2500) {
            const b = document.getElementById('btn-again'); S.overAt = 0; S.played = false; S.games++;
            if (b) b.click();
          }
        } else S.overAt = 0;
      }
      releaseAll(); S.phase = 'wait'; S.santa = null; S.prevY = null; S.still = 0; S.groundY = null; S.prevR = null; S.prevSprites = null; S.stuck = 0; S.status = S.played ? 'гру завершено, перезапуск…' : 'чекаю початку гри (натисни «Грати»)'; ui(); return;
    }
    press('right');
    if (S.phase === 'wait') startCalibration();
    if (S.phase === 'calibrate') calStep(now); else think(now);
    ui();
  }
  setInterval(() => { if (S.on && gameRunning()) { held.right = false; press('right'); } }, 1500);   // підстраховка, якщо гра скинула клавіші
  requestAnimationFrame(frame);

  const api = {
    cfg, S,
    sizes() { const h = {}; Object.keys(S.hist).sort((a, b) => S.hist[b] - S.hist[a]).slice(0, 8).forEach(k => h[k + 'px'] = S.hist[k]); console.log('одиниця (подарунок) =', S.unit, 'px; квадратні спрайти:', h); },
    toggle() { S.on = !S.on; if (!S.on) { releaseAll(); octx.clearRect(0, 0, W, H); } else { S.phase = 'wait'; } ui(); },
  };
  window.__santaBot = api;
  ui();
  console.log('[santa-bot] запущено. Натисни «Грати» — бот зробить решту.');
})();
