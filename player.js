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
        if (!r.ok) throw new Error("http " + r.status);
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
        cb.onError({ code: 0, text: String(err.message || err) }, ctx, null);
      });
  }
}

const worker = new Worker(new URL("./unwrap-worker.js", import.meta.url), { type: "module" });

const NETWORK_BACKOFF = [1000, 2000, 4000, 8000, 15000];

export function createPlayer(video, hooks = {}) {
  let hls = null;
  let netTries = 0;
  let mediaTries = 0;

  const status = t => hooks.onStatus?.(t);
  const log = t => hooks.onLog?.(t);

  function destroy() {
    if (!hls) return;
    hls.destroy();
    hls = null;
    video.removeAttribute("src");
    video.load();
    netTries = mediaTries = 0;
  }

  function recoverFatal(data) {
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

    if (!Hls.isSupported()) {
      video.src = url;
      status("Native playback");
      return;
    }

 hls = new Hls({
  fLoader: WorkerLoader,
  lowLatencyMode: true,
  liveSyncDurationCount: 3,
  maxBufferLength: 20,
  backBufferLength: 30,
  maxLiveSyncPlaybackRate: 1.3,
  startFragPrefetch: true,
});

    hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
    hls.on(Hls.Events.MANIFEST_PARSED, (_, d) => hooks.onLevels?.(d.levels, hls));
    hls.on(Hls.Events.LEVEL_SWITCHED, (_, d) => hooks.onLevel?.(d.level));
    hls.on(Hls.Events.FRAG_LOADED, () => { netTries = 0; status("Playing"); });
    hls.on(Hls.Events.ERROR, (_, d) => {
      log(`${d.type} / ${d.details}${d.response ? " / http " + d.response.code : ""}`);
      if (d.fatal) recoverFatal(d);
    });

    hls.attachMedia(video);
  }

  return {
    play,
    destroy,
    goLive() { if (hls?.liveSyncPosition) video.currentTime = hls.liveSyncPosition; },
    setLevel(i) { if (hls) hls.currentLevel = i; },
  };
}
