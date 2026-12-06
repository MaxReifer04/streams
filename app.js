import { createPlayer } from "./player.js";

const SITE = "https://tim-streams.com";
const CDN = "https://tims-001.servehttp.com";
const LEAGUE = {"1:2":"laliga","1:4":"ligue1","1:5":"seriea","1:6":"mls","1:20":"argentina","1:22":"ligamx","2:2":"flo","7:1":"nba","8:1":"nfl","8:2":"ncaaf","11:1":"nhl"};

const $ = id => document.getElementById(id);
const DEBUG = new URLSearchParams(location.search).has("debug");
const KEY_CACHE = "keycache";

const video = $("v");
const logEl = $("log");
const statusEl = $("status");
const quality = $("quality");
const qualityWrap = $("qualityWrap");
const goLiveBtn = $("goLive");

const setStatus = t => { statusEl.textContent = t; };
const log = t => { logEl.textContent += t + "\n"; logEl.scrollTop = 1e9; };

if (DEBUG) logEl.hidden = false;
$("debugBtn").onclick = () => { logEl.hidden = !logEl.hidden; };

let expiredAt = 0;

async function onExpired() {
  if (!current) return;
  if (performance.now() - expiredAt < 10000) return;  // don't thrash
  expiredAt = performance.now();
  setStatus("Refreshing stream link…");
  const meta = events.find(e => e.slug === current);
  const key = await probeKey(current, meta, true);
  if (!key) { setStatus("Link expired — tap the game again"); return; }
  log("re-key " + key);
  player.play(`${CDN}/main/${encodeURIComponent(key)}.m3u8`, key);
}

const player = createPlayer(video, {
  onStatus: setStatus,
  onLog: log,
  onExpired,
  onLevels(levels) {
    quality.innerHTML = '<option value="-1">Auto</option>' +
      levels.map((l, i) => `<option value="${i}">${l.height ? l.height + "p" : Math.round(l.bitrate / 1000) + "k"}</option>`).join("");
    qualityWrap.hidden = levels.length < 2;
  },
  onLevel(i) { quality.value = String(i); },
});

quality.onchange = () => player.setLevel(Number(quality.value));
goLiveBtn.onclick = () => player.goLive();

video.onvolumechange = () => {
  localStorage.setItem("vol", video.volume);
  localStorage.setItem("muted", video.muted ? "1" : "0");
};

/* deep link + shortcuts */
function fromHash() {
  const m = location.hash.match(/watch=([^&]+)/);
  if (m) playSlug(decodeURIComponent(m[1]));
}
addEventListener("hashchange", fromHash);

addEventListener("keydown", e => {
  if (e.target.matches("input,select,textarea")) return;
  if (e.key === " ") { e.preventDefault(); video.paused ? video.play() : video.pause(); }
  if (e.key === "f") $("full").click();
  if (e.key === "m") video.muted = !video.muted;
  if (e.key === "l") player.goLive();
});

$("full").onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else video.requestFullscreen?.();
};
$("pip").onclick = () => {
  if (document.pictureInPictureElement) document.exitPictureInPicture();
  else video.requestPictureInPicture?.();
};

/* keys */
const cachedKeys = () => { try { return JSON.parse(localStorage.getItem(KEY_CACHE)) || {}; } catch { return {}; } };
const saveKey = (slug, key) => {
  const m = cachedKeys(); m[slug] = key;
  localStorage.setItem(KEY_CACHE, JSON.stringify(m));
};

function candidates(slug, meta) {
  const out = [];
  const push = v => { if (v && !out.includes(v)) out.push(v); };
  const id = (slug.match(/(\d{5,})$/) || [])[1];
  const league = meta ? LEAGUE[meta.genre + ":" + meta.sub] : null;
  if (slug.startsWith("nfl-redzone")) push("nflredzone-usa");
  if (slug.startsWith("espndeportes")) push("espndeportes-usa");
  if (slug.startsWith("bein")) push("beinsports-usa");
  if (id && league) { push(`${league}-${id}`); push(`${league}-${id}-daznfr`); }
  push(slug); push(`${slug}-usa`);
  push(slug.replace(/-/g, "")); push(slug.replace(/-/g, "") + "-usa");
  return out;
}

