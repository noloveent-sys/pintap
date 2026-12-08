/* ============================================================
   Magazine Layout Studio — version 3
   A browser-based magazine page layout tool.
   Plain JavaScript, no libraries, works offline.
   Version 3 adds Book view: facing pages (spreads) side by side
   for editing, InDesign-style. The data model is unchanged —
   elements belong to a page either way — and print / preview
   output still renders single pages.

   Data model (version 1 shape, extended on picture boxes only):
     issue = { name, pages: [ page, ... ] }
     page  = { id, bg: '#ffffff', elements: [ el, ... ] }
     el    = { id, type, x, y, w, h, ...type-specific fields }
       text / headline: text, fontFamily, fontSize, bold, italic, color, align
       image:           src (data URL, or '' when empty)
                        origSrc (optional — the picture exactly as loaded,
                                 kept once an enhancement has been applied)
                        enh (optional — { brightness, contrast, saturation,
                                 sharpness } baked into src, relative to origSrc)
       video:           url (page URL as pasted), embedUrl (player URL)
   Element x/y are in TRIM coordinates: 0,0 is the top-left corner of
   the finished page. Boxes may sit at negative coordinates or past the
   page edge — that area is the bleed.
   Page size is US magazine: 8.5 x 11 in at 96 px per inch = 816 x 1056 px.
   Bleed is 0.125 in (12 px) on all sides; the safe zone is 0.25 in (24 px)
   inside the trim.
   ============================================================ */

'use strict';

var PAGE_W = 816;    // 8.5 in * 96
var PAGE_H = 1056;   // 11 in * 96
var BLEED = 12;      // 0.125 in * 96
var SAFE = 24;       // 0.25 in * 96
var FULL_W = PAGE_W + BLEED * 2;   // editor surface incl. bleed: 840
var FULL_H = PAGE_H + BLEED * 2;   // 1080
var SPINE_W = 26;    // book view: width of the spine strip between facing pages
var LS_PREFIX = 'magstudio.issue.';
var LS_INDEX = 'magstudio.index';

/* ---------------- State ---------------- */

var uidCounter = 1;
function uid() { return 'el' + (uidCounter++) + '_' + Date.now().toString(36); }

function newPage() {
  return { id: uid(), bg: '#ffffff', elements: [] };
}

var issue = { name: 'Untitled Issue', pages: [newPage()] };
var currentPageIndex = 0;
var selectedId = null;   // id of the selected element, or null
var zoom = 1;
var guidesOn = true;     // bleed / trim / safe-zone guides in the editor
var printMode = 'plain'; // 'plain' | 'bleed' — which export the print root holds
var viewMode = 'single'; // 'single' | 'book' — how the editor shows pages

function currentPage() { return issue.pages[currentPageIndex]; }

/* Element ids are unique across the whole issue, so lookups search
   every page — in book view the selected box may sit on either page
   of the spread, not just the current one. */
function findEl(id) {
  for (var p = 0; p < issue.pages.length; p++) {
    var els = issue.pages[p].elements;
    for (var i = 0; i < els.length; i++) if (els[i].id === id) return els[i];
  }
  return null;
}

function pageIndexOfEl(id) {
  for (var p = 0; p < issue.pages.length; p++) {
    var els = issue.pages[p].elements;
    for (var i = 0; i < els.length; i++) if (els[i].id === id) return p;
  }
  return -1;
}

/* The page that owns the selected element (falls back to current). */
function selectedPage() {
  if (selectedId) {
    var p = pageIndexOfEl(selectedId);
    if (p >= 0) return issue.pages[p];
  }
  return currentPage();
}

/* Book-view spreads: the cover stands alone, then facing pairs.
   Returns the page indices shown together for a given page:
   page 0 -> [0]; pages 1,2 -> [1,2]; pages 3,4 -> [3,4]; ... */
function spreadOf(pageIndex) {
  if (pageIndex <= 0) return [0];
  var start = pageIndex % 2 === 1 ? pageIndex : pageIndex - 1;
  var out = [start];
  if (start + 1 < issue.pages.length) out.push(start + 1);
  return out;
}

/* ---------------- Small helpers ---------------- */

function $(id) { return document.getElementById(id); }

