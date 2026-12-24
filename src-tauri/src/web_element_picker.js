(function __plipElementPicker(enable) {
  var STATE_KEY = '__plipPickerState';
  var state = window[STATE_KEY];

  function teardown() {
    if (!state) return;
    try {
      document.removeEventListener('mousemove', state.onMove, true);
      document.removeEventListener('click', state.onClick, true);
      document.removeEventListener('keydown', state.onKeyDown, true);
      window.removeEventListener('scroll', state.onScroll, true);
      if (state.box && state.box.parentNode) state.box.parentNode.removeChild(state.box);
      if (state.badge && state.badge.parentNode) state.badge.parentNode.removeChild(state.badge);
    } catch (_) {}
    window[STATE_KEY] = null;
  }

  if (!enable) {
    teardown();
    window.__plipPickedElement = null;
    return JSON.stringify({ active: false });
  }

  teardown();

  var box = document.createElement('div');
  box.setAttribute('data-plip-ui', '1');
  box.style.cssText = [
    'position:fixed',
    'pointer-events:none',
    'z-index:2147483646',
    'border:2px solid #2563eb',
    'background:rgba(37,99,235,0.12)',
    'border-radius:6px',
    'box-sizing:border-box',
    'transition:all 70ms ease-out',
    'display:none'
  ].join(';');

  var badge = document.createElement('div');
  badge.setAttribute('data-plip-ui', '1');
  badge.style.cssText = [
    'position:fixed',
    'pointer-events:none',
    'z-index:2147483647',
    'padding:4px 9px',
    'border-radius:999px',
    'background:#1d4ed8',
    'color:#ffffff',
    'font:600 11px/1.3 -apple-system,BlinkMacSystemFont,sans-serif',
    'box-shadow:0 4px 12px rgba(0,0,0,0.22)',
    'white-space:nowrap',
    'display:none'
  ].join(';');

  document.documentElement.appendChild(box);
  document.documentElement.appendChild(badge);

  var currentTarget = null;

  function findMeaningfulTarget(raw) {
    var el = raw && raw.nodeType === 1 ? raw : (raw && raw.parentElement);
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.getAttribute && el.getAttribute('data-plip-ui') === '1') return null;
      var tag = el.tagName.toLowerCase();
      var textLen = (el.innerText || el.textContent || '').trim().length;
      if (
        tag === 'article' || tag === 'main' || tag === 'section' ||
        (tag === 'div' && textLen >= 80) ||
        textLen >= 120
      ) {
        return el;
      }
      el = el.parentElement;
    }
    return raw && raw.nodeType === 1 ? raw : null;
  }

  function paint(el) {
    if (!el || !el.getBoundingClientRect) {
      box.style.display = 'none';
      badge.style.display = 'none';
      return;
    }
    var r = el.getBoundingClientRect();
    if (r.width < 12 || r.height < 12) return;
    box.style.display = 'block';
    box.style.left = Math.max(0, r.left) + 'px';
    box.style.top = Math.max(0, r.top) + 'px';
    box.style.width = Math.min(window.innerWidth, r.width) + 'px';
    box.style.height = Math.min(window.innerHeight, r.height) + 'px';

    var tag = el.tagName.toLowerCase();
    var idPart = el.id ? ('#' + el.id) : '';
    var chars = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().length;
    badge.textContent = '<' + tag + idPart + '> · ' + chars + ' chars · Click to select';
    badge.style.display = 'block';
    badge.style.left = Math.max(8, Math.min(window.innerWidth - 220, r.left + 6)) + 'px';
    badge.style.top = Math.max(8, r.top > 34 ? r.top - 30 : r.top + 8) + 'px';
  }

  function onMove(ev) {
    var target = findMeaningfulTarget(ev.target);
    if (!target || target === currentTarget) return;
    currentTarget = target;
    paint(target);
  }

  function onScroll() {
    if (currentTarget) paint(currentTarget);
  }

  function onClick(ev) {
    var target = findMeaningfulTarget(ev.target) || currentTarget;
    if (!target) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    window.__plipPickedElement = target;
    window.__plipPickedAt = Date.now();
    box.style.borderColor = '#16a34a';
    box.style.background = 'rgba(22,163,74,0.16)';
    badge.style.background = '#15803d';
    badge.textContent = 'Selected · Ready to parse';
    setTimeout(function () {
      teardown();
    }, 350);
  }

  function onKeyDown(ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      teardown();
    }
  }

  state = {
    box: box,
    badge: badge,
    onMove: onMove,
    onClick: onClick,
    onKeyDown: onKeyDown,
    onScroll: onScroll
  };
  window[STATE_KEY] = state;

  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScroll, true);

  return JSON.stringify({ active: true });
})