async function probeKey(slug, meta, force = false) {
  const known = force ? null : cachedKeys()[slug];
  const list = known ? [known, ...candidates(slug, meta)] : candidates(slug, meta);
  for (const c of list) {
    try {
      const r = await fetch(`${CDN}/main/${encodeURIComponent(c)}.m3u8`, { cache: "no-store" });
      if (!r.ok) continue;
      if ((await r.text()).startsWith("#EXTM3U")) { saveKey(slug, c); return c; }
    } catch {}
  }
  return null;
}

let current = null;

async function playSlug(slug, meta) {
  $("stage").hidden = false;
  current = slug;
  if (location.hash !== "#watch=" + encodeURIComponent(slug))
    history.replaceState(null, "", "#watch=" + encodeURIComponent(slug));
  setStatus("Resolving…");
  const key = await probeKey(slug, meta);
  if (!key) { setStatus("No key for this event — paste one above"); return; }
  log("key " + key);
  player.play(`${CDN}/main/${encodeURIComponent(key)}.m3u8`, key);
  video.scrollIntoView({ behavior: "smooth", block: "start" });
}

/* list */
const fmt = iso => {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
};

let events = [];

function render(filter = "") {
  const listEl = $("list");
  listEl.setAttribute("aria-busy", "false");
  const q = filter.trim().toLowerCase();
  const shown = events.filter(e => !q || e.name.toLowerCase().includes(q));
  if (!shown.length) { listEl.innerHTML = '<p class="muted">Nothing matches.</p>'; return; }

  const groups = new Map();
  for (const e of shown) {
    if (!groups.has(e.group)) groups.set(e.group, []);
    groups.get(e.group).push(e);
  }

  listEl.innerHTML = [...groups].map(([group, items]) => `
    <h2>${group}</h2>
    <ul>${items.map(e => `
      <li>
        <button data-slug="${encodeURIComponent(e.slug)}">${e.name}</button>
        <div class="tags">
          ${e.live ? '<span class="tag live">LIVE</span>' : ""}
          ${e.time ? `<span class="tag">${fmt(e.time)}</span>` : ""}
          <span class="tag">${e.feeds} feed${e.feeds === 1 ? "" : "s"}</span>
        </div>
      </li>`).join("")}</ul>`).join("");

  for (const b of listEl.querySelectorAll("button[data-slug]")) {
    b.onclick = () => {
      const e = events.find(x => encodeURIComponent(x.slug) === b.dataset.slug);
      playSlug(e.slug, e.meta);
    };
  }
}

$("q").oninput = e => render(e.target.value);

async function loadList() {
  try {
    const r = await fetch(`${SITE}/api/live-upcoming`, { cache: "no-store" });
    if (!r.ok) throw new Error("http " + r.status);
    const j = await r.json();
    const items = j.events || j.items || j.data || [];
    events = items.map(x => ({
      slug: String(x.url || x.slug || "").split("/").filter(Boolean).pop(),
      name: String(x.name || x.slug || ""),
      time: x.time,
      live: x.time ? new Date(x.time) <= new Date() : true,
      feeds: (x.streams || []).length,
      group: j.genres?.find?.(g => g.id === x.genre)?.name || "Other",
      meta: { genre: x.genre, sub: x.sub_genre },
    })).filter(e => e.slug);
    render();
  } catch (e) {
    $("list").innerHTML = `<p class="muted">List failed: ${e.message}</p>`;
    $("list").setAttribute("aria-busy", "false");
  }
}

$("playKey").onclick = () => {
  const k = $("key").value.trim();
  if (k) playSlug(k, null);
};

$("build").textContent = "__BUILD__";

loadList();
fromHash();

/* PWA */
if ("serviceWorker" in navigator)
  navigator.serviceWorker.register("sw.js").catch(() => {});