function setStatus(msg) {
  $('status').textContent = msg || '';
  if (msg) setTimeout(function () { $('status').textContent = ''; }, 3000);
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

/* Turn a pasted video page URL into an embeddable player URL.
   YouTube watch / share / shorts links become youtube embed links.
   Anything else is used as-is (direct stream page URLs). */
function toEmbedUrl(url) {
  try {
    var u = new URL(url);
    var host = u.hostname.replace(/^www\./, '');
    if (host === 'youtube.com' || host === 'm.youtube.com' || /\.youtube\.com$/.test(host)) {
      var v = u.searchParams.get('v');
      if (v) return 'https://www.youtube.com/embed/' + v;
      var parts = u.pathname.split('/').filter(Boolean);
      if (parts[0] === 'embed' && parts[1]) return url;
      if (parts[0] === 'shorts' && parts[1]) return 'https://www.youtube.com/embed/' + parts[1];
      if (parts[0] === 'live' && parts[1]) return 'https://www.youtube.com/embed/' + parts[1];
    }
    if (host === 'youtu.be') {
      var id = u.pathname.split('/').filter(Boolean)[0];
      if (id) return 'https://www.youtube.com/embed/' + id;
    }
    if (host === 'vimeo.com') {
      var vid = u.pathname.split('/').filter(Boolean)[0];
      if (vid && /^\d+$/.test(vid)) return 'https://player.vimeo.com/video/' + vid;
    }
  } catch (e) { /* not a parseable URL — use as-is */ }
  return url;
}

/* ---------------- Rendering the page ---------------- */

var pageEl = $('page');
var spreadEl = $('spread');
var scalerEl = $('page-scaler');

/* Unscaled pixel width of what the editor is showing right now:
   one page surface in single view, the whole spread in book view. */
function stageWidth() {
  if (viewMode === 'book') {
    var n = spreadOf(currentPageIndex).length;
    return n * FULL_W + (n - 1) * SPINE_W;
  }
  return FULL_W;
}

function applyZoom() {
  var book = viewMode === 'book';
  pageEl.style.display = book ? 'none' : '';
  spreadEl.style.display = book ? 'flex' : 'none';
  pageEl.style.transform = 'scale(' + zoom + ')';
  spreadEl.style.transform = 'scale(' + zoom + ')';
  scalerEl.style.width = (stageWidth() * zoom) + 'px';
  scalerEl.style.height = (FULL_H * zoom) + 'px';
  $('zoom-label').textContent = Math.round(zoom * 100) + '%';
}

function renderPage() {
  /* Clear the hidden view's surface too. If the single-page surface kept
     its old boxes while Book view is up, id lookups (text formatting, the
     Enhance panel) would find the hidden stale copy first and paint it
     instead of the box the user is actually looking at. */
  if (viewMode === 'book') { pageEl.innerHTML = ''; renderSpread(); }
  else { spreadEl.innerHTML = ''; renderSinglePage(); }
  $('page-bg').value = currentPage().bg || '#ffffff';
  renderPageList();
  refreshFormatRow();
  updateSpreadNav();
  applyZoom();
}

function renderSinglePage() {
  var page = currentPage();
  pageEl.style.width = FULL_W + 'px';
  pageEl.style.height = FULL_H + 'px';
  pageEl.style.background = page.bg || '#ffffff';
  pageEl.innerHTML = '';
  page.elements.forEach(function (el) { pageEl.appendChild(buildElNode(el, currentPageIndex)); });
  if (guidesOn) buildGuides(pageEl);
}

/* Book view: build one live surface per page in the current spread,
   with the spine strip between facing pages. Every surface uses the
   same element builder and the same guides as single-page view. */
function renderSpread() {
  spreadEl.innerHTML = '';
  var idxs = spreadOf(currentPageIndex);
  idxs.forEach(function (pi, k) {
    if (k > 0) {
      var spine = document.createElement('div');
      spine.className = 'spine';
      spreadEl.appendChild(spine);
    }
    spreadEl.appendChild(buildSurface(pi, idxs.length, k));
  });
  spreadEl.style.width = stageWidth() + 'px';
  spreadEl.style.height = FULL_H + 'px';
}

function buildSurface(pageIndex, spreadCount, posInSpread) {
  var page = issue.pages[pageIndex];
  var surf = document.createElement('div');
  surf.className = 'page-surface';
  if (spreadCount === 2) surf.classList.add(posInSpread === 0 ? 'surface-left' : 'surface-right');
  surf.dataset.pageIndex = pageIndex;
  surf.style.width = FULL_W + 'px';
  surf.style.height = FULL_H + 'px';
  surf.style.background = page.bg || '#ffffff';
  page.elements.forEach(function (el) { surf.appendChild(buildElNode(el, pageIndex)); });
  if (guidesOn) buildGuides(surf);
  /* Clicking a page's empty area makes it the current page. */
  surf.addEventListener('pointerdown', function (ev) {
    if (ev.target === surf) {
      if (currentPageIndex !== pageIndex) {
        currentPageIndex = pageIndex;
        $('page-bg').value = page.bg || '#ffffff';
        renderPageList();
      }
      select(null);
    }
  });
  return surf;
}

/* The on-screen surface showing a given page (for live updates like
   the background color picker). */
function surfaceFor(pageIndex) {
  if (viewMode !== 'book') return pageEl;
  return spreadEl.querySelector('[data-page-index="' + pageIndex + '"]') || pageEl;
}

/* Bleed / trim / safe-zone guide overlays. Visual only, never printed,
   and pointer-events: none so they never block a drag. */
function buildGuides(container) {
  var shade = document.createElement('div');
  shade.className = 'guide guide-bleed-shade';
  shade.style.left = '0px'; shade.style.top = '0px';
  shade.style.width = FULL_W + 'px'; shade.style.height = FULL_H + 'px';
  container.appendChild(shade);

  var trim = document.createElement('div');
  trim.className = 'guide guide-trim';
  trim.style.left = BLEED + 'px'; trim.style.top = BLEED + 'px';
  trim.style.width = PAGE_W + 'px'; trim.style.height = PAGE_H + 'px';
  var trimLabel = document.createElement('span');
  trimLabel.className = 'guide-label';
  trimLabel.textContent = 'TRIM';
  trim.appendChild(trimLabel);
  container.appendChild(trim);

  var safe = document.createElement('div');
  safe.className = 'guide guide-safe';
  safe.style.left = (BLEED + SAFE) + 'px'; safe.style.top = (BLEED + SAFE) + 'px';
  safe.style.width = (PAGE_W - SAFE * 2) + 'px'; safe.style.height = (PAGE_H - SAFE * 2) + 'px';
  var safeLabel = document.createElement('span');
  safeLabel.className = 'guide-label';
  safeLabel.textContent = 'SAFE ZONE';
  safe.appendChild(safeLabel);
  container.appendChild(safe);
}

function buildElNode(el, pageIndex) {
  var node = document.createElement('div');
  node.className = 'el el-' + el.type;
  node.dataset.id = el.id;
  node.style.left = (el.x + BLEED) + 'px';   // trim coords -> editor surface
  node.style.top = (el.y + BLEED) + 'px';
  node.style.width = el.w + 'px';
  node.style.height = el.h + 'px';
  if (el.id === selectedId) node.classList.add('selected');

  if (el.type === 'text' || el.type === 'headline') {
    node.textContent = el.text;
    applyTextStyle(node, el);
  } else if (el.type === 'image') {
    if (el.src) {
      var img = document.createElement('img');
      img.src = el.src;
      img.alt = '';
      node.appendChild(img);
    } else {
      var empty = document.createElement('div');
      empty.className = 'img-empty';
      empty.textContent = 'Double-click to pick a picture';
      node.appendChild(empty);
    }
  } else if (el.type === 'video') {
    var frame = document.createElement('iframe');
    frame.src = el.embedUrl || '';
    frame.setAttribute('allowfullscreen', '');
    frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
    node.appendChild(frame);
    var tag = document.createElement('div');
    tag.className = 'video-tag';
    tag.textContent = 'VIDEO';
    node.appendChild(tag);
    var overlay = document.createElement('div');
    overlay.className = 'video-overlay';   // catches drags so the box can move
    node.appendChild(overlay);
  }

  var handle = document.createElement('div');
  handle.className = 'resize-handle';
  node.appendChild(handle);

  attachElEvents(node, el, pageIndex);
  return node;
}

function applyTextStyle(node, el) {
  node.style.fontFamily = el.fontFamily;
  node.style.fontSize = el.fontSize + 'px';
  node.style.fontWeight = el.bold ? 'bold' : 'normal';
  node.style.fontStyle = el.italic ? 'italic' : 'normal';
  node.style.color = el.color;
  node.style.textAlign = el.align;
}

/* ---------------- Selection ---------------- */

function select(id) {
  selectedId = id;
  var nodes = scalerEl.querySelectorAll('.el');
  nodes.forEach(function (n) {
    n.classList.toggle('selected', n.dataset.id === id);
    if (n.dataset.id !== id) n.classList.remove('live'); // video boxes go back to drag mode
  });
  refreshFormatRow();
}

function selectedEl() { return selectedId ? findEl(selectedId) : null; }

/* Enable / disable the formatting buttons based on what is selected. */
function refreshFormatRow() {
  var el = selectedEl();
  var isText = el && (el.type === 'text' || el.type === 'headline');
  ['fmt-font', 'fmt-size', 'fmt-bold', 'fmt-italic', 'fmt-color'].forEach(function (id) {
    $(id).disabled = !isText;
  });
  document.querySelectorAll('.fmt-align').forEach(function (b) { b.disabled = !isText; });
  $('btn-front').disabled = !el;
  $('btn-back').disabled = !el;
  $('btn-delete-el').disabled = !el;
  $('btn-replace-image').disabled = !(el && el.type === 'image');
  $('btn-edit-video').disabled = !(el && el.type === 'video');
  if (isText) {
    $('fmt-font').value = el.fontFamily;
    $('fmt-size').value = el.fontSize;
    $('fmt-color').value = el.color;
    $('fmt-bold').classList.toggle('toggled', !!el.bold);
    $('fmt-italic').classList.toggle('toggled', !!el.italic);
  }
  refreshEnhancePanel();
}

/* ---------------- Drag, resize, edit ---------------- */

function attachElEvents(node, el, pageIndex) {
  /* Start a drag or resize on pointer down (left button only). */
  node.addEventListener('pointerdown', function (ev) {
    if (ev.button !== 0) return;
    if (node.getAttribute('contenteditable') === 'true') return; // typing in progress
    /* In book view, touching a box makes its page the current page,
       so the toolbar, background picker and Add buttons follow it. */
    if (typeof pageIndex === 'number' && pageIndex !== currentPageIndex) {
      currentPageIndex = pageIndex;
      $('page-bg').value = currentPage().bg || '#ffffff';
      renderPageList();
      updateSpreadNav();
    }
    select(el.id);
    var isResize = ev.target.classList.contains('resize-handle');
    var startX = ev.clientX, startY = ev.clientY;
    var orig = { x: el.x, y: el.y, w: el.w, h: el.h };
    ev.preventDefault();
    /* Keep the gesture's events flowing to this box even if the pointer
       leaves the window mid-drag, so the drag ends cleanly. */
    if (ev.pointerId !== undefined && node.setPointerCapture) {
      try { node.setPointerCapture(ev.pointerId); } catch (e) { /* not critical */ }
    }

    function onMove(e2) {
      var dx = (e2.clientX - startX) / zoom;
      var dy = (e2.clientY - startY) / zoom;
      if (isResize) {
        el.w = Math.max(30, Math.round(orig.w + dx));
        el.h = Math.max(24, Math.round(orig.h + dy));
        node.style.width = el.w + 'px';
        node.style.height = el.h + 'px';
      } else {
        el.x = Math.round(orig.x + dx);
        el.y = Math.round(orig.y + dy);
        /* Boxes may run into the bleed, but keep a grip of the box on the
           surface so it can never be dragged out of reach. */
        el.x = clamp(el.x, -(el.w - 24) - BLEED, PAGE_W + BLEED - 24);
        el.y = clamp(el.y, -(el.h - 24) - BLEED, PAGE_H + BLEED - 24);
        node.style.left = (el.x + BLEED) + 'px';
        node.style.top = (el.y + BLEED) + 'px';
      }
    }
    function onUp() {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onUp);
    }
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    /* A cancelled gesture (the browser taking the touch over for
       scrolling, a call coming in, ...) must end the drag too —
       otherwise the box keeps following the pointer with no button
       held, which feels broken and janky on touch screens. */
    document.addEventListener('pointercancel', onUp);
  });

  /* Double-click: edit text, pick a picture, or unlock a video player. */
  node.addEventListener('dblclick', function (ev) {
    ev.stopPropagation();
    if (el.type === 'text' || el.type === 'headline') {
      node.setAttribute('contenteditable', 'true');
      node.focus();
      document.execCommand('selectAll', false, null);
    } else if (el.type === 'image') {
      pendingImageElId = el.id;
      $('image-input').click();
    } else if (el.type === 'video') {
      node.classList.add('live');   // overlay hides, player becomes clickable
    }
  });

  /* Save typed text when editing ends. */
  node.addEventListener('blur', function () {
    if (node.getAttribute('contenteditable') === 'true') {
      el.text = (node.innerText !== undefined && node.innerText !== null)
        ? node.innerText : node.textContent;
      node.removeAttribute('contenteditable');
      /* Typing can swallow the resize handle (it lives inside the box and
         Select All + type replaces it) — put it back so the box can be
         resized again straight away. */
      if (!node.querySelector('.resize-handle')) {
        var handle = document.createElement('div');
        handle.className = 'resize-handle';
        node.appendChild(handle);
      }
    }
  }, true);
  node.addEventListener('keydown', function (ev) {
    if (node.getAttribute('contenteditable') === 'true' && ev.key === 'Escape') node.blur();
    ev.stopPropagation(); // keep editor shortcuts (Delete etc.) out while typing
  });
}

