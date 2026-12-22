/*!
 * WebfreeForm client script (AGPL-3.0). https://webfreeform.com/docs/features/file-uploads
 * No dependencies and no third-party code of its own. It loads Cloudflare Turnstile or hCaptcha only when the page
 * asks for it, with the site key the page gives.
 *
 *   <script src="https://webfreeform.com/client/wff.js" async defer></script>
 *
 * - [data-captcha="turnstile" | "hcaptcha" | "true"] + data-sitekey: renders the captcha (true = hCaptcha).
 *   Optional: data-theme, data-lang, data-onload (name of a global function), data-render="explicit".
 * - input[type=file][data-advanced="true"]: uploads each chosen file straight away (GET /upload, then POST to the
 *   returned URL) and puts the ids in a hidden "attachment" input. Optional: data-max-files (up to 5),
 *   data-max-file-size (for example "5MB"). At most 10 MB in total per submission.
 * - Adds a hidden "_t" field (milliseconds from page load to submit) used by the strict spam filter.
 * - Adds hidden "_utm_source", "_utm_medium", "_utm_campaign", "_utm_term", "_utm_content" and "_referrer" fields
 *   from the first page of the visit (kept in sessionStorage), unless the form already has fields with those names.
 *   The referrer is sent as origin + path, and only when it is another site. Turn this off with
 *   data-source="off" on the script tag.
 * - Starts fresh when the page comes back from the back/forward cache, and clears a form's uploads and captcha when
 *   that form is reset. window.WebfreeForm.init() scans the page again, as does adding the script tag again.
 */
