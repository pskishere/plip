(function __plipCollectSnapshot(options) {
  var opts = options || {};
  var MAX_HTML = typeof opts.maxHtml === 'number' ? opts.maxHtml : 1800000;
  var includeSelection = opts.includeSelection !== false;

  var VOID_TAGS = {
    area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1,
    input: 1, link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1
  };
  var SKIP_TAGS = {
    style: 1, template: 1, applet: 1, object: 1, embed: 1
  };
  var PRESERVE_ATTRS = {
    id: 1, 'class': 1, role: 1, lang: 1, dir: 1, title: 1, alt: 1,
    href: 1, src: 1, srcset: 1, poster: 1, type: 1, rel: 1, name: 1,
    property: 1, content: 1, charset: 1, 'http-equiv': 1, datetime: 1,
    colspan: 1, rowspan: 1, headers: 1, scope: 1, start: 1, reversed: 1,
    width: 1, height: 1, 'aria-label': 1, 'aria-labelledby': 1, 'aria-hidden': 1,
    itemprop: 1, itemscope: 1, itemtype: 1,
    'epub:type': 1, 'data-testid': 1, 'data-offset-key': 1, 'data-slot': 1,
    'data-block': 1, 'data-lang': 1, 'data-language': 1, 'data-latex': 1,
    'data-tex': 1, 'data-mathml': 1, 'data-callout': 1, 'data-src': 1,
    'data-actualsrc': 1, 'data-original': 1, 'data-lazy-src': 1, 'data-srcset': 1,
    'data-xml-rid': 1, 'data-footnote-ref': 1, 'data-footnote-backref': 1
  };

  var metrics = {
    textChars: 0,
    shadowRootsFlattened: 0,
    iframesFlattened: 0,
    hiddenNodesMarked: 0,
    fixedOverlaysMarked: 0,
    imagesHydrated: 0,
    viewportWidth: window.innerWidth || 0
  };

  function escText(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function escAttr(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function isHttpUrl(u) {
    return typeof u === 'string' && /^https?:\/\//i.test(u.trim());
  }

  function resolveUrl(raw) {
    if (!raw) return '';
    var trimmed = String(raw).trim();
    if (!trimmed || trimmed.indexOf('data:') === 0 || trimmed.indexOf('blob:') === 0 || trimmed.indexOf('javascript:') === 0) {
      return '';
    }
    try {
      var resolved = new URL(trimmed, location.href).href;
      return isHttpUrl(resolved) ? resolved : '';
    } catch (_) {
      return '';
    }
  }

  function bestFromSrcset(srcset) {
    if (!srcset) return '';
    var bestUrl = '';
    var bestWidth = -1;
    var parts = String(srcset).split(',');
    for (var i = 0; i < parts.length; i++) {
      var bits = parts[i].trim().split(/\s+/);
      var url = bits[0] || '';
      var desc = bits[1] || '';
      var w = 0;
      if (/^\d+w$/i.test(desc)) w = parseInt(desc, 10) || 0;
      else if (/^[\d.]+x$/i.test(desc)) w = Math.round((parseFloat(desc) || 1) * 1000);
      if (url && w >= bestWidth) {
        bestWidth = w;
        bestUrl = url;
      }
    }
    return resolveUrl(bestUrl);
  }

  function resolveBestImageSrc(img) {
    var candidates = [
      img.currentSrc,
      img.getAttribute('data-actualsrc'),
      img.getAttribute('data-hi-res-src'),
      img.getAttribute('data-original'),
      img.getAttribute('data-src'),
      img.getAttribute('data-lazy-src'),
      img.getAttribute('data-echo'),
      img.getAttribute('data-url'),
      bestFromSrcset(img.getAttribute('data-srcset') || img.getAttribute('srcset')),
      img.getAttribute('src')
    ];
    for (var i = 0; i < candidates.length; i++) {
      var resolved = resolveUrl(candidates[i]);
      if (resolved) return resolved;
    }
    return '';
  }

  function isProtectedContentContainer(el, tag) {
    if (tag === 'math') return true;
    var id = (el.id || '').toLowerCase();
    if (id === 'js_content') return true;
    var testId = el.getAttribute ? (el.getAttribute('data-testid') || '') : '';
    if (testId === 'twitterArticleReadView' || testId === 'twitterArticleRichTextView' || testId === 'tweet') {
      return true;
    }
    var cls = typeof el.className === 'string' ? el.className : '';
    if (cls && /(katex-mathml|mjx-assistive-mml|ztext-math|MathJax|\bx-article-body\b)/i.test(cls)) return true;
    if (el.hasAttribute && (el.hasAttribute('data-latex') || el.hasAttribute('data-tex') || el.hasAttribute('data-mathml'))) {
      return true;
    }
    try {
      if (el.querySelector && el.querySelector('math, .katex-mathml, mjx-assistive-mml, [data-latex], [data-tex], [data-testid="twitterArticleRichTextView"], .x-article-body')) {
        return true;
      }
    } catch (_) {}
    return false;
  }

  function inspectLayout(el, tag) {
    var result = { hidden: false, fixed: false, width: 0, height: 0 };
    if (tag === 'html' || tag === 'head' || tag === 'body' || tag === 'meta' || tag === 'link' || tag === 'title') {
      return result;
    }
    try {
      var cs = window.getComputedStyle(el);
      if (!cs) return result;
      var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (rect) {
        result.width = Math.round(rect.width || 0);
        result.height = Math.round(rect.height || 0);
      }
      var protectedNode = isProtectedContentContainer(el, tag);
      if (!protectedNode) {
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
          result.hidden = true;
        } else if (parseFloat(cs.opacity) === 0 && tag !== 'img') {
          result.hidden = true;
        } else if (
          rect &&
          rect.width <= 1 &&
          rect.height <= 1 &&
          (cs.overflow === 'hidden' || cs.clip !== 'auto' || (cs.clipPath && cs.clipPath !== 'none'))
        ) {
          result.hidden = true;
        }
      }
      if (!result.hidden && (cs.position === 'fixed' || cs.position === 'sticky')) {
        var vw = window.innerWidth || 1280;
        var vh = window.innerHeight || 800;
        var isMainScrollShell = rect && rect.width >= vw * 0.6 && rect.height >= vh * 0.72;
        if (!isMainScrollShell) {
          result.fixed = true;
        }
      }
    } catch (_) {}
    return result;
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    try {
      if (el.id && /^[A-Za-z_][\w-]*$/.test(el.id)) {
        return '#' + el.id;
      }
      var parts = [];
      var cur = el;
      var depth = 0;
      while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 6) {
        var tag = cur.tagName.toLowerCase();
        if (cur.id && /^[A-Za-z_][\w-]*$/.test(cur.id)) {
          parts.unshift('#' + cur.id);
          break;
        }
        var idx = 1;
        var sib = cur.previousElementSibling;
        while (sib) {
          if (sib.tagName === cur.tagName) idx += 1;
          sib = sib.previousElementSibling;
        }
        parts.unshift(tag + ':nth-of-type(' + idx + ')');
        cur = cur.parentElement;
        depth += 1;
      }
      return parts.join(' > ');
    } catch (_) {
      return '';
    }
  }

  var pickedEl = null;
  try {
    if (opts.pickedSelector) {
      pickedEl = document.querySelector(opts.pickedSelector);
    } else if (window.__plipPickedElement && window.__plipPickedElement.isConnected) {
      pickedEl = window.__plipPickedElement;
    }
  } catch (_) {}

  var out = [];
  var totalLen = 0;
  var truncated = false;

  function pushStr(s) {
    if (truncated || !s) return;
    if (totalLen + s.length > MAX_HTML) {
      truncated = true;
      return;
    }
    out.push(s);
    totalLen += s.length;
  }

  function serializeChildren(parentNode, inHead, depth) {
    var children = parentNode.childNodes;
    for (var i = 0; i < children.length && !truncated; i++) {
      serializeNode(children[i], inHead, depth + 1);
    }
  }

  function serializeNode(node, inHead, depth) {
    if (truncated || !node || depth > 128) return;
    var nt = node.nodeType;
    if (nt === 3) {
      var val = node.nodeValue || '';
      if (!val) return;
      if (!inHead) metrics.textChars += val.trim().length;
      pushStr(escText(val));
      return;
    }
    if (nt !== 1) return;

    var tag = (node.tagName || '').toLowerCase();
    if (!tag || SKIP_TAGS[tag]) return;

    // Skip overlay UI injected by Plip's own element picker.
    if (node.getAttribute && node.getAttribute('data-plip-ui') === '1') return;

    if (tag === 'script') {
      var stype = (node.getAttribute('type') || '').toLowerCase().trim();
      if (stype === 'application/ld+json' || stype.indexOf('math/tex') === 0) {
        var scriptText = (node.textContent || '').trim();
        if (scriptText && scriptText.length < 180000) {
          pushStr('<script type="' + escAttr(stype) + '">' + scriptText.replace(/<\/script/gi, '<\\/script') + '</script>');
        }
      }
      return;
    }

    if (tag === 'link') {
      if (!inHead) return;
      var rel = (node.getAttribute('rel') || '').toLowerCase();
      if (!/\b(canonical|next|prev|icon|shortcut)\b/.test(rel)) return;
    }

    if (tag === 'noscript') {
      var rawNs = node.textContent || '';
      if (/<img\b/i.test(rawNs) && rawNs.length < 24000) {
        pushStr('<div data-plip-noscript="1">' + rawNs + '</div>');
      }
      return;
    }

    if (tag === 'svg') {
      if (node.classList && (node.classList.contains('katex') || node.closest && node.closest('.MathJax, mjx-container'))) {
        // MathJax/KaTeX visual SVG is redundant when MathML/LaTeX is preserved.
        return;
      }
      var svgRect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
      if (!svgRect || (svgRect.width < 120 && svgRect.height < 120)) return;
      return;
    }

    if (tag === 'iframe') {
      try {
        var iframeDoc = node.contentDocument;
        if (iframeDoc && iframeDoc.body && (iframeDoc.body.textContent || '').trim().length > 60) {
          metrics.iframesFlattened += 1;
          pushStr('<div data-plip-iframe="1">');
          serializeChildren(iframeDoc.body, false, depth + 1);
          pushStr('</div>');
        }
      } catch (_) {}
      return;
    }

    var layout = inHead ? { hidden: false, fixed: false, width: 0, height: 0 } : inspectLayout(node, tag);

    // Drop invisible non-protected subtrees completely when display:none (massive size + noise savings).
    if (!inHead && layout.hidden && node !== pickedEl) {
      metrics.hiddenNodesMarked += 1;
      return;
    }

    var attrStr = '';
    var attrs = node.attributes;
    var hasWidth = false;
    var hasHeight = false;
    var emittedSrc = false;

    if (attrs) {
      for (var i = 0; i < attrs.length; i++) {
        var aName = attrs[i].name.toLowerCase();
        if (aName === 'style' && tag === 'span') {
          var sVal = attrs[i].value || '';
          if (/font-weight\s*:\s*(?:bold|[6-9]00)\b/i.test(sVal)) {
            attrStr += ' style="font-weight: bold"';
          }
          continue;
        }
        if (!PRESERVE_ATTRS[aName]) continue;
        var aVal = attrs[i].value || '';
        if (tag === 'img' && aName === 'src') {
          var bestSrc = resolveBestImageSrc(node);
          if (bestSrc) {
            if (bestSrc !== aVal) metrics.imagesHydrated += 1;
            aVal = bestSrc;
            emittedSrc = true;
          }
        }
        if (aName === 'width') hasWidth = true;
        if (aName === 'height') hasHeight = true;
        attrStr += ' ' + aName + '="' + escAttr(aVal) + '"';
      }
    }

    if (tag === 'img') {
      if (!emittedSrc) {
        var resolvedImg = resolveBestImageSrc(node);
        if (resolvedImg) {
          metrics.imagesHydrated += 1;
          attrStr += ' src="' + escAttr(resolvedImg) + '"';
        }
      }
      var nw = node.naturalWidth || layout.width || 0;
      var nh = node.naturalHeight || layout.height || 0;
      if (nw > 0 && nh > 0) {
        attrStr += ' data-plip-w="' + nw + '" data-plip-h="' + nh + '"';
        if (!hasWidth) attrStr += ' width="' + nw + '"';
        if (!hasHeight) attrStr += ' height="' + nh + '"';
      }
    }

    if (!inHead && layout.fixed && node !== pickedEl) {
      metrics.fixedOverlaysMarked += 1;
      attrStr += ' data-plip-fixed="1"';
    }
    if (pickedEl && node === pickedEl) {
      attrStr += ' data-plip-picked="1"';
    }

    if (VOID_TAGS[tag]) {
      pushStr('<' + tag + attrStr + '>');
      return;
    }

    pushStr('<' + tag + attrStr + '>');

    var nextInHead = inHead || tag === 'head';
    if (tag === 'slot' && typeof node.assignedNodes === 'function') {
      var assigned = node.assignedNodes({ flatten: true });
      if (assigned && assigned.length > 0) {
        for (var s = 0; s < assigned.length && !truncated; s++) {
          serializeNode(assigned[s], nextInHead, depth + 1);
        }
      } else {
        serializeChildren(node, nextInHead, depth);
      }
    } else if (node.shadowRoot) {
      metrics.shadowRootsFlattened += 1;
      serializeChildren(node.shadowRoot, nextInHead, depth);
    } else {
      serializeChildren(node, nextInHead, depth);
    }

    pushStr('</' + tag + '>');
  }

  function findPaginationLinks() {
    var nextUrl = '';
    var prevUrl = '';
    try {
      var linkNext = document.querySelector('link[rel="next"], a[rel="next"]');
      if (linkNext) nextUrl = resolveUrl(linkNext.getAttribute('href'));
      var linkPrev = document.querySelector('link[rel="prev"], a[rel="prev"]');
      if (linkPrev) prevUrl = resolveUrl(linkPrev.getAttribute('href'));

      if (!nextUrl || !prevUrl) {
        var anchors = document.querySelectorAll('a[href]');
        var nextRe = /^(下一章|下一页|下页|下一篇|后一篇|next\s*chapter|next\s*page|next\s*post|next\s*→|→\s*next)$/i;
        var prevRe = /^(上一章|上一页|上页|上一篇|前一篇|prev(?:ious)?\s*chapter|prev(?:ious)?\s*page|←\s*prev)$/i;
        for (var i = 0; i < anchors.length; i++) {
          var a = anchors[i];
          var txt = (a.textContent || '').replace(/\s+/g, ' ').trim();
          if (!txt || txt.length > 36) continue;
          if (!nextUrl && nextRe.test(txt)) {
            nextUrl = resolveUrl(a.getAttribute('href'));
          } else if (!prevUrl && prevRe.test(txt)) {
            prevUrl = resolveUrl(a.getAttribute('href'));
          }
          if (nextUrl && prevUrl) break;
        }
      }
    } catch (_) {}
    return {
      nextUrl: nextUrl || undefined,
      prevUrl: prevUrl || undefined
    };
  }

  function collectSelectionHtml() {
    if (!includeSelection) return undefined;
    try {
      var sel = window.getSelection && window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return undefined;
      var text = (sel.toString() || '').trim();
      if (text.length < 20) return undefined;
      var container = document.createElement('div');
      for (var i = 0; i < sel.rangeCount; i++) {
        container.appendChild(sel.getRangeAt(i).cloneContents());
      }
      var html = container.innerHTML;
      return html && html.trim().length > 0 ? html.slice(0, 400000) : undefined;
    } catch (_) {
      return undefined;
    }
  }

  try {
    if (document.documentElement) {
      pushStr('<!doctype html>');
      serializeNode(document.documentElement, false, 0);
    }
    var canonicalEl = document.querySelector('link[rel="canonical"]');
    var canonicalUrl = canonicalEl ? resolveUrl(canonicalEl.getAttribute('href')) : '';
    var pagination = findPaginationLinks();
    var payload = {
      url: location.href,
      canonicalUrl: canonicalUrl || undefined,
      title: document.title || '',
      lang: (document.documentElement && document.documentElement.lang) || undefined,
      html: out.join(''),
      selectedHtml: collectSelectionHtml(),
      pickedSelector: pickedEl ? buildSelector(pickedEl) : (opts.pickedSelector || undefined),
      pagination: (pagination.nextUrl || pagination.prevUrl) ? pagination : undefined,
      metrics: metrics
    };
    return JSON.stringify(payload);
  } catch (err) {
    return 'ERR:' + String(err && err.message ? err.message : err);
  }
})