/* Clicking empty page / workspace clears the selection. */
pageEl.addEventListener('pointerdown', function (ev) {
  if (ev.target === pageEl) select(null);
});
$('canvas-wrap').addEventListener('pointerdown', function (ev) {
  if (ev.target === $('canvas-wrap') || ev.target === scalerEl) select(null);
});

/* Delete key removes the selected element. Escape leaves preview. */
document.addEventListener('keydown', function (ev) {
  if (previewOpen) {
    if (ev.key === 'Escape') closePreview();
    return;   // the editor behind the preview is off-limits
  }
  if ((ev.key === 'Delete' || ev.key === 'Backspace') && selectedId) {
    var active = document.activeElement;
    if (active && active.getAttribute && active.getAttribute('contenteditable') === 'true') return;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) return;
    ev.preventDefault();
    deleteSelected();
  }
});

function deleteSelected() {
  var el = selectedEl();
  if (!el) return;
  var els = selectedPage().elements;
  var i = els.indexOf(el);
  if (i >= 0) els.splice(i, 1);
  selectedId = null;
  renderPage();
  setStatus('Box deleted.');
}

/* ---------------- Adding elements ---------------- */

var pendingImageElId = null;   // picture box waiting on the file picker

function addEl(el) {
  currentPage().elements.push(el);
  selectedId = el.id;
  renderPage();
  return el;
}

