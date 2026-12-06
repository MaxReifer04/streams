const BaseLoader = Hls.DefaultConfig.loader;

class WorkerLoader extends BaseLoader {
  constructor(cfg) {
    super(cfg);
    this.stats = {
      aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0,
      bwEstimate: 0, retryDelay: 0, ttl: 0,
      loading: { start: 0, first: 0, end: 0 },
      parsing: { start: 0, end: 0 },
      buffering: { start: 0, first: 0, end: 0 },
    };
  }
  abort() { try { this.ctl?.abort(); } catch {} }
  destroy() { this.abort(); }

  load(ctx, cfg, cb) {
    const ctl = new AbortController();
    this.ctl = ctl;
    this.stats.loading.start = performance.now();
    fetch(ctx.url, { signal: ctl.signal })
      .then(async r => {
        if (!r.ok) {
          const err = new Error("http " + r.status);
          err.status = r.status;
          throw err;
        }
        const buf = await r.arrayBuffer();
        this.stats.loading.end = performance.now();
        this.stats.loaded = buf.byteLength;
        return buf;
      })
      .then(buf => new Promise((res, rej) => {
        const id = crypto.randomUUID();
        const onMsg = e => {
          if (e.data.id !== id) return;
          worker.removeEventListener("message", onMsg);
          e.data.ok ? res(e.data.data) : rej(new Error(e.data.err));
        };
        worker.addEventListener("message", onMsg);
        worker.postMessage({ id, buf }, [buf]);
      }))
      .then(ts => {
        this.stats.total = ts.length;
        this.stats.parsing.start = this.stats.parsing.end = performance.now();
        cb.onSuccess({ url: ctx.url, data: ts }, this.stats, ctx, null);
      })
      .catch(err => {
        if (ctl.signal.aborted) return;
        cb.onError({ code: err.status || 0, text: String(err.message || err) }, ctx, null);
      });
  }
}

const worker = new Worker(new URL("./unwrap-worker.js", import.meta.url), { type: "module" });

const NETWORK_BACKOFF = [1000, 2000, 4000, 8000, 15000];

export function createPlayer(video, hooks = {}) {
  let hls = null;
  let netTries = 0;
  let mediaTries = 0;
  let levelFails = 0;
  let userSeekAt = 0;
  let programmaticAt = 0;

  const status = t => hooks.onStatus?.(t);
  const log = t => hooks.onLog?.(t);

  function seekTo(t) {
    programmaticAt = performance.now();
    video.currentTime = t;
  }

  const onSeeking = () => {
    if (performance.now() - programmaticAt > 500) userSeekAt = performance.now();
  };
  video.addEventListener("seeking", onSeeking);

  function destroy() {
    if (!hls) return;
    hls.destroy();
    hls = null;
    video.removeAttribute("src");
    video.load();
    netTries = mediaTries = levelFails = 0;
  }

  function recoverFatal(data) {
    const code = data.response?.code;

    // A 404 means the segment or playlist aged out. Waiting only makes it worse.
    if (code === 404) {
      if (data.details === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        if (data.frag) {
          log("404 on segment — jumping to edge");
          hls.startLoad();
          return;
        }
        if (++levelFails >= 2) {
          levelFails = 0;
          log("playlist gone — asking for a fresh key");
          status("Stream link expired, refreshing");
          hooks.onExpired?.();
          return;
        }
        hls.startLoad();
        return;
      }
    }

    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      const wait = NETWORK_BACKOFF[Math.min(netTries++, NETWORK_BACKOFF.length - 1)];
      status(`Network problem, retrying in ${wait / 1000}s`);
      log(`network fatal / ${data.details} / retry ${netTries}`);
      setTimeout(() => hls && hls.startLoad(), wait);
      return;
    }

    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      if (mediaTries === 0) { mediaTries++; status("Recovering media"); hls.recoverMediaError(); return; }
      if (mediaTries === 1) { mediaTries++; status("Swapping audio codec"); hls.swapAudioCodec(); hls.recoverMediaError(); return; }
      status("Media unrecoverable — reopen the stream");
      return;
    }

    status("Fatal: " + data.details);
  }

  function play(url, label) {
    destroy();
    video.volume = Number(localStorage.getItem("vol") ?? 1);
    video.muted = localStorage.getItem("muted") === "1";
    status("Connecting " + label);
    video.playbackRate = 1;
    video.defaultPlaybackRate = 1;

    // Consume the tap gesture before anything async so iOS keeps autoplay unlocked.
    video.play().catch(() => {});

    if (!Hls.isSupported()) {
      video.src = url;
      video.play().catch(() => {});
      status("Native playback");
      return;
    }

    hls = new Hls({
      fLoader: WorkerLoader,
      lowLatencyMode: true,
      liveSyncDurationCount: 2,
      maxLiveSyncPlaybackRate: 1.0,
      liveMaxLatencyDurationCount: 4,
      maxBufferLength: 20,
      backBufferLength: 30,
      maxBufferSize: 60 * 1000 * 1000,
      startFragPrefetch: true,
      maxStarvationDelay: 4,
      nudgeMaxRetry: 6,
    });

    const kick = () => { if (video.paused) video.play().catch(() => {}); };

    hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
    const onRate = () => { if (video.playbackRate !== 1) video.playbackRate = 1; }; 
    video.addEventListener("ratechange", onRate);

    // Correct the bogus startup latency instead of letting the rate cap chase it.
    hls.on(Hls.Events.LEVEL_UPDATED, () => {
      if (!hls.liveSyncPosition) return;
      if (performance.now() - userSeekAt < 15000) return;
      if (Math.abs(video.currentTime - hls.liveSyncPosition) > 6) seekTo(hls.liveSyncPosition);
    });

    hls.on(Hls.Events.MANIFEST_PARSED, (_, d) => hooks.onLevels?.(d.levels, hls));
    hls.on(Hls.Events.LEVEL_SWITCHED, (_, d) => hooks.onLevel?.(d.level));
    hls.on(Hls.Events.FRAG_LOADED, () => {
      netTries = 0;
      levelFails = 0;
      status("Playing");
      kick();
    });
    hls.on(Hls.Events.ERROR, (_, d) => {
      log(`${d.type} / ${d.details}${d.response ? " / http " + d.response.code : ""}`);
      if (d.fatal) recoverFatal(d);
    });

    video.addEventListener("canplay", kick, { once: true });
    hls.attachMedia(video);
  }

  return {
    play,
    destroy,
    goLive() { if (hls?.liveSyncPosition) seekTo(hls.liveSyncPosition); },
    setLevel(i) { if (hls) hls.currentLevel = i; },
  };
}
