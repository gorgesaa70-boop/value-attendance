// استمارات مشاريع — the in-app document editor of the web app (window.VaEditor), used by the Flutter screens through
// dart:js_interop. Loaded as a file by index.html (the enforced CSP allows no inline script); the editor itself (Jodit,
// MIT), the paginator (Paged.js, MIT) and DOMPurify are loaded from the same folder the first time they are needed.
//
//   VaEditor.ensure()                      → Promise (libraries loaded)
//   VaEditor.mount(el, json, onEvent)      → Promise<id>   json: {html, page, fields, groups, readOnly, mode}
//   VaEditor.getState(id)                  → JSON string {html, page}
//   VaEditor.setPage(id, pageJson)         → page size / margins / font of the frame
//   VaEditor.setReadOnly(id, bool), VaEditor.destroy(id), VaEditor.focus(id)
//   VaEditor.preview(el, printHtml)        → Promise<pages>  paginated preview (Paged.js) inside el
//   VaEditor.print(printHtml)              → Promise<pages>  the browser's print dialog («حفظ PDF» there)
// onEvent receives 'change' | 'save' | 'ready'.
(function () {
  'use strict';
  var cur = document.currentScript;
  var BASE = cur && cur.src ? cur.src.replace(/\/[^/]*$/, '') : 'editor';
  var loading = null;
  var editors = {};
  var seq = 0;

  function addScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { res(); };
      s.onerror = function () { rej(new Error('could not load ' + src)); };
      document.head.appendChild(s);
    });
  }
  function addCss(href) {
    return new Promise(function (res) {
      var l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = href;
      l.onload = function () { res(); };
      l.onerror = function () { res(); };
      document.head.appendChild(l);
    });
  }
  function ensure() {
    if (!loading) {
      var css = [addCss(BASE + '/vendor/jodit.fat.min.css'), addCss(BASE + '/va-editor.css')];
      // the web app's fonts (the phone's host page, va-host.js, brings its own)
      if (!window.VaHostPickImage) css.push(addCss(BASE + '/va-fonts.css'));
      loading = Promise.all(css)
        .then(function () { return addScript(BASE + '/vendor/purify.min.js'); })
        .then(function () { return addScript(BASE + '/vendor/jodit.fat.min.js'); })
        .catch(function (e) { loading = null; throw e; });
    }
    return loading;
  }

  // --------------------------------------------------------------- content in / out
  var PURIFY = { ADD_ATTR: ['contenteditable', 'data-field', 'data-if', 'data-blank', 'data-va', 'colspan', 'rowspan'],
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'a', 'svg', 'math'], ALLOW_DATA_ATTR: true };
  function purify(html) { return window.DOMPurify ? window.DOMPurify.sanitize(html || '', PURIFY) : (html || ''); }
  function lockFields(root) {
    if (!root) return;
    var xs = root.querySelectorAll('.va-field');
    for (var i = 0; i < xs.length; i++) xs[i].setAttribute('contenteditable', 'false');
  }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  var SIZES = { A4: [210, 297], A5: [148, 210], Letter: [216, 279], Legal: [216, 356] };
  function pageDims(p) {
    var wh = p.size === 'custom' ? [p.width || 210, p.height || 297] : (SIZES[p.size] || SIZES.A4);
    return p.orientation === 'landscape' ? [wh[1], wh[0]] : wh;
  }
  function applyPage(ed) {
    var p = ed.page, d = pageDims(p), m = p.margins || { top: 15, right: 20, bottom: 15, left: 20 };
    var frame = ed.frame;
    frame.style.width = d[0] + 'mm';
    frame.style.padding = m.top + 'mm ' + m.right + 'mm ' + m.bottom + 'mm ' + m.left + 'mm';
    var body = ed.part === 'body';
    frame.style.minHeight = body ? d[1] + 'mm' : '40mm';
    var w = ed.jodit && ed.jodit.editor;
    if (w) {
      w.style.fontFamily = "'" + (p.fontFamily || 'Cairo') + "', 'Cairo', Arial, sans-serif";
      w.style.fontSize = (p.fontSize || 11.5) + 'pt';
      w.style.lineHeight = String(p.lineHeight || 1.6);
      // approximate page ends (the preview is exact): a thin red line every page height
      var ph = d[1] - m.top - m.bottom;
      w.style.backgroundImage = body && ph > 20
        ? 'repeating-linear-gradient(to bottom, transparent 0, transparent calc(' + ph + 'mm - 1px), rgba(220,60,60,.45) calc(' + ph + 'mm - 1px), rgba(220,60,60,.45) ' + ph + 'mm)'
        : 'none';
      w.style.minHeight = body ? Math.max(ph, 20) + 'mm' : '20mm';
    }
  }

  function flush(ed) {
    if (!ed.jodit) return;
    var v = ed.jodit.value;
    if (ed.part === 'body') ed.html = v; else ed.page[ed.part] = v;
  }

  // --------------------------------------------------------------- toolbar additions
  function fieldMenu(ed, editor, close) {
    var box = editor.c.div('va-field-menu');
    var groups = ed.groups || [];
    groups.forEach(function (g) {
      var list = (ed.fields || []).filter(function (f) { return f.group === g.key && f.format !== 'image'; });
      if (!list.length) return;
      var h = editor.c.element('h4');
      h.textContent = g.nameAr;
      box.appendChild(h);
      list.forEach(function (f) {
        var b = editor.c.element('button');
        b.type = 'button';
        b.textContent = f.labelAr;
        var s = editor.c.element('small');
        s.textContent = f.allowed === false ? 'محتاج صلاحية بيانات العميل' : f.source;
        b.appendChild(s);
        if (f.allowed === false) b.disabled = true;
        b.setAttribute('data-key', f.key);
        b.addEventListener('mousedown', function (e) { e.preventDefault(); });
        b.addEventListener('click', function () {
          editor.s.insertHTML('<span class="va-field" data-field="' + esc(f.key) + '" contenteditable="false">' + esc(f.labelAr) + '</span>&nbsp;');
          lockFields(editor.editor);
          close();
        });
        box.appendChild(b);
      });
    });
    return box;
  }

  var LOGO = '<img data-field="developer_logo" class="va-field-img" alt="لوجو المطور" style="max-width:140px;max-height:70px" '
    + 'src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==">';
  var SIGN = '<table style="width:100%;border-collapse:collapse;margin-top:12px"><tbody>'
    + '<tr><td style="width:50%;border:1px solid #444;padding:8px;text-align:center;font-weight:bold">الطرف الأول</td>'
    + '<td style="width:50%;border:1px solid #444;padding:8px;text-align:center;font-weight:bold">الطرف الثاني</td></tr>'
    + '<tr><td class="va-signature" style="border:1px solid #444;padding:8px;height:70px;vertical-align:top">التوقيع:</td>'
    + '<td class="va-signature" style="border:1px solid #444;padding:8px;height:70px;vertical-align:top">التوقيع:</td></tr></tbody></table><p><br></p>';

  function pickImage(editor) {
    // the phone's WebView (va-host.js): the app picks the picture (gallery, ≤ 1 MB) and hands it back as a data: URL
    if (typeof window.VaHostPickImage === 'function') {
      window.VaHostPickImage(function (src) { editor.s.insertHTML('<img src="' + src + '" style="max-width:100%;width:200px" alt="">'); });
      return;
    }
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/gif,image/webp';
    input.addEventListener('change', function () {
      var f = input.files && input.files[0];
      if (!f) return;
      if (f.size > 1500000) { window.alert('الصورة أكبر من 1.5 ميجا — صغّرها الأول'); return; }
      var r = new FileReader();
      r.onload = function () { editor.s.insertHTML('<img src="' + r.result + '" style="max-width:100%;width:200px" alt="">'); };
      r.readAsDataURL(f);
    });
    input.click();
  }

  function buttons(ed) {
    var all = ['undo', 'redo', '|', 'font', 'fontsize', 'paragraph', 'lineHeight', '|', 'bold', 'italic', 'underline', 'strikethrough', 'brush', '|',
      'left', 'center', 'right', 'justify', '|', 'ul', 'ol', 'indent', 'outdent', '|', 'table', 'vaImage', 'hr', '|'];
    if (ed.mode !== 'plain') all = all.concat(['vaField', 'vaLogo', 'vaSignature']);
    return all.concat(['vaPageBreak', '|', 'eraser', 'selectall']);
  }

  function config(ed) {
    return {
      direction: 'rtl',
      language: 'ar',
      toolbarAdaptive: false,
      toolbarSticky: false,
      height: 'auto',
      minHeight: 120,
      readonly: !!ed.readOnly,
      spellcheck: false,
      statusbar: false,
      showXPathInStatusbar: false,
      askBeforePasteHTML: false,
      askBeforePasteFromWord: false,
      defaultActionOnPaste: 'insert_clear_html',
      beautifyHTML: false,
      useSearch: false,
      disablePlugins: ['speech-recognize', 'ai-assistant', 'iframe', 'file', 'video', 'media', 'link', 'print', 'preview', 'source',
        'about', 'powered-by-jodit', 'drag-and-drop-element', 'xpath', 'stat', 'fullsize', 'mobile'],
      // a picture stays a data: URI only inside this editor; the app uploads it to R2 and sends the server its reference
      // (lib/jph/pages/project_forms/editor_images.dart) — the server refuses HTML with an embedded picture
      uploader: { insertImageAsBase64URI: true },
      image: { editSrc: false, editLink: false, useImageEditor: false },
      cleanHTML: { denyTags: 'script,iframe,object,embed,link,style,a,form,input', fillEmptyParagraph: true },
      buttons: buttons(ed), buttonsMD: buttons(ed), buttonsSM: buttons(ed), buttonsXS: buttons(ed),
      controls: {
        vaField: { name: 'vaField', text: 'إدراج حقل', tooltip: 'إدراج حقل بيانات (يتملي تلقائياً من الحجز / التعاقد)',
          popup: function (editor, current, close) { return fieldMenu(ed, editor, close); } },
        vaLogo: { name: 'vaLogo', text: 'لوجو', tooltip: 'لوجو المطور (يتحط تلقائياً)',
          exec: function (editor) { editor.s.insertHTML(LOGO); } },
        vaSignature: { name: 'vaSignature', text: 'توقيعات', tooltip: 'جدول توقيعات الطرفين',
          exec: function (editor) { editor.s.insertHTML(SIGN); } },
        vaPageBreak: { name: 'vaPageBreak', text: 'فاصل صفحة', tooltip: 'ابدأ صفحة جديدة من هنا',
          exec: function (editor) { editor.s.insertHTML('<div class="jodit_page_break" style="page-break-before:always;break-before:page"></div><p><br></p>'); } },
        vaImage: { name: 'vaImage', icon: 'image', tooltip: 'صورة من الجهاز', exec: function (editor) { pickImage(editor); } },
      },
    };
  }

  // --------------------------------------------------------------- the editor
  function setPart(ed, part) {
    flush(ed);
    ed.part = part;
    var v = part === 'body' ? ed.html : (ed.page[part] || '');
    ed.jodit.value = purify(v);
    lockFields(ed.jodit.editor);
    ed.tabs.forEach(function (b) { b.className = b.getAttribute('data-part') === part ? 'on' : ''; });
    applyPage(ed);
  }

  function mount(el, json, onEvent) {
    var o = typeof json === 'string' ? JSON.parse(json) : json;
    return ensure().then(function () {
      var id = 'va' + (++seq);
      el.innerHTML = '';
      var root = document.createElement('div');
      root.className = 'va-ed' + (o.readOnly ? ' va-ed-readonly' : '');
      var tabs = document.createElement('div');
      tabs.className = 'va-ed-tabs';
      var ed = { id: id, el: el, root: root, html: o.html || '', page: o.page || {}, fields: o.fields || [], groups: o.groups || [],
        readOnly: !!o.readOnly, mode: o.mode || 'template', part: 'body', tabs: [], onEvent: onEvent || function () {} };
      [['body', 'المحتوى'], ['header', 'رأس الصفحة'], ['footer', 'تذييل الصفحة']].forEach(function (t) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = t[1];
        b.setAttribute('data-part', t[0]);
        b.addEventListener('click', function () { setPart(ed, t[0]); });
        tabs.appendChild(b);
        ed.tabs.push(b);
      });
      var hint = document.createElement('span');
      hint.className = 'va-ed-hint';
      hint.textContent = 'الخط الأحمر = نهاية الصفحة تقريباً — المعاينة هي الشكل النهائي';
      tabs.appendChild(hint);
      var bar = document.createElement('div');
      bar.className = 'va-ed-bar';
      var scroll = document.createElement('div');
      scroll.className = 'va-ed-scroll';
      var frame = document.createElement('div');
      frame.className = 'va-ed-page';
      var ta = document.createElement('textarea');
      frame.appendChild(ta);
      scroll.appendChild(frame);
      root.appendChild(tabs);
      root.appendChild(bar);
      root.appendChild(scroll);
      el.appendChild(root);
      ed.frame = frame;
      var cfg = config(ed);
      cfg.toolbar = bar; // the toolbar above the page, not inside its margins
      ed.jodit = window.Jodit.make(ta, cfg);
      ed.jodit.value = purify(ed.html);
      lockFields(ed.jodit.editor);
      ed.tabs[0].className = 'on';
      applyPage(ed);
      var ready = false;
      ed.jodit.events.on('change', function () {
        if (!ready) return;
        lockFields(ed.jodit.editor);
        ed.onEvent('change');
      });
      ed.jodit.events.on('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); flush(ed); ed.onEvent('save'); return false; }
      });
      editors[id] = ed;
      setTimeout(function () { ready = true; ed.onEvent('ready'); }, 0);
      return id;
    });
  }

  function getState(id) {
    var ed = editors[id];
    if (!ed) return null;
    flush(ed);
    var page = {};
    for (var k in ed.page) page[k] = ed.page[k];
    return JSON.stringify({ html: ed.html, page: page });
  }
  function setPage(id, json) {
    var ed = editors[id];
    if (!ed) return;
    flush(ed);
    var p = typeof json === 'string' ? JSON.parse(json) : json;
    var header = ed.page.header, footer = ed.page.footer;
    ed.page = p;
    if (p.header === undefined) ed.page.header = header;
    if (p.footer === undefined) ed.page.footer = footer;
    applyPage(ed);
  }
  function setReadOnly(id, ro) {
    var ed = editors[id];
    if (!ed) return;
    ed.readOnly = !!ro;
    ed.jodit.setReadOnly(!!ro);
    ed.root.className = 'va-ed' + (ro ? ' va-ed-readonly' : '');
  }
  function destroy(id) {
    var ed = editors[id];
    if (!ed) return;
    try { ed.jodit.destruct(); } catch (e) { /* already gone */ }
    ed.el.innerHTML = '';
    delete editors[id];
  }
  function focus(id) { var ed = editors[id]; if (ed) ed.jodit.s.focus(); }

  // --------------------------------------------------------------- preview / print (Paged.js in a frame of this origin)
  var FONT = BASE + '/../assets/assets/fonts/';
  function fill(printHtml) {
    return String(printHtml).split('%%VA_BASE%%').join(BASE)
      .split('%%VA_FONT_REGULAR%%').join(FONT + 'Cairo-Regular.ttf')
      .split('%%VA_FONT_BOLD%%').join(FONT + 'Cairo-Bold.ttf');
  }
  var SHEETS = '<style>@media screen { html, body { background: #e5e5e5; } .pagedjs_pages { padding: 12px 0; } '
    + '.pagedjs_page { background: #fff; box-shadow: 0 1px 6px rgba(0,0,0,.3); margin: 0 auto 14px auto; } }</style>';
  var frames = 0;
  function frameFor(el, printHtml, visible) {
    return new Promise(function (res, rej) {
      var f = document.createElement('iframe');
      f.name = 'vaprint' + (++frames);
      f.className = 'va-preview';
      if (!visible) {
        f.setAttribute('aria-hidden', 'true');
        f.style.cssText = 'position:fixed;left:-10000px;top:0;width:1000px;height:1400px;border:0;visibility:hidden';
      }
      var done = false;
      function onMsg(e) {
        if (!e.data || !e.data.vaPaged || e.data.frame !== f.name) return;
        done = true;
        window.removeEventListener('message', onMsg);
        res({ frame: f, pages: e.data.pages });
      }
      window.addEventListener('message', onMsg);
      setTimeout(function () { if (!done) { window.removeEventListener('message', onMsg); rej(new Error('pagination timed out')); } }, 60000);
      f.srcdoc = fill(printHtml).replace('</head>', SHEETS + '</head>');
      el.appendChild(f);
    });
  }
  function preview(el, printHtml) {
    el.innerHTML = '';
    return frameFor(el, printHtml, true).then(function (r) { return r.pages; });
  }
  function print(printHtml) {
    return frameFor(document.body, printHtml, false).then(function (r) {
      var w = r.frame.contentWindow;
      var cleanup = function () { if (r.frame.parentNode) r.frame.parentNode.removeChild(r.frame); };
      w.addEventListener('afterprint', function () { setTimeout(cleanup, 500); });
      setTimeout(cleanup, 10 * 60000);
      w.focus();
      w.print();
      return r.pages;
    });
  }

  window.VaEditor = { ensure: ensure, mount: mount, getState: getState, setPage: setPage, setReadOnly: setReadOnly, destroy: destroy, focus: focus,
    preview: preview, print: print, base: BASE, _editors: editors };
})();