function baseBox(w, h) {
  // New boxes land slightly offset each time so they don't stack invisibly.
  var n = currentPage().elements.length;
  var off = (n % 6) * 24;
  return { x: 60 + off, y: 60 + off, w: w, h: h };
}

$('btn-add-text').addEventListener('click', function () {
  var b = baseBox(320, 130);
  addEl({ id: uid(), type: 'text', x: b.x, y: b.y, w: b.w, h: b.h,
    text: 'Type your text here. Double-click to edit.',
    fontFamily: 'Arial', fontSize: 16, bold: false, italic: false,
    color: '#111111', align: 'left' });
});

$('btn-add-headline').addEventListener('click', function () {
  var b = baseBox(620, 100);
  addEl({ id: uid(), type: 'headline', x: b.x, y: b.y, w: b.w, h: b.h,
    text: 'Big Headline',
    fontFamily: 'Georgia', fontSize: 48, bold: true, italic: false,
    color: '#111111', align: 'left' });
});

$('btn-add-image').addEventListener('click', function () {
  var b = baseBox(340, 260);
  var el = addEl({ id: uid(), type: 'image', x: b.x, y: b.y, w: b.w, h: b.h, src: '' });
  pendingImageElId = el.id;
  $('image-input').click();
});

$('btn-add-video').addEventListener('click', function () {
  var url = prompt('Paste the video page link (YouTube link, or a direct stream page link):');
  if (!url) return;
  url = url.trim();
  var b = baseBox(480, 270);
  addEl({ id: uid(), type: 'video', x: b.x, y: b.y, w: b.w, h: b.h,
    url: url, embedUrl: toEmbedUrl(url) });
  setStatus('Video box added. It plays in the digital edition and prints as a labeled frame.');
});

/* Picture file picker: load the chosen image as a data URL onto the box.
   A freshly loaded picture starts clean — any old enhancement is dropped. */
$('image-input').addEventListener('change', function () {
  var file = this.files[0];
  this.value = '';
  if (!file || !pendingImageElId) return;
  var reader = new FileReader();
  reader.onload = function () {
    var el = findEl(pendingImageElId);
    if (el) {
      el.src = reader.result;
      delete el.origSrc;
      delete el.enh;
      if (enhForId === el.id) enhForId = null;   // panel re-reads the new picture
      renderPage();
    }
    pendingImageElId = null;
  };
  reader.readAsDataURL(file);
});

$('btn-replace-image').addEventListener('click', function () {
  var el = selectedEl();
  if (el && el.type === 'image') { pendingImageElId = el.id; $('image-input').click(); }
});

$('btn-edit-video').addEventListener('click', function () {
  var el = selectedEl();
  if (!el || el.type !== 'video') return;
  var url = prompt('Video page link:', el.url);
  if (!url) return;
  el.url = url.trim();
  el.embedUrl = toEmbedUrl(el.url);
  renderPage();
});

$('btn-delete-el').addEventListener('click', deleteSelected);

$('btn-front').addEventListener('click', function () {
  var el = selectedEl(); if (!el) return;
  var els = selectedPage().elements;
  els.splice(els.indexOf(el), 1); els.push(el);
  renderPage();
});
$('btn-back').addEventListener('click', function () {
  var el = selectedEl(); if (!el) return;
  var els = selectedPage().elements;
  els.splice(els.indexOf(el), 1); els.unshift(el);
  renderPage();
});

/* ---------------- Text formatting controls ---------------- */

function withSelectedText(fn) {
  var el = selectedEl();
  if (!el || (el.type !== 'text' && el.type !== 'headline')) return;
  fn(el);
  var node = scalerEl.querySelector('[data-id="' + el.id + '"]');
  if (node) applyTextStyle(node, el);
  refreshFormatRow();
}

$('fmt-font').addEventListener('change', function () {
  var v = this.value;
  withSelectedText(function (el) { el.fontFamily = v; });
});
$('fmt-size').addEventListener('change', function () {
  var v = Math.max(6, Math.min(200, parseInt(this.value, 10) || 16));
  withSelectedText(function (el) { el.fontSize = v; });
});
$('fmt-color').addEventListener('input', function () {
  var v = this.value;
  withSelectedText(function (el) { el.color = v; });
});
$('fmt-bold').addEventListener('click', function () {
  withSelectedText(function (el) { el.bold = !el.bold; });
});
$('fmt-italic').addEventListener('click', function () {
  withSelectedText(function (el) { el.italic = !el.italic; });
});
document.querySelectorAll('.fmt-align').forEach(function (btn) {
  btn.addEventListener('click', function () {
    var v = btn.dataset.align;
    withSelectedText(function (el) { el.align = v; });
  });
});

/* ---------------- Picture enhancement ----------------
   The sliders describe the TOTAL enhancement measured from the original
   picture (el.origSrc once one exists, otherwise el.src). While the
   panel is being adjusted, the on-screen picture shows the original
   with a live CSS filter for brightness / contrast / saturation.
   Apply bakes everything — including a real sharpening convolution —
   into a new data URL that becomes el.src, so the enhanced picture is
   what saves and prints. Reset puts el.src back to the original. */

var NEUTRAL_ENH = { brightness: 100, contrast: 100, saturation: 100, sharpness: 0 };
var enhForId = null;        // picture box the panel is currently set up for
var enhPreview = { brightness: 100, contrast: 100, saturation: 100, sharpness: 0 };
var enhEditing = false;     // true while slider values are being previewed
var enhHoldOriginal = false;

var ENH_SLIDERS = [
  ['brightness', 'enh-brightness'],
  ['contrast', 'enh-contrast'],
  ['saturation', 'enh-saturation'],
  ['sharpness', 'enh-sharpness']
];

