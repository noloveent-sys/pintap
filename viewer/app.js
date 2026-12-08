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
  var FLIP_MS = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 120 : 700;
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

  /* ---------- Preload + first paint ---------- */
  for (var i = 1; i <= TOTAL; i++) {
    var pre = new Image();
    pre.src = pageSrc(i);
  }
  render(0);
})();
