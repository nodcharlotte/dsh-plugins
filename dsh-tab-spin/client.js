/**
 * Tab whale spinner (client half).
 *
 * The browser tab's whale is nothing but two static `<link rel="icon">`
 * elements in the page head (`favicon.svg` for the light scheme,
 * `favicon-dark.svg` for the dark one). This module never changes what the
 * whale looks like at rest: it only re-points those links at a rotated copy of
 * the very same artwork while the Session shown in this tab is running, and
 * puts the original `href` strings back the moment it stops.
 *
 * Frames are built from the shipped SVG text — the path data is reused
 * verbatim, wrapped in one `<g transform="rotate(deg 25 25)">` — so the tab
 * icon and the static icon are the same drawing at the same size. There is no
 * scaling: the requested behaviour is a pure rotation, and the only visible
 * side effect is that the two extreme corners of the glyph can be shaved by
 * about one pixel at the 45° frames, at the 16px size the browser renders.
 *
 * The frame clock lives in a Worker. A hidden tab clamps the page's own
 * `setInterval` to about one tick per second, which is exactly the case this
 * plugin exists for (the tab strip keeps showing the icon while another tab is
 * in front), so the ticks are produced off the page's timer queue. If a Worker
 * cannot be created or never answers — a strict `worker-src` CSP, for example
 * — the spinner falls back to a page timer and says so in the diagnostics.
 *
 * One spinner exists per page even if this module is applied more than once
 * (a dev reload, a second registration): the clock lives on `window` under a
 * symbol key, and every tick carries its own generation token so a stale clock
 * can never keep painting after it was stopped.
 *
 * `window.__dshTabSpin` mirrors the live state for diagnosis; it holds no
 * user data and is recreated on every page load.
 *
 * @module @local/dsh-tab-spin/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-tab-spin',
  factory(require) {
    const React = require('react');

    /** Degrees advanced per frame: one 15° step, clockwise (24 frames per turn). */
    const STEP_DEGREES = 15;
    /** Time each frame stays on screen; 24 frames make one 1.68s revolution. */
    const FRAME_MS = 70;
    /** Centre of the shipped 50x50 favicon viewBox, in viewBox units. */
    const CENTER = 25;
    /** Set true to obey the OS "reduce motion" preference and never spin. */
    const RESPECT_REDUCED_MOTION = false;
    /** How long to wait for the Worker's first tick before falling back. */
    const WORKER_PROBE_MS = 400;
    /** Console tag for the rare failure. */
    const TAG = '[tab-spin]';
    /** Page-wide slot for the one spinner, so a repeated apply shares it. */
    const REGISTRY = Symbol.for('@local/dsh-tab-spin/spinner');

    /**
     * Worker source: a plain frame clock with no DOM access. It only posts one
     * message per frame; the page owns every pixel.
     */
    const WORKER_SOURCE = `let id;onmessage=(e)=>{if(e.data==='start'){clearInterval(id);id=setInterval(()=>postMessage(1),${FRAME_MS})}else{clearInterval(id);id=undefined}}`;

    /** Favicon source text, cached per absolute URL. */
    const sources = new Map();

    /**
     * A fresh diagnostic record.
     * @returns the counters `window.__dshTabSpin` exposes.
     */
    function freshDiagnostics() {
      return {
        state: 'idle',
        error: null,
        source: null,
        frames: 0,
        frame: 0,
        ticks: 0,
        starts: 0,
        stops: 0,
        rate: 0,
        gap: 0,
        lastTickAt: 0,
        startedAt: 0,
        instances: 0,
        href: null,
        session: null,
        running: false,
        runningCount: 0,
        runningIds: [],
      };
    }

    /**
     * Record one failure in the diagnostic record and the console.
     * @param diagnostics - the shared record.
     * @param message - what went wrong.
     * @param error - the underlying error, when there is one.
     */
    function fail(diagnostics, message, error) {
      diagnostics.state = 'error';
      diagnostics.error = error === undefined ? message : `${message}: ${String(error)}`;
      console.warn(TAG, diagnostics.error);
    }

    /**
     * Read one favicon SVG as text, once per URL.
     * @param url - absolute URL of the icon the page booted with.
     * @returns the SVG source text.
     */
    function sourceOf(url) {
      let pending = sources.get(url);
      if (pending === undefined) {
        pending = window
          .fetch(url, { credentials: 'same-origin', cache: 'force-cache' })
          .then((response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.text();
          })
          .catch((error) => {
            // Do not cache the failure: the next turn may be online again.
            sources.delete(url);
            throw error;
          });
        sources.set(url, pending);
      }
      return pending;
    }

    /**
     * Build every rotation step of one SVG, clockwise, without scaling.
     * @param source - the shipped favicon SVG text.
     * @returns one `data:` URL per step, in rotation order.
     */
    function buildFrames(source) {
      const open = source.indexOf('>', source.indexOf('<svg'));
      const close = source.lastIndexOf('</svg>');
      if (open < 0 || close < open) throw new Error('unexpected favicon markup');
      const head = source.slice(0, open + 1);
      const body = source.slice(open + 1, close);
      const frames = [];
      for (let degrees = 0; degrees < 360; degrees += STEP_DEGREES) {
        const svg = `${head}<g transform="rotate(${degrees} ${CENTER} ${CENTER})">${body}</g></svg>`;
        frames.push(`data:image/svg+xml,${encodeURIComponent(svg)}`);
      }
      return frames;
    }

    /**
     * Every favicon link currently in the page head.
     * @returns the live `<link rel="icon">` elements.
     */
    function iconLinks() {
      return Array.from(document.querySelectorAll('link[rel~="icon"]'));
    }

    /**
     * The icon link the browser is actually using for the current scheme.
     * @param links - every favicon link.
     * @returns the matching link, or the first one.
     */
    function activeLink(links) {
      for (const link of links) {
        const media = link.getAttribute('media');
        if (media === null || media === '' || window.matchMedia(media).matches) return link;
      }
      return links[0] ?? null;
    }

    /**
     * Owns the one running rotation: the clock, the frames, and the exact
     * `href` strings to put back. Every `start` is idempotent and every `stop`
     * restores the page's own icons.
     * @param diagnostics - the shared diagnostic record.
     * @returns start/stop handles.
     */
    function createSpinner(diagnostics) {
      /** Page-timer handle, used when no Worker is available. */
      let timer;
      /** The Worker clock, kept alive across spins. */
      let worker;
      /** The Worker's blob URL. */
      let workerUrl;
      /** One-shot check that the Worker really answers. */
      let probe;
      /** `{ link, href }` of each icon link as it was before the spin. */
      let saved = [];
      /** Pre-built frames for the active scheme. */
      let frames = [];
      /** Index of the frame on screen. */
      let index = 0;
      /** Bumped by every start and stop; a stale tick sees a mismatch. */
      let generation = 0;
      /** Colour-scheme listener while spinning. */
      let schemeQuery;
      /** Its handler. */
      let onSchemeChange;

      /** Put the page's own icon links back, exactly as they were. */
      function restore() {
        const entries = saved;
        saved = [];
        for (const entry of entries) {
          if (entry.href === null) entry.link.removeAttribute('href');
          else entry.link.setAttribute('href', entry.href);
        }
      }

      /** Show the current frame on every icon link (both schemes). */
      function paint() {
        const frame = frames[index];
        if (frame === undefined) return;
        for (const link of iconLinks()) link.setAttribute('href', frame);
        diagnostics.frame = index;
        diagnostics.href = `${frame.slice(0, 40)}…`;
      }

      /**
       * Advance one step, clockwise.
       * @param token - the generation that owns this clock.
       */
      function tick(token) {
        if (token !== generation) return;
        index = (index + 1) % frames.length;
        diagnostics.ticks += 1;
        const now = Date.now();
        diagnostics.gap = diagnostics.lastTickAt === 0 ? 0 : now - diagnostics.lastTickAt;
        diagnostics.lastTickAt = now;
        diagnostics.rate = Math.round((diagnostics.ticks * 1000) / Math.max(1, now - diagnostics.startedAt));
        paint();
      }

      /**
       * Drop the page timer and the Worker probe.
       * @returns nothing.
       */
      function stopClocks() {
        if (timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
        if (probe !== undefined) {
          window.clearTimeout(probe);
          probe = undefined;
        }
        if (worker !== undefined) {
          worker.onmessage = null;
          worker.postMessage('stop');
        }
      }

      /**
       * Run the frames on the page's own timer (the throttled fallback).
       * @param token - the generation that owns this clock.
       * @returns nothing.
       */
      function startPageTimer(token) {
        diagnostics.source = 'timer';
        timer = window.setInterval(() => tick(token), FRAME_MS);
      }

      /**
       * Get (or create) the Worker clock.
       * @returns the Worker, or undefined when the page refuses one.
       */
      function ensureWorker() {
        if (worker !== undefined) return worker;
        try {
          workerUrl = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
          worker = new Worker(workerUrl);
          return worker;
        } catch (error) {
          fail(diagnostics, 'worker unavailable, using a page timer', error);
          worker = undefined;
          return undefined;
        }
      }

      /**
       * Start the frame clock, preferring the Worker.
       * @param token - the generation that owns this clock.
       * @returns nothing.
       */
      function startClocks(token) {
        const clock = ensureWorker();
        if (clock === undefined) {
          startPageTimer(token);
          return;
        }
        diagnostics.source = 'worker';
        clock.onmessage = () => tick(token);
        clock.postMessage('start');
        // A CSP or a broken Worker fails silently: if no tick arrives shortly,
        // swap in the page timer so the icon still moves (slower when hidden).
        const before = diagnostics.ticks;
        probe = window.setTimeout(() => {
          probe = undefined;
          if (token !== generation) return;
          if (diagnostics.ticks !== before) return;
          fail(diagnostics, 'worker produced no frames, using a page timer');
          worker.onmessage = null;
          worker.postMessage('stop');
          startPageTimer(token);
        }, WORKER_PROBE_MS);
      }

      /** Stop spinning and restore the static whale. */
      function stop() {
        generation += 1;
        diagnostics.stops += 1;
        stopClocks();
        if (schemeQuery !== undefined && onSchemeChange !== undefined) {
          schemeQuery.removeEventListener('change', onSchemeChange);
        }
        schemeQuery = undefined;
        onSchemeChange = undefined;
        restore();
        diagnostics.state = 'idle';
        diagnostics.source = null;
        diagnostics.frames = 0;
        diagnostics.frame = 0;
        diagnostics.href = null;
      }

      /** Start spinning from the current scheme's own favicon. */
      async function start() {
        stop();
        diagnostics.starts += 1;
        const mine = generation;
        if (RESPECT_REDUCED_MOTION && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          diagnostics.state = 'reduced-motion';
          return;
        }

        const links = iconLinks();
        if (links.length === 0) {
          fail(diagnostics, 'no <link rel="icon"> in the page head');
          return;
        }
        const link = activeLink(links);
        if (link === null) {
          fail(diagnostics, 'no active favicon link');
          return;
        }
        const href = link.getAttribute('href');
        if (href === null || href.startsWith('data:')) {
          fail(diagnostics, `unusable favicon href ${String(href)}`);
          return;
        }

        let source;
        try {
          source = await sourceOf(new URL(href, document.baseURI).href);
        } catch (error) {
          fail(diagnostics, 'cannot read the favicon', error);
          return;
        }
        if (mine !== generation) return;

        frames = buildFrames(source);
        index = 0;
        saved = links.map((each) => ({ link: each, href: each.getAttribute('href') }));
        diagnostics.ticks = 0;
        diagnostics.lastTickAt = 0;
        diagnostics.startedAt = Date.now();
        // Arm the clock before the first paint: a stop() that lands in between
        // then owns a real handle instead of leaving one behind.
        startClocks(mine);
        if (mine !== generation) {
          stopClocks();
          restore();
          return;
        }
        paint();
        diagnostics.state = 'spinning';
        diagnostics.frames = frames.length;

        schemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
        onSchemeChange = () => {
          void start();
        };
        schemeQuery.addEventListener('change', onSchemeChange);
      }

      /** Drop the Worker for good (plugin teardown). */
      function dispose() {
        stop();
        if (worker !== undefined) {
          worker.terminate();
          worker = undefined;
        }
        if (workerUrl !== undefined) {
          URL.revokeObjectURL(workerUrl);
          workerUrl = undefined;
        }
      }

      return { start, stop, dispose };
    }

    /**
     * Take the page-wide spinner, creating it on the first apply.
     * @returns the shared entry.
     */
    function entry() {
      const existing = window[REGISTRY];
      if (existing !== undefined) return existing;
      const diagnostics = freshDiagnostics();
      const created = { diagnostics, spinner: createSpinner(diagnostics), instances: 0 };
      window[REGISTRY] = created;
      window.__dshTabSpin = diagnostics;
      return created;
    }

    /** The one spinner and its counters for this page. */
    const shared = entry();
    shared.instances += 1;

    /** The shared diagnostic record. */
    const diagnostics = shared.diagnostics;
    diagnostics.instances = shared.instances;

    /** The shared spinner. */
    const spinner = shared.spinner;

    /**
     * Whether *any* Session is running — this tab's Session, a sibling in
     * another workspace, or a subagent. The tab icon is a frame-wide activity
     * light, not a per-view one: it keeps turning while work is happening
     * anywhere in this Host, and stops only when nothing is running.
     * @param state - the Session list snapshot.
     * @returns true while at least one Session is running.
     */
    function selectRunning(state) {
      const ids = [];
      for (const id of Object.keys(state.byId)) {
        const row = state.byId[id];
        if (row !== undefined && row.running === true) ids.push(id);
      }
      diagnostics.session = ids[0] ?? null;
      diagnostics.runningIds = ids;
      diagnostics.runningCount = ids.length;
      return ids.length > 0;
    }

    /**
     * Invisible occupant: owns the rotation for as long as any Session runs.
     * @param props - standard slot props; `useSessions` is the only one used.
     * @returns no content.
     */
    function TabSpin(props) {
      const running = props.useSessions(selectRunning);
      diagnostics.running = running;
      React.useEffect(() => {
        if (!running) return undefined;
        void spinner.start();
        return () => {
          spinner.stop();
        };
      }, [running]);
      return null;
    }

    /**
     * Guard against a slot that does not hand out `useSessions`, so the
     * failure is recorded instead of thrown.
     * @param props - the slot's standard props.
     * @returns the spinner occupant, or nothing.
     */
    function TabSpinSeat(props) {
      if (typeof props.useSessions !== 'function') {
        fail(diagnostics, 'this slot does not provide useSessions');
        return null;
      }
      return React.createElement(TabSpin, props);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // Leaving the plugin (disable, uninstall, page unload) must never leave
        // a data: URL behind on the page's own icon links, nor a live Worker.
        ctx.effect(() => () => spinner.dispose(), 'tab-spin: restore the favicon');
        ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'tab-spin', order: 100 },
          TabSpinSeat,
        ));
      },
    };
  },
});
