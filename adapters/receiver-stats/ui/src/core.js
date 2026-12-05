/* Status Lamp core: a stream-status reader and the words for what it reads.
 *
 * Shared by lamp.html and mod.html (scripts/build-ui.mjs inlines it), and
 * loaded by the tests in Node. No dependencies, no network, no DOM.
 *
 * - Reader: the reader rules of spec section 4, behaving like the reference
 *   readers (tools/stream_status.py, packages/typescript). The tests run the
 *   shared reader fixtures against it.
 * - describe(): one lamp state (shape + word) and one plain sentence.
 * - Timeline: what changed between two snapshots, for the mod view.
 */
(function (root) {
  "use strict";

  /* Filled in by scripts/build-ui.mjs from codes/v0.json and src/fix-guide.ts. */
  var REGISTRY = /*@REGISTRY@*/ {};
  var DEFAULT_FIX_GUIDE = /*@FIX_GUIDE@*/ { default: "https://howtoirl.org/fix", codes: {} };

  var SEVERITIES = ["info", "warning", "critical"];
  var STATUSES = ["active", "cleared", "unknown"];
  var LIVE_STATES = ["live", "not_live", "unknown"];
  var CHECK_STATES = ["fine", "finding", "unknown"];
  var REQUIRED = ["code", "subject", "status", "severity", "since", "still_live"];
  var RANK = { info: 0, warning: 1, critical: 2 };

  function own(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }
  function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function isCount(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
  }
  function pick(value, allowed, fallback) {
    return typeof value === "string" && allowed.indexOf(value) >= 0 ? value : fallback;
  }
  function get(object, key) {
    return own(object, key) ? object[key] : null;
  }

  // ---------------------------------------------------------------------
  // Reader (spec section 4)

  function acceptable(message) {
    if (!isObject(message)) return false;
    if (message.format !== "stream-status" || message.v !== 0) return false;
    var source = message.source;
    if (!isObject(source)) return false;
    if (typeof source.id !== "string" || typeof source.boot !== "string") return false;
    if (!isCount(source.seq)) return false;
    if (!isCount(message.valid_for_ms) || message.valid_for_ms < 1000) return false;
    return Array.isArray(message.findings);
  }

  function readFinding(item, fresh) {
    if (!isObject(item)) {
      return { code: null, kind: null, id: null, status: "unknown", severity: "warning", text: "unreadable" };
    }
    var subject = isObject(item.subject) ? item.subject : {};
    var code = typeof item.code === "string" ? item.code : null;
    var kind = get(subject, "kind");
    var id = get(subject, "id");
    var missing = REQUIRED.some(function (key) { return !own(item, key); });
    if (missing || code === null || Object.keys(subject).length === 0) {
      return { code: code, kind: kind, id: id, status: "unknown", severity: "warning", text: "unreadable" };
    }
    var status = pick(item.status, STATUSES, "unknown");
    var severity = pick(item.severity, SEVERITIES, "warning");
    var known = own(REGISTRY, code);
    var text;
    if (known) text = REGISTRY[code];
    else if (typeof item.summary === "string") text = item.summary;
    else text = severity + " on " + String(kind) + ":" + String(id);
    return { code: code, kind: kind, id: id, status: fresh ? status : "unknown", severity: severity, known: known, text: text };
  }

  function Reader() {
    this.senders = {};
    this.rejected = 0;
    this.ignored = 0;
    this.lastId = undefined;
  }

  /** Take one message (object or JSON text) at the reader's own monotonic time. */
  Reader.prototype.receive = function (message, rxMs) {
    if (typeof message === "string") {
      try {
        message = JSON.parse(message);
      } catch (e) {
        this.rejected += 1;
        return "rejected";
      }
    }
    if (!acceptable(message)) {
      this.rejected += 1;
      return "rejected";
    }
    var source = message.source;
    var state = own(this.senders, source.id) ? this.senders[source.id] : undefined;
    if (state !== undefined && state.boot === source.boot) {
      if (source.seq <= state.seq) {
        this.ignored += 1;
        return "ignored";
      }
      state.missed += source.seq - state.seq - 1;
    } else if (state !== undefined) {
      state.restarts += 1;
    }
    if (state === undefined) {
      state = { restarts: 0, missed: 0 };
      this.senders[source.id] = state;
    }
    state.boot = source.boot;
    state.seq = source.seq;
    state.rxMs = rxMs;
    state.validForMs = message.valid_for_ms;
    state.snapshot = message;
    this.lastId = source.id;
    return "accepted";
  };

  /** What to show for one sender (by default the last one heard) at `atMs`. */
  Reader.prototype.view = function (atMs, sourceId) {
    var id = sourceId === undefined ? this.lastId : sourceId;
    var state = id !== undefined && own(this.senders, id) ? this.senders[id] : undefined;
    if (state === undefined) {
      return { fresh: false, live: "unknown", findings: [], checked: [], rejected: this.rejected, ignored: this.ignored };
    }
    var fresh = atMs < state.rxMs + state.validForMs;
    var snapshot = state.snapshot;
    var live = isObject(snapshot.live) ? snapshot.live : {};
    var liveState = pick(live.state, LIVE_STATES, "unknown");
    var findings = snapshot.findings.map(function (item) { return readFinding(item, fresh); });
    var checked = [];
    var items = Array.isArray(snapshot.checked) ? snapshot.checked : [];
    items.forEach(function (item) {
      if (!isObject(item) || !isObject(item.subject)) return;
      var value = pick(item.state, CHECK_STATES, "unknown");
      checked.push({ kind: get(item.subject, "kind"), id: get(item.subject, "id"), state: fresh ? value : "unknown" });
    });
    return {
      fresh: fresh,
      live: fresh ? liveState : "unknown",
      restarts: state.restarts,
      missed: state.missed,
      seq: state.seq,
      rejected: this.rejected,
      ignored: this.ignored,
      findings: findings,
      checked: checked,
    };
  };

  /** The last accepted snapshot, and when it arrived. */
  Reader.prototype.latest = function (sourceId) {
    var id = sourceId === undefined ? this.lastId : sourceId;
    if (id === undefined || !own(this.senders, id)) return undefined;
    var state = this.senders[id];
    return { snapshot: state.snapshot, rxMs: state.rxMs, validForMs: state.validForMs };
  };

  // ---------------------------------------------------------------------
  // Formatting

  function rate(bps) {
    if (bps >= 10000000) return Math.round(bps / 1000000) + " Mbps";
    if (bps >= 1000000) return (bps / 1000000).toFixed(1) + " Mbps";
    if (bps >= 1000) return Math.round(bps / 1000) + " kbps";
    return Math.round(bps) + " bit/s";
  }
  function duration(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + " s";
    var m = Math.floor(s / 60);
    if (m < 60) return s % 60 && m < 10 ? m + " min " + (s % 60) + " s" : m + " min";
    var h = Math.floor(m / 60);
    return m % 60 ? h + " h " + (m % 60) + " min" : h + " h";
  }
  function millis(ms) {
    return ms >= 1000 ? (ms / 1000).toFixed(1) + " s" : Math.round(ms) + " ms";
  }
  function percent(ratio) {
    var p = ratio * 100;
    return (p >= 10 ? Math.round(p) : p.toFixed(1)) + "%";
  }
  function parseTime(text) {
    var t = typeof text === "string" ? Date.parse(text) : NaN;
    return isFinite(t) ? t : undefined;
  }
  function clock(ms) {
    var d = new Date(ms);
    function two(n) { return (n < 10 ? "0" : "") + n; }
    return two(d.getHours()) + ":" + two(d.getMinutes()) + ":" + two(d.getSeconds());
  }
  function evidenceValue(finding, key) {
    var list = Array.isArray(finding.evidence) ? finding.evidence : [];
    for (var i = 0; i < list.length; i += 1) {
      if (isObject(list[i]) && list[i].key === key) return list[i].value;
    }
    return undefined;
  }

  // ---------------------------------------------------------------------
  // Words

  var LAMP = {
    live: { word: "Live", shape: "circle" },
    warning: { word: "Warning", shape: "triangle" },
    critical: { word: "Critical", shape: "octagon" },
    ended: { word: "Ended", shape: "square" },
    offline: { word: "Offline", shape: "bar" },
    unknown: { word: "Unknown", shape: "ring" },
  };

  var FAILURE_WORDS = {
    timeout: "stopped answering",
    refused: "can't be reached",
    http_error: "answer with an error",
    bad_payload: "send something unreadable",
    frozen: "repeat the same numbers",
    ambiguous: "show several streams; pick one with --stream",
  };

  /** Title and sentence for one finding. `f` is the raw finding plus `status`, `severity` and `text` as the reader sees them. */
  function wordsFor(f, ago) {
    var code = f.code;
    var still = f.still_live === true ? " You're still live." : f.still_live === false ? " The stream isn't reaching the receiver." : "";
    var bps, value;
    switch (code) {
      case "x_statuslamp.transport.low_bitrate":
        bps = evidenceValue(f, "x_statuslamp.transport.bitrate");
        if (f.status === "cleared") return { title: "Bitrate recovered", sentence: "The bitrate recovered " + ago + "." };
        if (typeof bps !== "number") return { title: "Low bitrate", sentence: "The bitrate is low." };
        if (f.severity === "critical" && bps === 0) return { title: "Nothing arriving", sentence: "Connected, but nothing is arriving. Viewers likely see a frozen picture." };
        if (f.severity === "critical") return { title: "Bitrate collapsed", sentence: "Still connected, but the bitrate collapsed to " + rate(bps) + ". Viewers likely see a frozen picture." };
        return { title: "Low bitrate", sentence: "Still live, but the bitrate is low: " + rate(bps) + ". Viewers may see a blocky picture." };
      case "x_statuslamp.transport.packet_loss":
        value = evidenceValue(f, "x_statuslamp.transport.loss_ratio");
        var late = evidenceValue(f, "x_statuslamp.transport.dropped_packets");
        if (f.status === "cleared") return { title: "Packet loss over", sentence: "Packet loss went back to normal " + ago + "." };
        if (f.severity === "critical") return { title: "Packets arriving too late", sentence: "Still connected, but many packets arrive too late to use. The picture is breaking up." };
        return {
          title: "Packet loss",
          sentence: "Still live, but " + (typeof value === "number" ? percent(value) + " of " : "some ") + "packets are lost on the way in" +
            (typeof late === "number" && late > 0 ? " and " + late + " came too late" : "") + ". Viewers may see glitches.",
        };
      case "x_statuslamp.transport.high_rtt":
        value = evidenceValue(f, "x_statuslamp.transport.rtt");
        if (f.status === "cleared") return { title: "Link fast again", sentence: "The round trip went back to normal " + ago + "." };
        return { title: "Slow link", sentence: "Still live, but the link is slow: " + (typeof value === "number" ? millis(value) + " round trip" : "a long round trip") + ". The picture may stutter." };
      case "x_statuslamp.stream.feed_stopped":
        if (f.status === "cleared") {
          var gap = evidenceValue(f, "x_statuslamp.stream.gap_ms");
          return { title: "Feed back", sentence: "The feed came back " + ago + (typeof gap === "number" ? " after a " + duration(gap) + " gap" : "") + "." };
        }
        return { title: "Feed stopped", sentence: "The feed stopped reaching the receiver." };
      case "x_statuslamp.relay.stats_stale":
        value = evidenceValue(f, "x_statuslamp.relay.failure");
        var how = FAILURE_WORDS[value] || "stopped updating";
        if (f.status === "cleared") return { title: "Receiver stats back", sentence: "The receiver's stats are updating again (since " + ago + ")." };
        return { title: "Receiver stats stale", sentence: "The receiver's stats " + how + ". Can't tell whether you're live." };
      default:
        if (own(REGISTRY, code || "")) {
          if (f.status === "cleared") return { title: REGISTRY[code], sentence: REGISTRY[code] + ": back to normal " + ago + "." };
          return { title: REGISTRY[code], sentence: REGISTRY[code] + "." + still };
        }
        return { title: f.text, sentence: f.text + (f.text.slice(-1) === "." ? "" : ".") + (f.status === "cleared" ? " (Over.)" : "") };
    }
  }

  /**
   * One lamp state and one sentence for what a reader holds right now.
   *   reader: a Reader;  nowMs: the reader's own monotonic clock;
   *   extra: { point?: latest sample point, fixGuide?, sourceName? }
   */
  function describe(reader, nowMs, extra) {
    extra = extra || {};
    var latest = reader.latest();
    var view = reader.view(nowMs);
    var guide = extra.fixGuide || DEFAULT_FIX_GUIDE;
    if (!latest) {
      return result("unknown", "Waiting for the first status" + (extra.sourceName ? " from " + extra.sourceName : "") + ".", [], view, undefined, guide);
    }
    var snapshot = latest.snapshot;
    var ageMs = Math.max(0, nowMs - latest.rxMs);
    var generated = parseTime(snapshot.generated);
    // Time between an event in the snapshot and now: measured on the sender's clock up
    // to `generated`, then on ours since receipt. Never our wall clock against theirs.
    function since(text) {
      var t = parseTime(text);
      if (t === undefined || generated === undefined) return undefined;
      return Math.max(0, generated - t) + ageMs;
    }
    function agoText(text) {
      var ms = since(text);
      if (ms === undefined) return "a moment ago";
      return ms < 10000 ? "just now" : duration(ms) + " ago";
    }
    var items = view.findings.map(function (seen, i) {
      var raw = isObject(snapshot.findings[i]) ? snapshot.findings[i] : {};
      var f = {
        code: seen.code, status: seen.status, severity: seen.severity, text: seen.text, known: seen.known,
        still_live: raw.still_live, evidence: raw.evidence, since: raw.since, summary: raw.summary,
        kind: seen.kind, id: seen.id,
      };
      var words = wordsFor(f, agoText(raw.since));
      f.title = words.title;
      f.sentence = words.sentence;
      f.sinceMs = since(raw.since);
      f.fixUrl = fixUrl(seen.code, guide);
      return f;
    });
    var state, sentence, headline;
    if (!view.fresh) {
      state = "unknown";
      sentence = "No news from " + (extra.sourceName || "the status bridge") + " for " + duration(ageMs) + ". Can't tell whether you're live.";
      return result(state, sentence, items, view, undefined, guide, ageMs, latest.validForMs);
    }
    var open = items.filter(function (f) { return f.status === "active"; });
    var worst = null;
    open.forEach(function (f) {
      if (f.severity === "info") return;
      if (!worst || RANK[f.severity] > RANK[worst.severity]) worst = f;
    });
    var live = view.live;
    var stale = items.filter(function (f) { return f.code === "x_statuslamp.relay.stats_stale" && f.status === "active"; })[0];
    if (live === "unknown") {
      state = "unknown";
      if (stale) {
        headline = stale;
        var staleMs = evidenceValue(stale, "x_statuslamp.relay.stale_ms");
        var how = FAILURE_WORDS[evidenceValue(stale, "x_statuslamp.relay.failure")];
        sentence = typeof staleMs === "number" && evidenceValue(stale, "x_statuslamp.relay.failure") !== "ambiguous"
          ? "The receiver's stats stopped updating " + duration(staleMs + ageMs) + " ago. Can't tell whether you're live."
          : "The receiver's stats " + (how || "can't be read") + ". Can't tell whether you're live.";
      } else if (worst) {
        headline = worst;
        sentence = worst.sentence + " Whether the stream is live is unknown.";
      } else {
        sentence = "The sender can't tell whether the stream is live right now.";
      }
    } else if (live === "not_live") {
      var stopped = open.filter(function (f) { return f.code === "x_statuslamp.stream.feed_stopped"; })[0];
      var other = worst && worst.code !== "x_statuslamp.stream.feed_stopped" && worst.severity === "critical" ? worst : null;
      var offFor = since(isObject(snapshot.live) ? snapshot.live.since : null);
      if (other) {
        state = "critical";
        headline = other;
        sentence = other.sentence;
      } else if (stopped) {
        state = "ended";
        headline = stopped;
        sentence = offFor === undefined || offFor < 10000
          ? "The feed just stopped reaching the receiver."
          : "The feed stopped reaching the receiver " + duration(offFor) + " ago.";
      } else {
        state = "offline";
        sentence = offFor === undefined ? "Offline. No feed at the receiver." : "Offline for " + duration(offFor) + ". No feed at the receiver.";
      }
    } else if (worst) {
      state = worst.severity === "critical" ? "critical" : "warning";
      headline = worst;
      sentence = worst.sentence;
    } else {
      state = "live";
      var info = open.filter(function (f) { return f.severity === "info"; })[0];
      var recent = items
        .filter(function (f) { return f.status === "cleared" && f.sinceMs !== undefined && f.sinceMs < 120000; })
        .sort(function (a, b) { return a.sinceMs - b.sinceMs; })[0];
      var point = extra.point;
      var steady = point && typeof point.bitrate_bps === "number"
        ? "Live. The feed is arriving steadily at " + rate(point.bitrate_bps) + "."
        : "Live. Nothing wrong at the receiver.";
      if (info) {
        headline = info;
        sentence = "Live. " + info.sentence;
      } else if (recent) {
        headline = recent;
        sentence = "Live. " + recent.sentence;
      } else {
        sentence = steady;
      }
    }
    return result(state, sentence, items, view, headline, guide, ageMs, latest.validForMs);
  }

  function result(state, sentence, items, view, headline, guide, ageMs, validForMs) {
    var lamp = LAMP[state];
    return {
      state: state,
      word: lamp.word,
      shape: lamp.shape,
      sentence: sentence,
      headline: headline || null,
      fixUrl: headline ? headline.fixUrl : guide.default,
      findings: items,
      checked: view.checked,
      fresh: view.fresh,
      ageMs: ageMs === undefined ? null : ageMs,
      validForMs: validForMs === undefined ? null : validForMs,
      // Stable while nothing meaningful changes: announce to screen readers only when this does.
      key: state + "|" + (headline ? headline.code + "/" + headline.status + "/" + headline.severity : "-"),
    };
  }

  function fixUrl(code, guide) {
    guide = guide || DEFAULT_FIX_GUIDE;
    var url = code && guide.codes && own(guide.codes, code) ? guide.codes[code] : guide.default;
    return /^https?:\/\//i.test(String(url)) ? String(url) : DEFAULT_FIX_GUIDE.default;
  }

  // ---------------------------------------------------------------------
  // Timeline: what changed from one snapshot to the next

  function identity(f) {
    var s = isObject(f.subject) ? f.subject : {};
    return String(f.code) + "|" + String(s.kind) + "|" + String(s.id);
  }

  function Timeline(max) {
    this.max = max || 60;
    this.events = [];
    this.previous = null;
    this.contact = true;
  }

  Timeline.prototype.add = function (event) {
    var last = this.events[0];
    if (last && last.text === event.text && last.level === event.level) return;
    this.events.unshift(event);
    if (this.events.length > this.max) this.events.length = this.max;
  };

  /** Look at one snapshot (from the backlog or live). Returns the events it added. */
  Timeline.prototype.observe = function (snapshot) {
    if (!acceptable(snapshot)) return [];
    var before = this.events.length;
    var prev = this.previous;
    var at = parseTime(snapshot.generated);
    if (at === undefined) at = Date.now();
    if (prev && prev.source.id === snapshot.source.id) {
      if (prev.source.boot === snapshot.source.boot && snapshot.source.seq <= prev.source.seq) return [];
      if (prev.source.boot !== snapshot.source.boot) this.add({ at: at, level: "info", text: "The status bridge restarted" });
    }
    var liveNow = isObject(snapshot.live) ? pick(snapshot.live.state, LIVE_STATES, "unknown") : "unknown";
    var livePrev = prev && isObject(prev.live) ? pick(prev.live.state, LIVE_STATES, "unknown") : null;
    var prevFindings = {};
    if (prev) prev.findings.forEach(function (f) { if (isObject(f)) prevFindings[identity(f)] = f; });
    var self = this;
    var newFindings = {};
    snapshot.findings.forEach(function (f) {
      if (!isObject(f)) return;
      var id = identity(f);
      newFindings[id] = true;
      var old = prevFindings[id];
      var status = pick(f.status, STATUSES, "unknown");
      var severity = pick(f.severity, SEVERITIES, "warning");
      if (old && old.status === f.status && old.severity === f.severity) return;
      if (!old && status === "cleared" && prev) return; // appeared already over: nothing new
      var seen = readFinding(f, true);
      var raw = { code: seen.code, status: status, severity: severity, text: seen.text, still_live: f.still_live, evidence: f.evidence };
      var words = wordsFor(raw, "just now");
      var text;
      var level;
      if (status === "cleared") {
        level = "cleared";
        text = words.title;
        var gap = evidenceValue(f, "x_statuslamp.stream.gap_ms");
        if (f.code === "x_statuslamp.stream.feed_stopped" && typeof gap === "number") text += " after a " + duration(gap) + " gap";
      } else if (status === "unknown") {
        level = "unknown";
        text = "Can't check: " + wordsFor({ code: seen.code, status: "active", severity: severity, text: seen.text, evidence: f.evidence }, "").title.toLowerCase();
      } else {
        level = severity;
        text = words.title + (old && old.status === "active" && RANK[severity] > RANK[old.severity] ? " (worse)" : "");
        var detail = detailFor(f);
        if (detail) text += ": " + detail;
      }
      self.add({ at: parseTime(f.since) || at, level: level, text: text, code: seen.code });
    });
    Object.keys(prevFindings).forEach(function (id) {
      var old = prevFindings[id];
      if (newFindings[id] || old.status === "cleared") return;
      var title = wordsFor(readFindingWords(old), "").title;
      self.add({ at: at, level: "info", text: title + ": no longer reported" });
    });
    if (livePrev !== liveNow) {
      var liveSince = isObject(snapshot.live) ? parseTime(snapshot.live.since) : undefined;
      var text = liveNow === "live" ? "Live" : liveNow === "not_live" ? (livePrev === "live" ? "Feed stopped: not live" : "Not live") : "Can't tell whether the stream is live";
      this.add({ at: liveSince || at, level: liveNow === "live" ? "live" : liveNow === "not_live" ? "offline" : "unknown", text: text });
    }
    this.previous = snapshot;
    return this.events.slice(0, this.events.length - before);
  };

  function readFindingWords(f) {
    var seen = readFinding(f, true);
    return { code: seen.code, status: "active", severity: seen.severity, text: seen.text, evidence: f.evidence };
  }

  function detailFor(f) {
    var bps = evidenceValue(f, "x_statuslamp.transport.bitrate");
    if (typeof bps === "number") return rate(bps);
    var rtt = evidenceValue(f, "x_statuslamp.transport.rtt");
    if (typeof rtt === "number") return millis(rtt) + " round trip";
    var loss = evidenceValue(f, "x_statuslamp.transport.loss_ratio");
    if (typeof loss === "number") return percent(loss) + " lost";
    var failure = evidenceValue(f, "x_statuslamp.relay.failure");
    if (typeof failure === "string") return FAILURE_WORDS[failure] || failure;
    return "";
  }

  /** The reader lost contact (snapshots stopped) or regained it. Client-side events. */
  Timeline.prototype.contactChanged = function (fresh, atWallMs) {
    if (fresh === this.contact) return;
    this.contact = fresh;
    this.add({ at: atWallMs, level: fresh ? "live" : "unknown", text: fresh ? "Status updates resumed" : "Status updates stopped: everything reads unknown" });
  };

  Timeline.prototype.asText = function () {
    return this.events.map(function (e) { return clock(e.at) + "  " + e.level + "  " + e.text; }).join("\n");
  };

  /* Inline SVG for each lamp shape (24 x 24). `.knock` parts take the surface colour. */
  var SHAPES = {
    circle: '<circle cx="12" cy="12" r="10.5" fill="currentColor"/>',
    triangle: '<path d="M12 1.6 23.2 21.4H.8Z" fill="currentColor"/><path class="knock" d="M10.8 8h2.4l-.4 7h-1.6zM12 16.4a1.4 1.4 0 1 1 0 2.8 1.4 1.4 0 0 1 0-2.8z"/>',
    octagon: '<path d="M7.03 1h9.94L23 7.03v9.94L16.97 23H7.03L1 16.97V7.03z" fill="currentColor"/><path class="knock" d="m8.1 6.4 3.9 3.9 3.9-3.9 1.7 1.7-3.9 3.9 3.9 3.9-1.7 1.7-3.9-3.9-3.9 3.9-1.7-1.7 3.9-3.9-3.9-3.9z"/>',
    square: '<rect x="2.5" y="2.5" width="19" height="19" rx="2.5" fill="currentColor"/>',
    bar: '<rect x="1.5" y="8.5" width="21" height="7" rx="3.5" fill="currentColor"/>',
    ring: '<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-dasharray="3.6 2.6"/>' +
      '<path d="M9.4 9.3a2.7 2.7 0 1 1 3.8 2.5c-.8.4-1.2 1-1.2 1.8v.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' +
      '<circle cx="12" cy="17.4" r="1.35" fill="currentColor"/>',
    check: '<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2.4"/>' +
      '<path d="m7 12.4 3.3 3.3L17.2 8.8" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>',
    dot: '<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2.4"/><circle cx="12" cy="12" r="4.5" fill="currentColor"/>',
  };

  /** Shape, word and colour class for a severity or event level (findings and timeline). */
  var LEVELS = {
    critical: { shape: "octagon", word: "Critical", cls: "state-critical" },
    warning: { shape: "triangle", word: "Warning", cls: "state-warning" },
    info: { shape: "dot", word: "Info", cls: "state-ended" },
    cleared: { shape: "check", word: "Over", cls: "state-cleared" },
    unknown: { shape: "ring", word: "Unknown", cls: "state-unknown" },
    live: { shape: "circle", word: "Live", cls: "state-live" },
    offline: { shape: "bar", word: "Not live", cls: "state-offline" },
  };

  function svg(shape, label) {
    return '<svg class="shape" viewBox="0 0 24 24" ' + (label ? 'role="img" aria-label="' + label + '"' : 'aria-hidden="true"') +
      ' focusable="false">' + (SHAPES[shape] || SHAPES.ring) + "</svg>";
  }

  root.StatusLamp = {
    SHAPES: SHAPES,
    LEVELS: LEVELS,
    svg: svg,
    Reader: Reader,
    Timeline: Timeline,
    describe: describe,
    fixUrl: fixUrl,
    format: { rate: rate, duration: duration, millis: millis, percent: percent, clock: clock },
    LAMP: LAMP,
    REGISTRY: REGISTRY,
    DEFAULT_FIX_GUIDE: DEFAULT_FIX_GUIDE,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
