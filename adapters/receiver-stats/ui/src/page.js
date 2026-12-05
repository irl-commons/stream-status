/* Browser helpers shared by lamp.html and mod.html: where the bridge is,
 * the theme switch, the event stream (with a polling fallback) and copying. */
(function (root) {
  "use strict";
  var params = new URLSearchParams(root.location.search);

  /** The bridge's base URL: ?src=, else this page's origin, else the default local port. */
  function bridgeBase() {
    var src = params.get("src");
    if (src && /^https?:\/\//i.test(src)) return src.replace(/\/+$/, "");
    if (/^https?:$/.test(root.location.protocol)) return root.location.origin;
    return "http://127.0.0.1:8787";
  }

  function store(key, value) {
    try {
      if (value === undefined) return root.localStorage.getItem(key);
      if (value === null) root.localStorage.removeItem(key);
      else root.localStorage.setItem(key, value);
    } catch (e) {
      /* storage can be unavailable (private window, OBS without a profile): fine */
    }
    return null;
  }

  var THEMES = ["auto", "dark", "light"];
  function applyTheme(theme) {
    if (theme === "dark" || theme === "light") root.document.documentElement.setAttribute("data-theme", theme);
    else root.document.documentElement.removeAttribute("data-theme");
  }
  /** Wire a button that cycles auto / dark / light. ?theme= wins over the stored choice. */
  function setupTheme(button) {
    var theme = params.get("theme") || store("status-lamp-theme") || "auto";
    if (THEMES.indexOf(theme) < 0) theme = "auto";
    applyTheme(theme);
    if (!button) return;
    function label() {
      button.textContent = "Theme: " + theme;
    }
    label();
    button.addEventListener("click", function () {
      theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
      applyTheme(theme);
      store("status-lamp-theme", theme === "auto" ? null : theme);
      label();
    });
  }

  /**
   * Listen to the bridge. handlers: config, backlog, samples, snapshot(raw JSON text), sample.
   * Uses Server-Sent Events; polls /status.json every 2 s where EventSource is missing.
   */
  function connect(base, handlers) {
    function parse(text) {
      try {
        return JSON.parse(text);
      } catch (e) {
        return undefined;
      }
    }
    if (typeof root.EventSource === "function") {
      var source = new root.EventSource(base + "/events");
      ["config", "backlog", "samples", "sample"].forEach(function (name) {
        source.addEventListener(name, function (event) {
          var data = parse(event.data);
          if (data !== undefined && handlers[name]) handlers[name](data);
        });
      });
      source.addEventListener("snapshot", function (event) {
        if (handlers.snapshot) handlers.snapshot(event.data);
      });
      return function () { source.close(); };
    }
    var stopped = false;
    function tick() {
      if (stopped) return;
      root.fetch(base + "/status.json", { cache: "no-store" })
        .then(function (r) { return r.ok ? r.text() : undefined; })
        .then(function (text) { if (text && handlers.snapshot) handlers.snapshot(text); })
        .catch(function () {})
        .then(function () { root.setTimeout(tick, 2000); });
    }
    root.fetch(base + "/config.json").then(function (r) { return r.json(); }).then(function (c) { if (handlers.config) handlers.config(c); }).catch(function () {});
    tick();
    return function () { stopped = true; };
  }

  /** Copy text; resolves true when it worked. */
  function copy(text) {
    if (root.navigator.clipboard && root.isSecureContext) {
      return root.navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallback(); });
    }
    return Promise.resolve(fallback());
    function fallback() {
      var area = root.document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.className = "visually-hidden";
      root.document.body.appendChild(area);
      area.select();
      var ok = false;
      try {
        ok = root.document.execCommand("copy");
      } catch (e) {
        ok = false;
      }
      root.document.body.removeChild(area);
      return ok;
    }
  }

  function now() {
    return root.performance.now();
  }

  root.LampPage = { params: params, bridgeBase: bridgeBase, setupTheme: setupTheme, connect: connect, copy: copy, now: now };
})(window);
