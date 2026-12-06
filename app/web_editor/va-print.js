// استمارات مشاريع — runs inside the preview / print frame, before Paged.js: when the pages are laid out, tells the app how
// many there are (the frame is an about:srcdoc document of the app's own origin; only the page count is sent).
(function () {
  'use strict';
  window.PagedConfig = {
    auto: true,
    after: function (flow) {
      try { window.parent.postMessage({ vaPaged: true, frame: window.name, pages: flow.total }, '*'); } catch (e) { /* no parent */ }
    },
  };
})();