function enhSettingsFrom(el) {
  if (el && el.enh) {
    return { brightness: el.enh.brightness, contrast: el.enh.contrast,
             saturation: el.enh.saturation, sharpness: el.enh.sharpness };
  }
  return { brightness: 100, contrast: 100, saturation: 100, sharpness: 0 };
}

function syncEnhControls() {
  ENH_SLIDERS.forEach(function (pair) {
    $(pair[1]).value = enhPreview[pair[0]];
    $(pair[1] + '-val').textContent = enhPreview[pair[0]];
  });
}

function enhFilterString(s) {
  return 'brightness(' + s.brightness + '%) contrast(' + s.contrast + '%) saturate(' + s.saturation + '%)';
}

/* Paint the selected picture box the way the panel state says:
   holding -> the untouched original; editing -> original + live filter;
   otherwise -> el.src exactly as saved (enhancement already baked in). */
function paintEnhTarget() {
  var el = selectedEl();
  if (!el || el.type !== 'image' || !el.src) return;
  var node = scalerEl.querySelector('[data-id="' + el.id + '"]');
  if (!node) return;
  var img = node.querySelector('img');
  if (!img) return;
  if (enhHoldOriginal) {
    img.src = el.origSrc || el.src;
    img.style.filter = '';
  } else if (enhEditing) {
    img.src = el.origSrc || el.src;
    img.style.filter = enhFilterString(enhPreview);
  } else {
    img.src = el.src;
    img.style.filter = '';
  }
}

/* Put a picture that was being preview-edited back to its saved look —
   used when the selection moves away mid-edit, so the un-applied preview
   does not stay painted on the page. */
function restoreEnhPaint(id) {
  var prev = findEl(id);
  if (!prev || prev.type !== 'image') return;
  var node = scalerEl.querySelector('[data-id="' + id + '"]');
  if (!node) return;
  var img = node.querySelector('img');
  if (!img) return;
  img.src = prev.src;
  img.style.filter = '';
}

function refreshEnhancePanel() {
  var el = selectedEl();
  var show = !!(el && el.type === 'image' && el.src);
  if (enhForId && (!show || enhForId !== el.id)) restoreEnhPaint(enhForId);
  $('enhance-row').style.display = show ? 'flex' : 'none';
  if (!show) { enhForId = null; enhEditing = false; enhHoldOriginal = false; return; }
  if (enhForId !== el.id) {
    enhForId = el.id;
    enhPreview = enhSettingsFrom(el);
    enhEditing = false;
    enhHoldOriginal = false;
    syncEnhControls();
  }
  paintEnhTarget();
}

ENH_SLIDERS.forEach(function (pair) {
  $(pair[1]).addEventListener('input', function () {
    enhPreview[pair[0]] = parseInt(this.value, 10) || 0;
    $(pair[1] + '-val').textContent = this.value;
    enhEditing = true;
    paintEnhTarget();
  });
});

function loadImageEl(src) {
  return new Promise(function (resolve, reject) {
    var img = new Image();
    img.onload = function () { resolve(img); };
    img.onerror = function () { reject(new Error('image load failed')); };
    img.src = src;
  });
}

/* Bake settings into a new data URL, always starting from the original
   picture so enhancements never stack on top of themselves. */
function bakeEnhance(el, settings, done) {
  var original = el.origSrc || el.src;
  loadImageEl(original).then(function (img) {
    var MAXD = 3000;   // cap the working size so big phone photos stay quick
    var scale = Math.min(1, MAXD / Math.max(img.naturalWidth, img.naturalHeight));
    var w = Math.max(1, Math.round(img.naturalWidth * scale));
    var h = Math.max(1, Math.round(img.naturalHeight * scale));
    var canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    var imgData = ctx.getImageData(0, 0, w, h);
    var d = imgData.data;
    var b = settings.brightness / 100;
    var c = settings.contrast / 100;
    var s = settings.saturation / 100;
    var i, r, g, bl, gray;
    for (i = 0; i < d.length; i += 4) {
      r = d[i] * b; g = d[i + 1] * b; bl = d[i + 2] * b;
      r = (r - 128) * c + 128; g = (g - 128) * c + 128; bl = (bl - 128) * c + 128;
      gray = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      d[i]     = gray + (r - gray) * s;
      d[i + 1] = gray + (g - gray) * s;
      d[i + 2] = gray + (bl - gray) * s;
    }
    if (settings.sharpness > 0) {
      var a = (settings.sharpness / 100) * 0.8;
      var copy = new Uint8ClampedArray(d.length);
      copy.set(d);
      var row = w * 4, idx, ch, x, y;
      for (y = 1; y < h - 1; y++) {
        for (x = 1; x < w - 1; x++) {
          idx = (y * w + x) * 4;
          for (ch = 0; ch < 3; ch++) {
            d[idx + ch] = copy[idx + ch] * (1 + 4 * a)
              - a * (copy[idx + ch - row] + copy[idx + ch + row]
                   + copy[idx + ch - 4] + copy[idx + ch + 4]);
          }
        }
      }
    }
    ctx.putImageData(imgData, 0, 0);
    var isPng = /^data:image\/png/.test(original);
    var out = isPng ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.92);
    el.origSrc = original;
    el.src = out;
    el.enh = { brightness: settings.brightness, contrast: settings.contrast,
               saturation: settings.saturation, sharpness: settings.sharpness };
    done(null);
  }).catch(function (err) { done(err); });
}

$('enh-apply').addEventListener('click', function () {
  var el = selectedEl();
  if (!el || el.type !== 'image' || !el.src) return;
  var btn = this;
  btn.disabled = true;
  setStatus('Enhancing picture…');
  bakeEnhance(el, { brightness: enhPreview.brightness, contrast: enhPreview.contrast,
                    saturation: enhPreview.saturation, sharpness: enhPreview.sharpness },
    function (err) {
      btn.disabled = false;
      if (err) { setStatus('Enhancement failed — that picture could not be processed.'); return; }
      enhEditing = false;
      renderPage();
      setStatus('Picture enhanced. The enhanced version is what saves and prints.');
    });
});