(function () {
  "use strict";
  if (window.WebfreeForm && window.WebfreeForm.version) return window.WebfreeForm.init && window.WebfreeForm.init();

  var MAX_FILES = 5;
  var MAX_TOTAL = 10 * 1024 * 1024;
  var EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "pdf", "txt", "csv", "docx", "xlsx", "pptx", "zip"];
  var script = document.currentScript;
  var loadedAt = Date.now();

  // ------------------------------------------------------------------ helpers

  function closestForm(el) {
    return el.form || (el.closest && el.closest("form")) || null;
  }

  function apiBase(form) {
    var action = form && form.getAttribute("action");
    if (action) {
      try {
        var u = new URL(action, location.href);
        if (/^\/submit(\/|$)/.test(u.pathname)) return u.origin;
      } catch (e) {}
    }
    if (script && script.getAttribute("data-api")) return script.getAttribute("data-api").replace(/\/+$/, "");
    if (script && script.src) return new URL(script.src).origin;
    return location.origin;
  }

  function formKey(form, input) {
    var k = input && input.getAttribute("data-form-id");
    if (k) return k.trim();
    var hidden = form && form.querySelector('input[name="access_key"], input[name="apikey"]');
    if (hidden && hidden.value) return hidden.value.trim();
    var action = form && form.getAttribute("action");
    var m = action && /\/submit\/([0-9a-f-]{36})/i.exec(action);
    return m ? m[1] : "";
  }

  function ours(form) {
    if (!form || form.tagName !== "FORM") return false;
    if (form.querySelector('input[name="access_key"], input[name="apikey"]')) return true;
    return /\/submit(\/|$|\?)/.test(form.getAttribute("action") || "");
  }

  function parseSize(v) {
    var m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb)?\s*$/i.exec(v || "");
    if (!m) return null;
    var unit = (m[2] || "b").toLowerCase();
    return Math.floor(parseFloat(m[1]) * (unit === "mb" ? 1048576 : unit === "kb" ? 1024 : 1));
  }

  function fmtSize(n) {
    if (n < 1024) return n + " B";
    if (n < 1048576) return Math.round(n / 1024) + " KB";
    return (n / 1048576).toFixed(1) + " MB";
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  function hidden(form, name) {
    var input = form.querySelector('input[type="hidden"][name="' + name + '"]');
    if (!input) {
      input = document.createElement("input");
      input.type = "hidden";
      input.name = name;
      form.appendChild(input);
    }
    return input;
  }

  var styled = false;
  function addStyles() {
    if (styled || document.getElementById("wff-style")) return;
    styled = true;
    var s = document.createElement("style");
    s.id = "wff-style";
    s.textContent =
      ".wff-files{list-style:none;margin:.5em 0 0;padding:0;font-size:.9em}" +
      ".wff-file{display:flex;flex-wrap:wrap;align-items:center;gap:.25em .75em;padding:.35em 0;border-top:1px solid rgba(127,127,127,.25)}" +
      ".wff-file:first-child{border-top:0}" +
      ".wff-name{flex:1 1 12em;min-width:0;overflow-wrap:anywhere}" +
      ".wff-meta{opacity:.75;white-space:nowrap}" +
      ".wff-error .wff-meta{color:#c0392b;opacity:1;white-space:normal}" +
      ".wff-file progress{flex:1 1 100%;height:4px;width:100%}" +
      ".wff-remove{font:inherit;cursor:pointer;background:none;border:1px solid rgba(127,127,127,.5);border-radius:4px;padding:.1em .5em;color:inherit}" +
      ".wff-remove:focus-visible{outline:2px solid currentColor;outline-offset:2px}" +
      ".wff-note{margin:.4em 0 0;font-size:.9em;color:#c0392b}" +
      "@media (prefers-reduced-motion:reduce){.wff-file progress{transition:none;animation:none}}";
    (document.head || document.documentElement).appendChild(s);
  }

  // ------------------------------------------------------------------ captcha loader

  var CAPTCHA = {
    turnstile: { src: "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=", global: "turnstile" },
    hcaptcha: { src: "https://js.hcaptcha.com/1/api.js?render=explicit&recaptchacompat=off&onload=", global: "hcaptcha" },
  };
  var captchaState = {}; // provider -> { loading, ready, queue }
  var widgets = []; // { provider, id, box }

  function loadCaptcha(provider, lang, done) {
    var st = captchaState[provider] || (captchaState[provider] = { loading: false, ready: false, queue: [] });
    if (st.ready) return done();
    st.queue.push(done);
    if (st.loading) return;
    st.loading = true;
    var cb = "__wffCaptcha_" + provider;
    window[cb] = function () {
      st.ready = true;
      var q = st.queue.splice(0);
      for (var i = 0; i < q.length; i++) q[i]();
    };
    var s = document.createElement("script");
    s.src = CAPTCHA[provider].src + cb + (provider === "hcaptcha" && lang ? "&hl=" + encodeURIComponent(lang) : "");
    s.async = true;
    s.defer = true;
    s.onerror = function () {
      st.loading = false;
      console.warn("WebfreeForm: the captcha script did not load.");
    };
    document.head.appendChild(s);
  }

  function initCaptcha(box) {
    if (box.getAttribute("data-wff-captcha")) return;
    var want = (box.getAttribute("data-captcha") || "").toLowerCase();
    if (!want || want === "false") return;
    var provider = want === "turnstile" ? "turnstile" : want === "hcaptcha" || want === "true" ? "hcaptcha" : null;
    if (!provider) return console.warn("WebfreeForm: data-captcha must be turnstile, hcaptcha or true.");
    var sitekey = box.getAttribute("data-sitekey");
    if (!sitekey) return console.warn("WebfreeForm: add data-sitekey with your own " + provider + " site key.");
    box.setAttribute("data-wff-captcha", provider);
    var lang = box.getAttribute("data-lang") || "";
    loadCaptcha(provider, lang, function () {
      var api = window[CAPTCHA[provider].global];
      if (box.getAttribute("data-render") !== "explicit" && api && api.render) {
        var opts = { sitekey: sitekey };
        if (box.getAttribute("data-theme")) opts.theme = box.getAttribute("data-theme");
        if (provider === "turnstile" && lang) opts.language = lang;
        try {
          widgets.push({ provider: provider, id: api.render(box, opts), box: box });
        } catch (e) {
          console.warn("WebfreeForm: the captcha could not be shown.", e);
        }
      }
      var onload = box.getAttribute("data-onload");
      if (onload && typeof window[onload] === "function") window[onload]();
    });
  }

  /** One form's captchas, or every one on the page. */
  function resetCaptchas(form) {
    for (var i = 0; i < widgets.length; i++) {
      if (form && closestForm(widgets[i].box) !== form) continue;
      var api = window[CAPTCHA[widgets[i].provider].global];
      try {
        if (api && api.reset) api.reset(widgets[i].id);
      } catch (e) {}
    }
  }

  // ------------------------------------------------------------------ uploader

  var uploaders = []; // per input state

  function formFiles(form) {
    var all = [];
    for (var i = 0; i < uploaders.length; i++) if (uploaders[i].form === form) all = all.concat(uploaders[i].items);
    return all;
  }

  function syncAttachment(form) {
    var keys = [];
    var items = formFiles(form);
    for (var i = 0; i < items.length; i++) if (items[i].key) keys.push(items[i].key);
    hidden(form, "attachment").value = keys.join(",");
  }

  function initUploader(input) {
    if (input.getAttribute("data-wff-uploader")) return;
    var form = closestForm(input);
    if (!form) return;
    input.setAttribute("data-wff-uploader", "1");
    addStyles();
    // The files go up straight away, so the input must not send them again with the form.
    if (input.name) {
      input.setAttribute("data-wff-name", input.name);
      input.removeAttribute("name");
    }
    var state = {
      input: input,
      form: form,
      items: [],
      required: input.required,
      maxFiles: Math.min(MAX_FILES, parseInt(input.getAttribute("data-max-files") || "", 10) || MAX_FILES),
      maxFile: Math.min(MAX_TOTAL, parseSize(input.getAttribute("data-max-file-size")) || MAX_TOTAL),
      list: el("ul", "wff-files"),
    };
    input.required = false;
    if (state.maxFiles > 1) input.multiple = true;
    state.list.setAttribute("aria-live", "polite");
    if (input.id) state.list.setAttribute("aria-label", "Uploaded files");
    input.insertAdjacentElement("afterend", state.list);
    uploaders.push(state);
    input.addEventListener("change", function () {
      var chosen = Array.prototype.slice.call(input.files || []);
      input.value = "";
      input.setCustomValidity("");
      for (var i = 0; i < chosen.length; i++) addFile(state, chosen[i]);
    });
  }

  function addFile(state, file) {
    var item = { file: file, key: null, busy: false, failed: false, xhr: null };
    var li = el("li", "wff-file");
    var name = el("span", "wff-name", file.name);
    var meta = el("span", "wff-meta", fmtSize(file.size));
    var remove = el("button", "wff-remove", "Remove");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove " + file.name);
    li.appendChild(name);
    li.appendChild(meta);
    li.appendChild(remove);
    state.list.appendChild(li);
    item.li = li;
    item.meta = meta;
    state.items.push(item);

    remove.addEventListener("click", function () {
      if (item.xhr) item.xhr.abort();
      state.items.splice(state.items.indexOf(item), 1);
      li.remove();
      syncAttachment(state.form);
      state.input.focus();
    });

    var problem = checkFile(state, file);
    if (problem) return fail(item, problem);
    upload(state, item);
  }

  function checkFile(state, file) {
    var ext = (/\.([^.]+)$/.exec(file.name) || [])[1];
    if (!ext || EXTENSIONS.indexOf(ext.toLowerCase()) === -1) return "This file type can't be uploaded.";
    if (file.size === 0) return "This file is empty.";
    if (file.size > state.maxFile) return "Too large. The limit is " + fmtSize(state.maxFile) + ".";
    var items = formFiles(state.form).filter(function (i) {
      return !i.failed;
    });
    var mine = state.items.filter(function (i) {
      return !i.failed;
    });
    if (items.length > MAX_FILES || mine.length > state.maxFiles) return "Too many files. The limit is " + Math.min(MAX_FILES, state.maxFiles) + ".";
    var total = 0;
    for (var i = 0; i < items.length; i++) total += items[i].file.size;
    if (total > MAX_TOTAL) return "The files add up to more than " + fmtSize(MAX_TOTAL) + ".";
    return null;
  }

  function fail(item, message) {
    item.failed = true;
    item.busy = false;
    item.li.className = "wff-file wff-error";
    item.meta.textContent = message;
    var bar = item.li.querySelector("progress");
    if (bar) bar.remove();
  }

  function upload(state, item) {
    var form = state.form;
    var key = formKey(form, state.input);
    if (!key) return fail(item, "This form has no access key.");
    item.busy = true;
    var bar = el("progress");
    bar.max = 100;
    bar.value = 0;
    bar.setAttribute("aria-label", "Uploading " + item.file.name);
    item.li.appendChild(bar);
    item.meta.textContent = fmtSize(item.file.size) + " \u00b7 Uploading";
    var base = apiBase(form);
    var q = "file=" + encodeURIComponent(item.file.name) + "&type=" + encodeURIComponent(item.file.type || "") + "&size=" + item.file.size + "&id=" + encodeURIComponent(key);
    var field = state.input.getAttribute("data-wff-name");
    if (field) q += "&field=" + encodeURIComponent(field);
    fetch(base + "/upload?" + q, { headers: { Accept: "application/json" } })
      .then(function (res) {
        return res.json().then(function (body) {
          if (!res.ok || !body.success) throw new Error(body.message || "Upload failed.");
          return body;
        });
      })
      .then(function (body) {
        return new Promise(function (resolve, reject) {
          var fd = new FormData();
          var fields = body.fields || {};
          for (var k in fields) if (Object.prototype.hasOwnProperty.call(fields, k)) fd.append(k, fields[k]);
          fd.append("file", item.file);
          var xhr = new XMLHttpRequest();
          item.xhr = xhr;
          xhr.open("POST", body.url);
          xhr.setRequestHeader("Accept", "application/json");
          xhr.upload.onprogress = function (e) {
            if (e.lengthComputable) bar.value = Math.round((e.loaded / e.total) * 100);
          };
          xhr.onload = function () {
            var out = {};
            try {
              out = JSON.parse(xhr.responseText);
            } catch (e) {}
            if (xhr.status >= 200 && xhr.status < 300) resolve(body.key);
            else reject(new Error(out.message || "Upload failed."));
          };
          xhr.onerror = function () {
            reject(new Error("Upload failed. Check your connection and try again."));
          };
          xhr.onabort = function () {
            reject(new Error("Cancelled."));
          };
          xhr.send(fd);
        });
      })
      .then(function (uploadedKey) {
        item.busy = false;
        item.xhr = null;
        item.key = uploadedKey;
        bar.remove();
        item.meta.textContent = fmtSize(item.file.size) + " \u00b7 Uploaded";
        syncAttachment(form);
      })
      .catch(function (e) {
        item.xhr = null;
        fail(item, e && e.message ? e.message : "Upload failed.");
      });
  }

  /** One form's uploads, or every one on the page. */
  function resetUploaders(form) {
    for (var i = 0; i < uploaders.length; i++) {
      var st = uploaders[i];
      if (form && st.form !== form) continue;
      st.items.forEach(function (it) {
        if (it.xhr) it.xhr.abort();
      });
      st.items = [];
      st.list.textContent = "";
      syncAttachment(st.form);
    }
  }

  // ------------------------------------------------------------------ source capture (first touch)

  var SOURCE_KEY = "wff.src";
  var UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
  var sourceOff = !!(script && (script.getAttribute("data-source") || "").toLowerCase() === "off");

  function captureSource() {
    var stored = null;
    try {
      stored = JSON.parse(sessionStorage.getItem(SOURCE_KEY) || "null");
    } catch (e) {}
    if (stored && typeof stored === "object") return stored;
    var src = {};
    try {
      var params = new URLSearchParams(location.search);
      for (var i = 0; i < UTM.length; i++) {
        var v = params.get(UTM[i]);
        if (v) src[UTM[i]] = v.slice(0, 100);
      }
    } catch (e) {}
    try {
      if (document.referrer) {
        var r = new URL(document.referrer);
        if (/^https?:$/.test(r.protocol) && r.host !== location.host) src.referrer = (r.origin + r.pathname).slice(0, 300);
      }
    } catch (e) {}
    // The first page of the visit wins, even when it had nothing to record.
    try {
      sessionStorage.setItem(SOURCE_KEY, JSON.stringify(src));
    } catch (e) {}
    return src;
  }
  var source = sourceOff ? {} : captureSource();

  function addSource(form) {
    if (sourceOff) return;
    var keys = UTM.concat(["referrer"]);
    for (var i = 0; i < keys.length; i++) {
      var name = "_" + keys[i];
      var value = source[keys[i]];
      if (!value || typeof value !== "string" || form.querySelector('[name="' + name + '"]')) continue;
      hidden(form, name).value = value;
    }
  }

  // ------------------------------------------------------------------ submit hook

  function note(form, text) {
    var n = form.querySelector(".wff-note");
    if (!n) {
      n = el("p", "wff-note");
      n.setAttribute("role", "alert");
      form.appendChild(n);
    }
    n.textContent = text;
  }

  // Capture phase: runs before the page's own submit handlers, so `_t` and `attachment` are in place for fetch().
  document.addEventListener(
    "submit",
    function (e) {
      var form = e.target;
      if (!ours(form)) return;
      var items = formFiles(form);
      var busy = items.some(function (i) {
        return i.busy;
      });
      if (busy) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return note(form, "Wait for the files to finish uploading, then send the form again.");
      }
      for (var i = 0; i < uploaders.length; i++) {
        var st = uploaders[i];
        if (st.form === form && st.required && !st.items.some(function (it) { return it.key; })) {
          e.preventDefault();
          e.stopImmediatePropagation();
          st.input.setCustomValidity("Please add a file.");
          st.input.reportValidity();
          return;
        }
      }
      var n = form.querySelector(".wff-note");
      if (n) n.remove();
      hidden(form, "_t").value = String(Math.max(0, Date.now() - loadedAt));
      addSource(form);
    },
    true,
  );

  // A page that sends with fetch() calls form.reset() afterwards. The browser clears the fields but knows nothing about
  // the uploaded files or the used captcha token, and the next message would carry the old files again.
  document.addEventListener("reset", function (e) {
    if (e.defaultPrevented) return;
    resetUploaders(e.target);
    resetCaptchas(e.target);
  });

  // ------------------------------------------------------------------ init

  function init(root) {
    var scope = root || document;
    var boxes = scope.querySelectorAll("[data-captcha]");
    for (var i = 0; i < boxes.length; i++) initCaptcha(boxes[i]);
    var inputs = scope.querySelectorAll('input[type="file"][data-advanced]');
    for (var j = 0; j < inputs.length; j++) {
      if ((inputs[j].getAttribute("data-advanced") || "").toLowerCase() !== "false") initUploader(inputs[j]);
    }
  }

  // Back/forward cache: the page is shown again with the old state. Tokens and widgets were used, so start fresh.
  window.addEventListener("pageshow", function (e) {
    if (!e.persisted) return;
    loadedAt = Date.now();
    resetUploaders();
    resetCaptchas();
  });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { init(); });
  else init();

  window.WebfreeForm = { version: "1", init: init };
})();
