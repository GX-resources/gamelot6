// PolyTrack multiplayer client. main.bundle.js calls PTMP.attach() when a track starts.
(() => {
  const SERVER = window.PTMP_SERVER || 'wss://polytrack.jonstearns00-3.workers.dev';
  const SEND_MS = 66;      // ~15 updates a second
  const DELAY_MS = 150;    // draw others slightly in the past so motion stays smooth
  const peers = new Map(); // id -> { name, colors, track, buf, seen }
  let ws = null, room = '', status = 'Not connected', retry = 0;
  let session = null, lastSend = 0;

  const store = {
    get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };
  const cleanCode = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

  function connect(code) {
    disconnect();
    room = cleanCode(code);
    if (!room) return;
    store.set('ptmp.room', room);
    open();
  }
  function open() {
    status = 'Connecting…';
    const sock = ws = new WebSocket(`${SERVER}/room/${room}`);
    sock.onmessage = e => {
      if (ws !== sock) return;
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'welcome') { status = 'Connected'; retry = 0; send(); }
      else if (m.t === 'leave') peers.delete(m.id);
      else if (m.t === 's' && m.s && m.s.position && m.s.quaternion) {
        const p = peers.get(m.id) || { buf: [] };
        if (p.track !== m.track) p.buf = [];
        p.name = String(m.name || 'Player').slice(0, 24);
        p.colors = String(m.colors || '');
        p.track = m.track;
        p.seen = performance.now();
        p.buf.push({ at: p.seen, s: m.s });
        if (p.buf.length > 20) p.buf.shift();
        peers.set(m.id, p);
      }
      render();
    };
    sock.onclose = e => {
      if (ws !== sock) return;
      peers.clear();
      if (e.code === 4000) { status = 'Room is full (8 players)'; ws = null; }
      else {
        status = 'Can’t reach the server. Retrying…';
        setTimeout(() => { if (ws === sock) open(); }, Math.min(10000, 1000 * 2 ** retry++));
      }
      render();
    };
    render();
  }
  function disconnect() {
    const old = ws; ws = null; room = ''; status = 'Not connected'; peers.clear();
    if (old) old.close();
    store.set('ptmp.room', '');
    render();
  }

  function send() {
    if (!session || !session.last || !ws || ws.readyState !== 1) return;
    lastSend = performance.now();
    const s = { ...session.last, collisionImpulses: [] };
    ws.send(JSON.stringify({ t: 's', track: session.track, name: session.name, colors: session.colors, s }));
  }
  // Keeps you visible to others while you're paused, and drops players who vanished.
  setInterval(() => {
    const now = performance.now();
    if (now - lastSend > 900) send();
    for (const [id, p] of peers) if (now - p.seen > 5000) peers.delete(id);
    render();
  }, 1000);

  const lerp = (a, b, k) => a + (b - a) * k;
  const vec = (a, b, k) => ({ x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), z: lerp(a.z, b.z, k) });
  function quat(a, b, k) {
    const sign = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w < 0 ? -1 : 1;
    const q = { x: lerp(a.x, sign * b.x, k), y: lerp(a.y, sign * b.y, k), z: lerp(a.z, sign * b.z, k), w: lerp(a.w, sign * b.w, k) };
    const n = (q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w) ** 0.5 || 1;
    return { x: q.x / n, y: q.y / n, z: q.z / n, w: q.w / n };
  }
  function sample(buf, at) {
    let i = buf.length - 1;
    while (i > 0 && buf[i].at > at) i--;
    const a = buf[i], b = buf[i + 1];
    if (!b) return a.s;
    const k = Math.max(0, Math.min(1, (at - a.at) / (b.at - a.at || 1)));
    // Don't glide across the map when someone respawns.
    const p = a.s.position, r = b.s.position;
    if ((r.x - p.x) ** 2 + (r.y - p.y) ** 2 + (r.z - p.z) ** 2 > 900) return b.s;
    return {
      ...b.s,
      position: vec(p, r, k),
      quaternion: quat(a.s.quaternion, b.s.quaternion, k),
      wheelPosition: b.s.wheelPosition.map((w, n) => vec(a.s.wheelPosition[n], w, k)),
      wheelQuaternion: b.s.wheelQuaternion.map((w, n) => quat(a.s.wheelQuaternion[n], w, k)),
    };
  }

  window.PTMP = {
    attach(track, profile, parseColors) {
      let callback = null;
      const colorCache = new Map();
      const mine = session = {
        track: track.getId(),
        name: (profile && profile.nickname) || 'Player',
        colors: profile && profile.carColors ? profile.carColors.serialize() : '',
        last: null,
      };
      return {
        addCarUpdateCallback(fn) { callback = fn; },
        sendCarUpdate(state) {
          if (session !== mine) return;
          mine.last = state;
          const now = performance.now();
          if (now - lastSend >= SEND_MS) send();
          if (!callback) return;
          const list = [];
          for (const p of peers.values()) {
            if (p.track !== mine.track) continue;
            if (!colorCache.has(p.colors)) colorCache.set(p.colors, parseColors(p.colors));
            list.push({ carColors: colorCache.get(p.colors), carState: sample(p.buf, now - DELAY_MS) });
          }
          callback(list);
        },
        dispose() { if (session === mine) session = null; callback = null; },
      };
    },
  };

  // ---- panel ----
  const root = document.createElement('div');
  root.id = 'ptmp';
  root.innerHTML = `
    <style>
      #ptmp{position:fixed;left:8px;top:calc(8px + env(safe-area-inset-top,0px));z-index:1000;font-family:ForcedSquare,sans-serif;color:#fff;font-size:20px}
      #ptmp button,#ptmp input{font:inherit;color:#fff;border:0;padding:6px 12px;background:#112052}
      #ptmp button{cursor:pointer}#ptmp button:hover{background:#334b77}
      #ptmp :focus-visible{outline:2px solid #fff}
      #ptmp .box{background:#28346aee;padding:10px;margin-top:4px;width:260px;max-width:calc(100vw - 36px)}
      #ptmp input{width:100%;box-sizing:border-box;text-transform:uppercase;margin-bottom:6px}
      #ptmp ul{list-style:none;margin:8px 0 0;padding:0}#ptmp li{display:flex;justify-content:space-between;gap:8px}
      #ptmp [hidden]{display:none}
    </style>
    <button data-a="toggle">Multiplayer</button>
    <div class="box" hidden>
      <input placeholder="Room code" maxlength="12" aria-label="Room code">
      <button data-a="join">Join</button> <button data-a="create">New room</button> <button data-a="leave">Leave</button>
      <div data-status></div><ul></ul>
    </div>`;
  const $ = s => root.querySelector(s);

  function render() {
    const list = [...peers.values()];
    $('[data-a=toggle]').textContent = room ? `Room ${room} (${list.length + 1})` : 'Multiplayer';
    $('[data-status]').textContent = status === 'Connected' && !list.length ? 'Connected. Share the room code.' : status;
    $('ul').replaceChildren(...list.map(p => {
      const s = p.buf[p.buf.length - 1].s, li = document.createElement('li');
      const name = document.createElement('span'), info = document.createElement('span');
      name.textContent = p.name;
      info.textContent = !session || p.track !== session.track ? 'other track'
        : s.finishFrames != null ? (s.finishFrames / 1000).toFixed(3) + 's'
        : `CP ${s.nextCheckpointIndex}, ${Math.round(s.speedKmh)} km/h`;
      li.append(name, info);
      return li;
    }));
  }

  root.addEventListener('click', e => {
    const a = e.target.dataset && e.target.dataset.a;
    if (!a) return;
    const input = $('input');
    if (a === 'toggle') $('.box').hidden = !$('.box').hidden;
    if (a === 'join') connect(input.value);
    if (a === 'create') { input.value = Math.random().toString(36).slice(2, 7).toUpperCase(); connect(input.value); }
    if (a === 'leave') disconnect();
    e.target.blur(); // so Space/Enter go back to the game
  });
  // Typing a code must not drive the car.
  for (const type of ['keydown', 'keyup']) {
    root.addEventListener(type, e => {
      e.stopPropagation();
      if (type === 'keydown' && e.key === 'Enter' && e.target.tagName === 'INPUT') { connect(e.target.value); e.target.blur(); }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.body.appendChild(root);
    const code = cleanCode(new URLSearchParams(location.search).get('room')) || store.get('ptmp.room');
    if (code) { $('input').value = code; connect(code); }
    render();
  });
})();