$('enh-reset').addEventListener('click', function () {
  var el = selectedEl();
  if (!el || el.type !== 'image') return;
  if (el.origSrc) { el.src = el.origSrc; delete el.origSrc; }
  delete el.enh;
  enhPreview = { brightness: 100, contrast: 100, saturation: 100, sharpness: 0 };
  enhEditing = false;
  syncEnhControls();
  renderPage();
  setStatus('Picture put back to the original.');
});

/* Auto enhance: read the picture and work out sensible settings.
   Fills the sliders and previews them — Apply still does the baking. */
$('enh-auto').addEventListener('click', function () {
  var el = selectedEl();
  if (!el || el.type !== 'image' || !el.src) return;
  loadImageEl(el.origSrc || el.src).then(function (img) {
    var w = 128;
    var h = Math.max(1, Math.round(img.naturalHeight * (w / img.naturalWidth)));
    var canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    var d = ctx.getImageData(0, 0, w, h).data;
    var n = d.length / 4, sum = 0, i, r, g, bl, lum;
    var lums = new Float32Array(n), sats = 0;
    for (i = 0; i < d.length; i += 4) {
      r = d[i]; g = d[i + 1]; bl = d[i + 2];
      lum = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      lums[i / 4] = lum; sum += lum;
      var mx = Math.max(r, g, bl);
      sats += mx ? (mx - Math.min(r, g, bl)) / mx : 0;
    }
    var mean = sum / n, sq = 0;
    for (i = 0; i < n; i++) sq += (lums[i] - mean) * (lums[i] - mean);
    var std = Math.sqrt(sq / n);
    var avgSat = sats / n;
    enhPreview = {
      brightness: clamp(Math.round(100 * 124 / Math.max(mean, 1)), 85, 120),
      contrast: clamp(Math.round(100 * 55 / Math.max(std, 1)), 90, 125),
      saturation: avgSat < 0.22 ? 125 : (avgSat < 0.35 ? 112 : 102),
      sharpness: 30
    };
    syncEnhControls();
    enhEditing = true;
    paintEnhTarget();
    setStatus('Auto settings filled in — press Apply to bake them into the picture.');
  }).catch(function () {
    setStatus('Auto enhance could not read that picture.');
  });
});

/* Hold to see original: press and hold, release to go back. */
$('enh-hold').addEventListener('pointerdown', function (ev) {
  ev.preventDefault();
  enhHoldOriginal = true;
  paintEnhTarget();
});
['pointerup', 'pointerleave', 'pointercancel'].forEach(function (type) {
  $('enh-hold').addEventListener(type, function () {
    if (enhHoldOriginal) { enhHoldOriginal = false; paintEnhTarget(); }
  });
});

/* ---------------- Page background, guides, view & zoom ---------------- */

$('page-bg').addEventListener('input', function () {
  currentPage().bg = this.value;
  var surf = surfaceFor(currentPageIndex);
  if (surf) surf.style.background = this.value;
});

$('btn-guides').addEventListener('click', function () {
  guidesOn = !guidesOn;
  this.textContent = guidesOn ? 'Guides: On' : 'Guides: Off';
  this.classList.toggle('toggled', guidesOn);
  renderPage();
});

/* ---------------- Book view: toggle + spread navigation ---------------- */

function setViewMode(mode) {
  if (viewMode === mode) return;
  viewMode = mode;
  $('view-single').classList.toggle('toggled', mode === 'single');
  $('view-book').classList.toggle('toggled', mode === 'book');
  renderPage();
}

$('view-single').addEventListener('click', function () { setViewMode('single'); });
$('view-book').addEventListener('click', function () { setViewMode('book'); });

function updateSpreadNav() {
  var prev = $('spread-prev'), next = $('spread-next'), label = $('spread-label');
  if (viewMode !== 'book') {
    prev.disabled = true;
    next.disabled = true;
    label.textContent = '';
    return;
  }
  var idxs = spreadOf(currentPageIndex);
  var first = idxs[0], last = idxs[idxs.length - 1];
  if (idxs.length === 1) {
    label.textContent = (first === 0 ? 'Cover' : 'Page ' + (first + 1)) + ' of ' + issue.pages.length;
  } else {
    label.textContent = 'Pages ' + (first + 1) + '–' + (last + 1) + ' of ' + issue.pages.length;
  }
  prev.disabled = first <= 0;
  next.disabled = last >= issue.pages.length - 1;
}

$('spread-prev').addEventListener('click', function () {
  var idxs = spreadOf(currentPageIndex);
  if (idxs[0] <= 0) return;
  currentPageIndex = spreadOf(idxs[0] - 1)[0];
  selectedId = null;
  renderPage();
});
$('spread-next').addEventListener('click', function () {
  var idxs = spreadOf(currentPageIndex);
  var last = idxs[idxs.length - 1];
  if (last >= issue.pages.length - 1) return;
  currentPageIndex = last + 1;
  selectedId = null;
  renderPage();
});

$('zoom-in').addEventListener('click', function () { zoom = Math.min(2, +(zoom + 0.1).toFixed(2)); applyZoom(); });
$('zoom-out').addEventListener('click', function () { zoom = Math.max(0.3, +(zoom - 0.1).toFixed(2)); applyZoom(); });
$('zoom-fit').addEventListener('click', function () {
  var wrap = $('canvas-wrap');
  var avail = wrap.clientWidth - 70;
  zoom = Math.max(0.3, Math.min(1.5, +(avail / stageWidth()).toFixed(2)));
  applyZoom();
});

/* ---------------- Page list ---------------- */

function renderPageList() {
  var list = $('page-list');
  list.innerHTML = '';
  issue.pages.forEach(function (page, i) {
    var item = document.createElement('div');
    item.className = 'page-item' + (i === currentPageIndex ? ' current' : '');

    var name = document.createElement('div');
    name.className = 'pname';
    name.textContent = 'Page ' + (i + 1);
    item.appendChild(name);

    var row = document.createElement('div');
    row.className = 'prow';
    row.appendChild(pageBtn('↑', 'Move page up', function () { movePage(i, -1); }));
    row.appendChild(pageBtn('↓', 'Move page down', function () { movePage(i, 1); }));
    row.appendChild(pageBtn('Copy', 'Duplicate page', function () { duplicatePage(i); }));
    row.appendChild(pageBtn('✕', 'Delete page', function () { deletePage(i); }));
    item.appendChild(row);

    item.addEventListener('click', function () {
      currentPageIndex = i;
      selectedId = null;
      renderPage();
    });
    list.appendChild(item);
  });
}

