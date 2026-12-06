// The phone's document editor host (host.html in an Android WebView; Dart side: editor_bridge_native.dart).
// The same editor as the web app (va-editor.js). The app talks to it through window.VaHost; it answers through the
// VaBridge channel with JSON messages: {event: 'loaded' | 'mounted' | 'change' | 'save' | 'ready' | 'pickImage' | 'error', ...}.
// Every change carries the editor's state ({html, page}), so the app always holds the latest text, even offline.
(function () {
  'use strict';
  var id = null;
  var pendingInsert = null;
  var timer = null;
  function post(o) { if (window.VaBridge && window.VaBridge.postMessage) window.VaBridge.postMessage(JSON.stringify(o)); }
  function state() { return id ? window.VaEditor.getState(id) : null; }
  function sendState(ev) { post({ event: ev, state: state() }); }
  // a phone is narrower than the page: the page is shown scaled to the screen's width (only on screen — the document,
  // its page size and margins do not change)
  function fit() {
    var f = document.querySelector('.va-ed-page');
    if (!f) return;
    f.style.zoom = '';
    var w = f.offsetWidth, avail = document.documentElement.clientWidth - 12;
    if (w > avail && avail > 100) f.style.zoom = String(Math.round((avail / w) * 1000) / 1000);
  }
  window.addEventListener('resize', fit);
  // typing: the state is sent at most every 250 ms (an image makes it large); «save» and the page settings at once
  function changed() {
    if (timer) return;
    timer = setTimeout(function () { timer = null; sendState('change'); }, 250);
  }
  window.VaHostPickImage = function (insert) { pendingInsert = insert; post({ event: 'pickImage' }); };
  window.VaHost = {
    mount: function (json) {
      window.VaEditor.mount(document.getElementById('ed'), json, function (ev) {
        if (ev === 'change') changed();
        else if (ev === 'save') { if (timer) { clearTimeout(timer); timer = null; } sendState('save'); }
        else post({ event: ev });
      }).then(function (i) { id = i; fit(); post({ event: 'mounted', id: i, state: state() }); },
        function (e) { post({ event: 'error', message: String((e && e.message) || e) }); });
    },
    /** the latest state now (also sent with the reply), before saving / previewing / leaving */
    flush: function () { if (timer) { clearTimeout(timer); timer = null; } sendState('state'); },
    setPage: function (json) { if (id) { window.VaEditor.setPage(id, json); fit(); sendState('change'); } },
    setReadOnly: function (ro) { if (id) window.VaEditor.setReadOnly(id, !!ro); },
    insertImage: function (dataUrl) {
      var f = pendingInsert;
      pendingInsert = null;
      if (f && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+\/=]+$/.test(String(dataUrl))) f(String(dataUrl));
    },
    destroy: function () { if (id) { window.VaEditor.destroy(id); id = null; } }
  };
  window.addEventListener('error', function (e) { post({ event: 'error', message: String(e.message || 'error') }); });
  post({ event: 'loaded' });
})();
