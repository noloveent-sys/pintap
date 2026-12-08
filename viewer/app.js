/* Put It In Tha Air Magazine — flip viewer demo
   Vanilla JS. The book is modelled as a list of "views":
     view 0            -> the cover alone        { left: null, right: 1 }
     views 1..n        -> two-page spreads       { left: 2, right: 3 }, { left: 4, right: 5 }, ...
     last view (if a
     page is left over) -> a single back page    { left: 24, right: null }
   A flip animates one 3D leaf: the front face carries the page that is
   leaving, the back face carries the page that lands on the other side,
   and the static page underneath is pre-set to the page being revealed. */

(function () {
  'use strict';

  var TOTAL = 24;
  var REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var FLIP_MS = REDUCED ? 120 : 700;
  var EASING = 'cubic-bezier(.25,.6,.3,1)';

  function pageSrc(n) {
    return 'page-' + (n < 10 ? '0' + n : '' + n) + '.jpg';
  }

  /* ---------- Build the views ---------- */
  var views = [{ left: null, right: 1 }];
  for (var p = 2; p + 1 <= TOTAL; p += 2) {
    views.push({ left: p, right: p + 1 });
  }
  if (p <= TOTAL) {
    views.push({ left: p, right: null }); // single back page (page 24 with 24 total)
  }

  /* ---------- Tiers (demo switcher) ---------- */
  var TIERS = {
    t1: {
      max: 1,
      status: 'Tier 1 — cover only',
      lockedTitle: 'The cover is as far as Tier 1 goes',
      lockedText: 'Tier 1 stops at the cover. Tier 2 opens the first five pages — and King members read the whole magazine.'
    },
    t2: {
      max: 5,
      status: 'Tier 2 — cover + first 5 pages',
      lockedTitle: 'This is where your preview ends',
      lockedText: 'Tier 2 opened the cover and the first five pages. Unlock the full magazine — King members read every page.'
    },
    king: {
      max: TOTAL,
      status: 'King — every page unlocked',
      lockedTitle: 'This is where your preview ends',
      lockedText: 'Unlock the full magazine — King members read every page.'
    }
  };

  function maxViewIndex(tierKey) {
    var max = TIERS[tierKey].max;
    var idx = 0;
    for (var i = 0; i < views.length; i++) {
      var v = views[i];
      var leftOk = v.left === null || v.left <= max;
      var rightOk = v.right === null || v.right <= max;
      if (leftOk && rightOk) idx = i;
    }
    return idx;
  }

  /* ---------- DOM ---------- */
  var pageLeft = document.getElementById('pageLeft');
  var pageRight = document.getElementById('pageRight');
  var imgLeft = document.getElementById('imgLeft');
  var imgRight = document.getElementById('imgRight');
  var leaf = document.getElementById('leaf');
  var leafFrontImg = document.getElementById('leafFrontImg');
  var leafBackImg = document.getElementById('leafBackImg');
  var leafFrontShade = document.getElementById('leafFrontShade');
  var leafBackShade = document.getElementById('leafBackShade');
  var castShadow = document.getElementById('castShadow');
  var counter = document.getElementById('pageCounter');
  var btnPrev = document.getElementById('btnPrev');
  var btnNext = document.getElementById('btnNext');
  var overlay = document.getElementById('lockedOverlay');
  var lockedTitle = document.getElementById('lockedTitle');
  var lockedText = document.getElementById('lockedText');
  var tierStatus = document.getElementById('tierStatus');

  /* ---------- State ---------- */
  var current = 0;
  var tier = 'king';
  var animating = false;

  /* ---------- Rendering ---------- */
  function setStatic(el, img, page) {
    if (page === null) {
      el.classList.add('empty');
      img.removeAttribute('src');
    } else {
      el.classList.remove('empty');
      img.src = pageSrc(page);
    }
  }

  function render(idx) {
    var v = views[idx];
    setStatic(pageLeft, imgLeft, v.left);
    setStatic(pageRight, imgRight, v.right);
    if (v.left === null) {
      counter.textContent = 'Cover';
    } else if (v.right === null) {
      counter.textContent = 'Page ' + v.left + ' of ' + TOTAL;
    } else {
      counter.textContent = 'Pages ' + v.left + '\u2013' + v.right + ' of ' + TOTAL;
    }
    btnPrev.disabled = idx === 0;
    btnNext.disabled = idx === views.length - 1;
  }

  function showLocked() {
    lockedTitle.textContent = TIERS[tier].lockedTitle;
    lockedText.textContent = TIERS[tier].lockedText;
    overlay.hidden = false;
  }

  function hideLocked() {
    overlay.hidden = true;
  }

  /* ---------- The flip ---------- */
  function flip(dir) {
    if (animating) return;
    var target = current + dir;
    if (target < 0 || target >= views.length) return;
    if (dir > 0 && target > maxViewIndex(tier)) {
      showLocked();
      return;
    }
    hideLocked();
    animating = true;

    var from = views[current];
    var to = views[target];
    var anims = [];

    if (dir > 0) {
      /* Forward: leaf hinged at the spine on the right half.
         Front = page leaving the right side; back = page landing on the left.
         Underneath: left stays, right is pre-set to the page being revealed. */
      leaf.className = 'leaf on-right';
      leafFrontImg.src = pageSrc(from.right);
      leafBackImg.src = pageSrc(to.left);
      setStatic(pageLeft, imgLeft, from.left);
      setStatic(pageRight, imgRight, to.right);
      castShadow.className = 'cast-shadow on-left';
      leaf.hidden = false;
      anims.push(leaf.animate(
        [{ transform: 'rotateY(0deg)' }, { transform: 'rotateY(-180deg)' }],
        { duration: FLIP_MS, easing: EASING, fill: 'forwards' }
      ));
    } else {
      /* Backward: leaf hinged at the spine on the left half.
         Front = page leaving the left side; back = page landing on the right.
         Underneath: right stays, left is pre-set to the page being revealed. */
      leaf.className = 'leaf on-left';
      leafFrontImg.src = pageSrc(from.left);
      leafBackImg.src = pageSrc(to.right);
      setStatic(pageLeft, imgLeft, to.left);
      setStatic(pageRight, imgRight, from.right);
      castShadow.className = 'cast-shadow on-right';
      leaf.hidden = false;
      anims.push(leaf.animate(
        [{ transform: 'rotateY(0deg)' }, { transform: 'rotateY(180deg)' }],
        { duration: FLIP_MS, easing: EASING, fill: 'forwards' }
      ));
    }

    /* Light sweep across the turning paper + the shadow it casts */
    var shadeKeys = [
      { opacity: 0, offset: 0 },
      { opacity: 0.5, offset: 0.5 },
      { opacity: 0, offset: 1 }
    ];
    anims.push(leafFrontShade.animate(shadeKeys, { duration: FLIP_MS, easing: 'ease-in-out', fill: 'forwards' }));
    anims.push(leafBackShade.animate(shadeKeys, { duration: FLIP_MS, easing: 'ease-in-out', fill: 'forwards' }));
    anims.push(castShadow.animate(
      [{ opacity: 0, offset: 0 }, { opacity: 0.45, offset: 0.55 }, { opacity: 0, offset: 1 }],
      { duration: FLIP_MS, easing: 'ease-in-out', fill: 'forwards' }
    ));

    var leafAnim = anims[0];
    leafAnim.onfinish = function () {
      anims.forEach(function (a) { a.cancel(); });
      leaf.hidden = true;
      leaf.style.transform = '';
      castShadow.style.opacity = 0;
      current = target;
      if (current > maxViewIndex(tier)) current = maxViewIndex(tier); // tier switched mid-flip
      render(current);
      animating = false;
    };
  }

  /* ---------- Tier switcher ---------- */
  function setTier(next) {
    tier = next;
    var buttons = document.querySelectorAll('.tier-btn');
    buttons.forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tier') === next);
    });
    tierStatus.textContent = TIERS[next].status;
    hideLocked();
    var limit = maxViewIndex(next);
    if (current > limit) {
      current = limit;
      render(current);
    }
  }

  document.querySelectorAll('.tier-btn').forEach(function (b) {
    b.addEventListener('click', function () { setTier(b.getAttribute('data-tier')); });
  });

  /* ---------- Controls ---------- */
  btnNext.addEventListener('click', function () { flip(1); });
  btnPrev.addEventListener('click', function () { flip(-1); });
  document.getElementById('zoneRight').addEventListener('click', function () { flip(1); });
  document.getElementById('zoneLeft').addEventListener('click', function () { flip(-1); });
  document.getElementById('lockedClose').addEventListener('click', hideLocked);
  overlay.addEventListener('click', function (e) { if (e.target === overlay) hideLocked(); });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowRight') { flip(1); }
    else if (e.key === 'ArrowLeft') { flip(-1); }
    else if (e.key === 'Escape') { hideLocked(); }
  });

  /* ---------- Living fire: flames circulating the frame ----------
     A canvas overlay painted over the book frame (56px of overhang on
     every side, matching the CSS). A stream of flame tongues is born
     along the frame's rim and slides clockwise around the border,
     licking outward over the rim and a touch inward. Each tongue is a
     pre-rendered layered sprite — white-hot core at the base, yellow,
     orange, red at the tip — drawn additively, so overlapping tongues
     build real heat. Sparks detach and rise off the rim.
     The blaze breathes on its own state machine: mostly full fire with
     organic flicker, brief die-down dips (never fully out), and
     periodic IGNITIONS — a bright flare that ignites at a point on the
     rim and races around the border, kicking the flames higher as it
     passes. Ignition intervals are randomized (roughly every 6–12s)
     so the fire never reads as a loop.
     Pointer events are off in CSS, so it never blocks page clicks.
     Rendering pauses while the tab is hidden. Skipped entirely under
     prefers-reduced-motion — CSS calms the rim and glow to a soft
     static light there instead. */
  var bookFrame = document.getElementById('bookFrame');
  var flameCanvas = document.getElementById('flameCanvas');
  if (bookFrame && flameCanvas && !REDUCED && flameCanvas.getContext) {
    var fctx = flameCanvas.getContext('2d');
    var DPR = Math.min(window.devicePixelRatio || 1, 1.5);
    var OVERHANG = 56;
    var CW = 0, CH = 0;                 /* canvas size, CSS pixels */
    var PER = 0;                        /* frame perimeter, px */
    var flames = [];
    var sparks = [];
    var MAX_FLAMES = 240;
    var MAX_SPARKS = 90;
    var SPARK_COLORS = ['255,196,64', '255,138,42', '255,84,20', '255,224,150'];
    var lastTick = 0;
    var clock = 0;                      /* seconds; drives noise + rhythm */
    var spawnAcc = 0;
    var pageHidden = !!document.hidden;

    document.addEventListener('visibilitychange', function () {
      pageHidden = !!document.hidden;
      lastTick = 0; /* no time jump when the tab comes back */
    });

    /* --- Pre-rendered sprites --- */
    function makeFlameSprite() {
      var c = document.createElement('canvas');
      c.width = 96; c.height = 128;
      var g = c.getContext('2d');
      /* soft heat glow pooled around the base */
      var glow = g.createRadialGradient(48, 104, 2, 48, 104, 62);
      glow.addColorStop(0, 'rgba(255,90,10,0.50)');
      glow.addColorStop(0.55, 'rgba(255,50,0,0.18)');
      glow.addColorStop(1, 'rgba(255,40,0,0)');
      g.fillStyle = glow;
      g.fillRect(0, 0, 96, 128);
      /* a flame tongue: teardrop, tip at top, base at bottom;
         hottest (white) at the base, cooling to red at the tip */
      function tongue(scale, stops) {
        g.save();
        g.translate(48, 124);
        g.scale(scale, scale);
        g.translate(-48, -124);
        var grad = g.createLinearGradient(0, 128, 0, 0);
        for (var i = 0; i < stops.length; i++) grad.addColorStop(stops[i][0], stops[i][1]);
        g.fillStyle = grad;
        g.beginPath();
        g.moveTo(48, 4);
        g.bezierCurveTo(66, 44, 76, 74, 74, 96);
        g.bezierCurveTo(72, 116, 62, 126, 48, 126);
        g.bezierCurveTo(34, 126, 24, 116, 22, 96);
        g.bezierCurveTo(20, 74, 30, 44, 48, 4);
        g.fill();
        g.restore();
      }
      tongue(1, [
        [0, 'rgba(255,246,220,0.95)'],
        [0.22, 'rgba(255,205,60,0.92)'],
        [0.52, 'rgba(255,118,22,0.85)'],
        [0.82, 'rgba(255,48,4,0.55)'],
        [1, 'rgba(255,30,0,0)']
      ]);
      /* inner core: smaller, whiter, hugging the base */
      tongue(0.55, [
        [0, 'rgba(255,255,248,1)'],
        [0.4, 'rgba(255,226,120,0.95)'],
        [0.8, 'rgba(255,150,40,0.55)'],
        [1, 'rgba(255,120,30,0)']
      ]);
      return c;
    }

    function makeCoreSprite() {
      var c = document.createElement('canvas');
      c.width = 64; c.height = 64;
      var g = c.getContext('2d');
      var grad = g.createRadialGradient(32, 32, 1, 32, 32, 31);
      grad.addColorStop(0, 'rgba(255,255,244,1)');
      grad.addColorStop(0.35, 'rgba(255,214,90,0.85)');
      grad.addColorStop(0.7, 'rgba(255,120,26,0.35)');
      grad.addColorStop(1, 'rgba(255,90,10,0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, 64, 64);
      return c;
    }

    var flameSprite = makeFlameSprite();
    var coreSprite = makeCoreSprite();

    /* --- Perimeter geometry ---
       s = distance clockwise from the frame's top-left corner.
       Fills `out` with the point on the rim plus its outward normal
       (nx, ny) and its clockwise tangent (tx, ty). */
    var pt = { x: 0, y: 0, nx: 0, ny: 0, tx: 0, ty: 0 };
    function perimPoint(s, fw, fh) {
      s = ((s % PER) + PER) % PER;
      if (s < fw) {
        pt.x = OVERHANG + s; pt.y = OVERHANG;
        pt.nx = 0; pt.ny = -1; pt.tx = 1; pt.ty = 0;
      } else if (s < fw + fh) {
        pt.x = OVERHANG + fw; pt.y = OVERHANG + (s - fw);
        pt.nx = 1; pt.ny = 0; pt.tx = 0; pt.ty = 1;
      } else if (s < 2 * fw + fh) {
        var u = s - fw - fh;
        pt.x = OVERHANG + fw - u; pt.y = OVERHANG + fh;
        pt.nx = 0; pt.ny = 1; pt.tx = -1; pt.ty = 0;
      } else {
        var v = s - 2 * fw - fh;
        pt.x = OVERHANG; pt.y = OVERHANG + fh - v;
        pt.nx = -1; pt.ny = 0; pt.tx = 0; pt.ty = -1;
      }
      return pt;
    }

    /* organic unevenness along the rim and over time */
    function noiseAt(s, t) {
      return 0.78
        + 0.14 * Math.sin(s * 0.055 + t * 3.4)
        + 0.08 * Math.sin(s * 0.021 - t * 2.1 + 1.3);
    }

    /* --- The blaze: dips and ignitions ---
       blaze eases toward a target set by the mode. An ignition is a
       flare front that laps the rim in ~1.15s; positions it has just
       passed burn far hotter for a moment. */
    var blaze = 0.9;
    var mode = 'blaze';                 /* 'blaze' | 'dip' */
    var modeUntil = 4 + Math.random() * 4;
    var nextIgnition = 5 + Math.random() * 5;
    var ignition = null;                /* { t0, s0 } */

    function localIntensity(s, t) {
      var I = blaze * noiseAt(s, t);
      if (ignition && PER > 0) {
        var age = t - ignition.t0;
        var front = ignition.s0 + age * (PER / 1.15);
        var behind = (((front - s) % PER) + PER) % PER;
        if (behind < PER * 0.5) {
          var env = age < 0.15 ? age / 0.15
            : (age > 1.2 ? Math.max(0, 1 - (age - 1.2) / 0.5) : 1);
          I += 1.3 * Math.exp(-behind / (PER * 0.13)) * env;
        }
      }
      return I;
    }

    function stepBlaze(dtSec, t) {
      if (mode === 'blaze' && t > modeUntil) {
        mode = 'dip';
        modeUntil = t + 0.7 + Math.random() * 1.0;
      } else if (mode === 'dip' && t > modeUntil) {
        mode = 'blaze';
        modeUntil = t + 4 + Math.random() * 5;
      }
      var target = mode === 'dip' ? 0.48 : 0.92;
      if (ignition) target = Math.max(target, 0.98);
      blaze += (target - blaze) * Math.min(1, dtSec * 3.2);
      if (!ignition && t > nextIgnition && PER > 0) {
        ignition = { t0: t, s0: Math.random() * PER };
      }
      if (ignition && t - ignition.t0 > 1.7) {
        ignition = null;
        nextIgnition = t + 6 + Math.random() * 6;
      }
    }

    /* --- Flames --- */
    function spawnFlame(s, boost) {
      flames.push({
        s: s,
        age: 0,
        ttl: 30 + Math.random() * 27,           /* ticks (~0.5–0.95s) */
        hBase: (20 + Math.random() * 15) * (boost || 1),
        speed: 0.9 + Math.random() * 0.35,      /* circulation variance */
        wob: Math.random() * 6.2832,
        wobF: 5 + Math.random() * 5
      });
    }

    function trySpawnFlame() {
      /* rejection sampling: tongues cluster where the rim burns hottest */
      var s = Math.random() * PER;
      if (Math.random() < localIntensity(s, clock) / 1.9) spawnFlame(s, 1);
    }

    function spawnSpark(fw, fh) {
      perimPoint(Math.random() * PER, fw, fh);
      sparks.push({
        x: pt.x + (Math.random() - 0.5) * 3,
        y: pt.y + (Math.random() - 0.5) * 3,
        vx: pt.nx * (0.3 + Math.random() * 0.4) + pt.tx * 0.45 + (Math.random() - 0.5) * 0.2,
        vy: pt.ny * (0.3 + Math.random() * 0.4) + pt.ty * 0.45 - (0.45 + Math.random() * 0.7),
        life: 0,
        ttl: 55 + Math.random() * 75,
        size: 0.8 + Math.random() * 1.9,
        color: SPARK_COLORS[(Math.random() * SPARK_COLORS.length) | 0],
        sway: Math.random() * Math.PI * 2
      });
    }

    function sizeFlameCanvas() {
      var w = bookFrame.clientWidth + OVERHANG * 2;
      var h = bookFrame.clientHeight + OVERHANG * 2;
      if (w === CW && h === CH) return;
      CW = w; CH = h;
      PER = 2 * ((CW - OVERHANG * 2) + (CH - OVERHANG * 2));
      flameCanvas.width = Math.round(CW * DPR);
      flameCanvas.height = Math.round(CH * DPR);
      fctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    }

    function flameTick(now) {
      requestAnimationFrame(flameTick);
      if (pageHidden) return;
      var dt = Math.min(3, lastTick ? (now - lastTick) / 16.7 : 1);
      lastTick = now;
      var dtSec = dt / 60;
      clock += dtSec;
      sizeFlameCanvas();
      if (!CW || !CH || !PER) return;
      var fw = CW - OVERHANG * 2, fh = CH - OVERHANG * 2;

      stepBlaze(dtSec, clock);

      /* births: rate follows the blaze */
      spawnAcc += (1.6 + 3.4 * blaze) * dt;
      while (spawnAcc >= 1) {
        spawnAcc -= 1;
        if (flames.length < MAX_FLAMES) trySpawnFlame();
      }
      if (blaze > 0.45 && sparks.length < MAX_SPARKS && Math.random() < 0.8 * dt) {
        spawnSpark(fw, fh);
      }

      fctx.clearRect(0, 0, CW, CH);
      fctx.globalCompositeOperation = 'lighter';

      /* the heat bed the flames sit on: a hot rim of light under the fire */
      fctx.strokeStyle = 'rgba(255,110,20,' + (0.10 + 0.13 * blaze).toFixed(3) + ')';
      fctx.lineWidth = 10;
      fctx.shadowColor = 'rgba(255,70,0,0.8)';
      fctx.shadowBlur = 14;
      fctx.strokeRect(OVERHANG, OVERHANG, fw, fh);
      fctx.shadowBlur = 0;
      fctx.strokeStyle = 'rgba(255,170,60,' + (0.12 + 0.15 * blaze).toFixed(3) + ')';
      fctx.lineWidth = 3;
      fctx.strokeRect(OVERHANG, OVERHANG, fw, fh);

      /* the ignition flare itself, racing around the rim */
      if (ignition) {
        var iAge = clock - ignition.t0;
        var frontS = ignition.s0 + iAge * (PER / 1.15);
        perimPoint(frontS, fw, fh);
        var fs = 56 + 30 * Math.sin(Math.min(1, iAge / 1.7) * Math.PI);
        fctx.globalAlpha = 0.85;
        fctx.drawImage(coreSprite, pt.x - fs / 2, pt.y - fs / 2, fs, fs);
        fctx.globalAlpha = 1;
        if (flames.length < MAX_FLAMES) {
          spawnFlame(frontS + (Math.random() - 0.5) * 34, 1.5);
        }
      }

      /* flame tongues */
      for (var i = flames.length - 1; i >= 0; i--) {
        var f = flames[i];
        f.age += dt;
        if (f.age >= f.ttl) { flames.splice(i, 1); continue; }
        f.s += (0.95 + 0.75 * blaze) * f.speed * dt;   /* the stream circulates */
        perimPoint(f.s, fw, fh);
        var I = localIntensity(f.s, clock);
        var ageN = f.age / f.ttl;
        var env = Math.sin(Math.PI * ageN);            /* born small, die small */
        var h = f.hBase * (0.5 + 0.85 * I) * (0.35 + 0.65 * env)
          * (0.9 + 0.2 * Math.sin(clock * f.wobF + f.wob));
        var w = h * (0.52 + 0.1 * Math.sin(f.wob + clock * 3));
        /* tongue direction: outward, leaning with the circulation and
           the sway, always pulled a little upward — fire rises */
        var sway = Math.sin(clock * f.wobF * 0.7 + f.wob) * 0.22;
        var dx = pt.nx + pt.tx * (0.55 + sway);
        var dy = pt.ny + pt.ty * (0.55 + sway) - 0.38;
        var bx = pt.x + pt.nx * (-1.5 + env * 2.5);    /* base hugs the rim */
        var by = pt.y + pt.ny * (-1.5 + env * 2.5);
        fctx.save();
        fctx.translate(bx, by);
        fctx.rotate(Math.atan2(dx, -dy));
        fctx.globalAlpha = Math.min(1, (0.35 + 0.65 * env) * (0.45 + 0.4 * I));
        fctx.drawImage(flameSprite, -w / 2, -h, w, h);
        fctx.restore();
      }

      /* sparks */
      for (var j = sparks.length - 1; j >= 0; j--) {
        var s2 = sparks[j];
        s2.life += dt;
        if (s2.life >= s2.ttl) { sparks.splice(j, 1); continue; }
        s2.sway += 0.05 * dt;
        s2.x += (s2.vx + Math.sin(s2.sway) * 0.18) * dt;
        s2.y += s2.vy * dt;
        s2.vy -= 0.0035 * dt; /* heat rises: gentle upward acceleration */
        var fade = 1 - s2.life / s2.ttl;
        fctx.beginPath();
        fctx.fillStyle = 'rgba(' + s2.color + ',' + (0.85 * fade).toFixed(3) + ')';
        fctx.arc(s2.x, s2.y, s2.size * (0.5 + fade * 0.5), 0, 6.2832);
        fctx.fill();
      }

      fctx.globalCompositeOperation = 'source-over';
      fctx.globalAlpha = 1;
    }
    requestAnimationFrame(flameTick);
  }

  /* ---------- Preload + first paint ---------- */
  for (var i = 1; i <= TOTAL; i++) {
    var pre = new Image();
    pre.src = pageSrc(i);
  }
  render(0);
})();