function pageBtn(label, title, fn) {
  var b = document.createElement('button');
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', function (ev) { ev.stopPropagation(); fn(); });
  return b;
}

function movePage(i, dir) {
  var j = i + dir;
  if (j < 0 || j >= issue.pages.length) return;
  var tmp = issue.pages[i]; issue.pages[i] = issue.pages[j]; issue.pages[j] = tmp;
  if (currentPageIndex === i) currentPageIndex = j;
  else if (currentPageIndex === j) currentPageIndex = i;
  renderPage();
}

function duplicatePage(i) {
  var copy = JSON.parse(JSON.stringify(issue.pages[i]));
  copy.id = uid();
  copy.elements.forEach(function (el) { el.id = uid(); });
  issue.pages.splice(i + 1, 0, copy);
  currentPageIndex = i + 1;
  selectedId = null;
  renderPage();
  setStatus('Page duplicated.');
}

function deletePage(i) {
  if (issue.pages.length <= 1) { setStatus('An issue needs at least one page.'); return; }
  if (!confirm('Delete page ' + (i + 1) + '?')) return;
  issue.pages.splice(i, 1);
  /* Keep the same page current: deleting a page before it shifts it down
     one slot; deleting the current page (or the tail) clamps into range. */
  if (i < currentPageIndex) currentPageIndex--;
  else if (currentPageIndex >= issue.pages.length) currentPageIndex = issue.pages.length - 1;
  selectedId = null;
  renderPage();
}

$('btn-add-page').addEventListener('click', function () {
  issue.pages.push(newPage());
  currentPageIndex = issue.pages.length - 1;
  selectedId = null;
  renderPage();
});

/* ---------------- Save / open (localStorage + JSON file) ---------------- */

function savedIndex() {
  try { return JSON.parse(localStorage.getItem(LS_INDEX) || '[]'); }
  catch (e) { return []; }
}

function refreshSavedList() {
  var sel = $('saved-list');
  sel.innerHTML = '';
  var names = savedIndex();
  if (!names.length) {
    var opt = document.createElement('option');
    opt.textContent = '(no saved issues)';
    opt.value = '';
    sel.appendChild(opt);
    return;
  }
  names.forEach(function (n) {
    var opt = document.createElement('option');
    opt.value = n; opt.textContent = n;
    sel.appendChild(opt);
  });
}

function snapshot() {
  issue.name = $('issue-name').value.trim() || 'Untitled Issue';
  return JSON.stringify(issue);
}

$('btn-save').addEventListener('click', function () {
  var data = snapshot();
  try {
    /* Write the issue itself first, then the index — and keep every
       storage write inside the try, so a full browser storage reports a
       clean failure instead of throwing or leaving the saved list
       pointing at an issue that was never stored. */
    localStorage.setItem(LS_PREFIX + issue.name, data);
    var names = savedIndex();
    if (names.indexOf(issue.name) < 0) {
      names.push(issue.name);
      localStorage.setItem(LS_INDEX, JSON.stringify(names));
    }
    refreshSavedList();
    $('saved-list').value = issue.name;
    setStatus('Saved "' + issue.name + '" in this browser.');
  } catch (e) {
    setStatus('Save failed — the issue may be too large for browser storage. Download it as a file instead.');
  }
});

function loadIssueData(data) {
  if (!data || !Array.isArray(data.pages) || !data.pages.length) {
    setStatus('That file does not look like a saved issue.');
    return;
  }
  /* Normalise as issues are loaded: older files (and hand-edited ones)
     may have pages with no background or no element list. Fill the gaps
     instead of letting the editor die on a missing piece. */
  data.pages.forEach(function (p) {
    if (!p || typeof p !== 'object') return;
    if (!Array.isArray(p.elements)) p.elements = [];
    if (!p.bg) p.bg = '#ffffff';
    if (!p.id) p.id = uid();
  });
  issue = data;
  $('issue-name').value = issue.name || 'Untitled Issue';
  currentPageIndex = 0;
  selectedId = null;
  enhForId = null;
  renderPage();
  setStatus('Opened "' + (issue.name || 'issue') + '".');
}

$('btn-load').addEventListener('click', function () {
  var name = $('saved-list').value;
  if (!name) return;
  var raw = localStorage.getItem(LS_PREFIX + name);
  if (!raw) { setStatus('Saved issue not found.'); return; }
  try { loadIssueData(JSON.parse(raw)); } catch (e) { setStatus('Saved issue is damaged and cannot open.'); }
});

$('btn-delete-saved').addEventListener('click', function () {
  var name = $('saved-list').value;
  if (!name) return;
  if (!confirm('Delete the saved issue "' + name + '" from this browser?')) return;
  localStorage.removeItem(LS_PREFIX + name);
  var names = savedIndex().filter(function (n) { return n !== name; });
  localStorage.setItem(LS_INDEX, JSON.stringify(names));
  refreshSavedList();
  setStatus('Deleted saved issue "' + name + '".');
});

$('btn-download').addEventListener('click', function () {
  var blob = new Blob([snapshot()], { type: 'application/json' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (issue.name || 'issue').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') + '.json';
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
});

$('btn-upload').addEventListener('click', function () { $('json-input').click(); });
$('json-input').addEventListener('change', function () {
  var file = this.files[0];
  this.value = '';
  if (!file) return;
  var reader = new FileReader();
  reader.onload = function () {
    try { loadIssueData(JSON.parse(reader.result)); }
    catch (e) { setStatus('That file could not be read as an issue.'); }
  };
  reader.readAsText(file);
});

/* ---------------- Output pages (PDF export + Preview) ----------------
   One builder serves all three outputs so what previews is what prints:
     mode 'plain'   -> trim-size page, exactly the finished magazine page
     mode 'bleed'   -> 8.75 x 11.25 in sheet, artwork offset by the bleed,
                       crop marks at the trim corners
     mode 'preview' -> trim-size page for the screen; video boxes hold the
                       live player (the digital edition) instead of the
                       labeled print frame */

function buildOutputEl(el, forPrint) {
  var n = document.createElement('div');
  n.className = 'print-el';
  n.style.width = el.w + 'px';
  n.style.height = el.h + 'px';
  if (el.type === 'text' || el.type === 'headline') {
    var t = document.createElement('div');
    t.className = 'print-text';
    t.style.width = '100%'; t.style.height = '100%';
    t.textContent = el.text;
    applyTextStyle(t, el);
    n.appendChild(t);
  } else if (el.type === 'image') {
    if (el.src) {
      var img = document.createElement('img');
      img.className = 'print-img';
      img.src = el.src;   // the enhanced picture, once enhancement is applied
      n.appendChild(img);
    }
  } else if (el.type === 'video') {
    if (forPrint) {
      var frame = document.createElement('div');
      frame.className = 'print-video';
      var title = document.createElement('div');
      title.className = 'pv-title';
      title.textContent = '▶ VIDEO — watch online';
      var link = document.createElement('div');
      link.className = 'pv-url';
      link.textContent = el.url || '';
      frame.appendChild(title);
      frame.appendChild(link);
      n.appendChild(frame);
    } else {
      var player = document.createElement('iframe');
      player.src = el.embedUrl || '';
      player.setAttribute('allowfullscreen', '');
      player.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
      n.appendChild(player);
    }
  }
  return n;
}

function buildOutputPage(page, mode) {
  var p = document.createElement('div');
  p.className = mode === 'bleed' ? 'print-page-bleed'
              : mode === 'preview' ? 'preview-page' : 'print-page';
  p.style.background = page.bg || '#ffffff';   // bg covers the bleed too
  var off = mode === 'bleed' ? BLEED : 0;
  page.elements.forEach(function (el) {
    var n = buildOutputEl(el, mode !== 'preview');
    n.style.left = (el.x + off) + 'px';
    n.style.top = (el.y + off) + 'px';
    p.appendChild(n);
  });
  if (mode === 'bleed') addCropMarks(p);
  return p;
}

/* Thin black crop marks at the four trim corners of a bleed sheet.
   Sheet coordinates: the trim corners sit BLEED px in from each edge.
   Marks sit just outside the trim line, in the bleed area. */
function addCropMarks(sheet) {
  var GAP = 3, LEN = 9;
  var corners = [
    { x: BLEED,          y: BLEED,          sx: -1, sy: -1 },
    { x: FULL_W - BLEED,  y: BLEED,          sx: 1,  sy: -1 },
    { x: BLEED,          y: FULL_H - BLEED,  sx: -1, sy: 1 },
    { x: FULL_W - BLEED,  y: FULL_H - BLEED,  sx: 1,  sy: 1 }
  ];
  corners.forEach(function (c) {
    var hLine = document.createElement('div');
    hLine.className = 'crop-mark';
    hLine.style.width = LEN + 'px';
    hLine.style.height = '1px';
    hLine.style.top = c.y + 'px';
    hLine.style.left = (c.sx < 0 ? c.x - GAP - LEN : c.x + GAP) + 'px';
    sheet.appendChild(hLine);
    var vLine = document.createElement('div');
    vLine.className = 'crop-mark';
    vLine.style.width = '1px';
    vLine.style.height = LEN + 'px';
    vLine.style.left = c.x + 'px';
    vLine.style.top = (c.sy < 0 ? c.y - GAP - LEN : c.y + GAP) + 'px';
    sheet.appendChild(vLine);
  });
}

function buildPrintRoot() {
  var root = $('print-root');
  root.innerHTML = '';
  issue.pages.forEach(function (page) {
    root.appendChild(buildOutputPage(page, printMode));
  });
}

window.addEventListener('beforeprint', buildPrintRoot);
window.addEventListener('afterprint', function () {
  $('print-root').innerHTML = '';
  printMode = 'plain';
});

$('btn-export').addEventListener('click', function () {
  printMode = 'plain';
  buildPrintRoot();
  window.print();   // in the print dialog, "Save as PDF" gives the PDF file
});

$('btn-export-bleed').addEventListener('click', function () {
  printMode = 'bleed';
  buildPrintRoot();
  setStatus('Bleed export: sheets come out at 8.75 x 11.25 in with crop marks — choose "Save as PDF".');
  window.print();
});

/* ---------------- Full-screen preview ---------------- */

var previewOpen = false;
var previewIndex = 0;
var previewZoomMode = 'fit';   // 'fit' or a number: 0.5 / 1 / 1.5

function openPreview() {
  previewIndex = currentPageIndex;
  previewOpen = true;
  $('preview-root').classList.add('open');
  renderPreview();
}

function closePreview() {
  previewOpen = false;
  $('preview-root').classList.remove('open');
  $('preview-scaler').innerHTML = '';
}

function renderPreview() {
  var scaler = $('preview-scaler');
  scaler.innerHTML = '';
  scaler.appendChild(buildOutputPage(issue.pages[previewIndex], 'preview'));
  $('pv-counter').textContent = 'Page ' + (previewIndex + 1) + ' of ' + issue.pages.length;
  $('pv-prev').disabled = previewIndex <= 0;
  $('pv-next').disabled = previewIndex >= issue.pages.length - 1;
  applyPreviewZoom();
}

function applyPreviewZoom() {
  var scaler = $('preview-scaler');
  var node = scaler.firstChild;
  if (!node) return;
  var z;
  if (previewZoomMode === 'fit') {
    var sc = $('preview-scroll');
    z = clamp(Math.min((sc.clientWidth - 48) / PAGE_W, (sc.clientHeight - 48) / PAGE_H), 0.2, 1.5);
  } else {
    z = parseFloat(previewZoomMode);
  }
  node.style.transform = 'scale(' + z + ')';
  scaler.style.width = (PAGE_W * z) + 'px';
  scaler.style.height = (PAGE_H * z) + 'px';
}

$('btn-preview').addEventListener('click', openPreview);
$('pv-exit').addEventListener('click', closePreview);
$('pv-prev').addEventListener('click', function () {
  if (previewIndex > 0) { previewIndex--; renderPreview(); }
});
$('pv-next').addEventListener('click', function () {
  if (previewIndex < issue.pages.length - 1) { previewIndex++; renderPreview(); }
});
document.querySelectorAll('[data-pvz]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    previewZoomMode = btn.dataset.pvz === 'fit' ? 'fit' : btn.dataset.pvz;
    applyPreviewZoom();
  });
});
window.addEventListener('resize', function () { if (previewOpen) applyPreviewZoom(); });

/* ---------------- Start ---------------- */

$('issue-name').addEventListener('change', function () { issue.name = this.value; });
refreshSavedList();
applyZoom();
renderPage();
