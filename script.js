/* ============================================================================
   PORTALTAB :: script.js
   Two-window physics sandbox. Each page instance is an independent physics
   world; instances discover each other over BroadcastChannel, detect
   side-by-side placement via shared desktop geometry, and hand off the ball
   across the common edge preserving velocity and vertical alignment.

   CHECKPOINT MAP
   CP1  Physics & Peer Discovery: update() (delta-time bounce physics),
        pointerdown/up flick launch, 'hello'/'hb' peer discovery, HUD states
   CP2  Portal Handoff & Heartbeat: getScreenBounds() + sideBySide() detect
        left/right adjacency with vertical-overlap validation; onHandoff()
        transfers ball state (deduped via inTransit flag); heartbeat sweep
        (500ms pings, 2s expiry) reverts glowing edges to walls.
============================================================================= */
'use strict';

(function () {
  /* ------------------------------------------------------------------ *
   * 0 · CONFIG
   * ------------------------------------------------------------------ */
  const BALL_R = 13;
  const CHANNEL = 'portaltab-sync';
  const HEARTBEAT_MS = 500;          // ping cadence
  const PEER_EXPIRY_MS = 2000;      // ~1–2s heartbeat timeout
  const ADJ_TOLERANCE_PX = 48;      // how much gap/overlap we still call "edge-to-edge"
  const MIN_OVERLAP_FRAC = 0.4;     // required vertical overlap for a portal

  /* ------------------------------------------------------------------ *
   * 1 · STATE
   * ------------------------------------------------------------------ */
  const selfId = (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : 'w-' + Math.random().toString(36).slice(2, 10);

  let ball = { x: 0, y: 0, vx: 0, vy: 0, present: false, inTransit: false };
  const peers = new Map();          // id -> { lastSeen, bounds, alive }
  let channel = null;

  const els = {};
  ['arena', 'ball', 'glow-left', 'glow-right',
   'hud-id', 'hud-peer', 'hud-portal', 'hud-speed',
   'btn-spawn', 'btn-clear', 'toast-region'].forEach(function (id) {
    els[id] = document.getElementById(id);
  });

  function toast(msg, kind) {
    if (!els['toast-region']) return;
    const t = document.createElement('div');
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.textContent = msg;
    els['toast-region'].appendChild(t);
    setTimeout(function () { if (t.parentNode) t.remove(); }, 3200);
  }

  /* ------------------------------------------------------------------ *
   * 2 · SCREEN GEOMETRY  (README Q1: chrome offset + y re-alignment)
   * ------------------------------------------------------------------ */
  function getScreenBounds() {
    // The window chrome (title bar + address bar) sits ABOVE innerHeight;
    // screenX/screenY refer to the content box on most platforms, but to be
    // safe we compute the chrome offset the way the brief suggests:
    const chromeOffset = Math.max(0, window.outerHeight - window.innerHeight);
    return {
      id: selfId,
      x: window.screenX,
      y: window.screenY + chromeOffset,
      width: window.innerWidth,
      height: window.innerHeight,
      ts: Date.now()
    };
  }

  /**
   * Is `peer` placed immediately to our left or right, sharing a common
   * vertical band? Returns { side, yDelta } or null.
   * yDelta = the vertical shift (in our local px) between our content top
   * and the peer's content top — used to re-align the ball's y at handoff.
   */
  function sideBySide(peer) {
    const p = peer.bounds, s = getScreenBounds();
    const vOverlap = Math.min(p.y + p.height, s.y + s.height) - Math.max(p.y, s.y);
    const minH = Math.min(p.height, s.height);
    if (minH <= 0 || vOverlap < MIN_OVERLAP_FRAC * minH) return null;

    const gapLeft = s.x - (p.x + p.width);    // peer on our left
    const gapRight = p.x - (s.x + s.width);   // peer on our right
    if (gapLeft >= -ADJ_TOLERANCE_PX && gapLeft <= ADJ_TOLERANCE_PX) {
      return { side: 'left', yDelta: s.y - p.y, peer: peer };
    }
    if (gapRight >= -ADJ_TOLERANCE_PX && gapRight <= ADJ_TOLERANCE_PX) {
      return { side: 'right', yDelta: s.y - p.y, peer: peer };
    }
    return null;
  }

  function activePortals() {
    // Which of OUR left/right edges are currently open?
    const portals = { left: null, right: null };
    peers.forEach(function (peer, id) {
      if (!peer.alive) return;
      const sb = sideBySide(peer);
      if (!sb) return;
      if (sb.side === 'left' && !portals.left) portals.left = sb;
      if (sb.side === 'right' && !portals.right) portals.right = sb;
    });
    return portals;
  }

  /* ------------------------------------------------------------------ *
   * 3 · PHYSICS — CP1 (delta-time wall bounces)
   * ------------------------------------------------------------------ */
  let lastT = 0;
  function update(dt) {
    if (!ball.present || ball.inTransit) return;
    const W = window.innerWidth, H = window.innerHeight;

    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;

    const portals = activePortals();
    const leftOpen = !!portals.left;
    const rightOpen = !!portals.right;

    // horizontal walls / portal edges
    if (ball.x <= BALL_R) {
      if (leftOpen && ball.vx < 0 && ball.x <= BALL_R) {
        doHandoff(portals.left);       // leave through the open edge
      } else {
        ball.x = BALL_R;
        ball.vx = Math.abs(ball.vx);
      }
    }
    if (ball.x >= W - BALL_R) {
      if (rightOpen && ball.vx > 0) {
        doHandoff(portals.right);
      } else {
        ball.x = W - BALL_R;
        ball.vx = -Math.abs(ball.vx);
      }
    }
    // vertical walls always solid
    if (ball.y <= BALL_R) { ball.y = BALL_R; ball.vy = Math.abs(ball.vy); }
    if (ball.y >= H - BALL_R) { ball.y = H - BALL_R; ball.vy = -Math.abs(ball.vy); }
  }

  function render() {
    els['ball'].style.display = ball.present ? 'block' : 'none';
    els['ball'].style.transform = 'translate(' + ball.x + 'px,' + ball.y + 'px)';

    const portals = activePortals();
    els['glow-left'].classList.toggle('open', !!portals.left);
    els['glow-right'].classList.toggle('open', !!portals.right);

    // HUD
    els['hud-id'].textContent = selfId.slice(0, 8);
    let peerText = 'AWAITING', peerState = 'seeking', portalText = '—';
    peers.forEach(function (peer) {
      if (peer.alive) {
        peerText = peer.id.slice(0, 6);
        peerState = 'linked';
        const sb = sideBySide(peer);
        if (sb) portalText = sb.side.toUpperCase() + ' EDGE OPEN';
      }
    });
    els['hud-peer'].textContent = peerText;
    els['hud-peer'].dataset.state = peerState;
    els['hud-portal'].textContent = portalText;
    const speed = Math.round(Math.hypot(ball.vx, ball.vy));
    els['hud-speed'].textContent = ball.present ? String(speed) : '0';
  }

  function loop(now) {
    if (lastT === 0) lastT = now;
    let dt = (now - lastT) / 1000;
    lastT = now;
    if (document.hidden || dt > 0.064) dt = Math.min(dt, 0.064); // tab-blur jump guard
    update(dt);
    render();
    requestAnimationFrame(loop);
  }

  /* ------------------------------------------------------------------ *
   * 4 · CLICK-AND-FLICK LAUNCH — CP1
   * ------------------------------------------------------------------ */
  let flick = null;
  els['arena'].addEventListener('pointerdown', function (ev) {
    flick = { x: ev.clientX, y: ev.clientY, t: performance.now() };
  });
  els['arena'].addEventListener('pointerup', function (ev) {
    if (!flick) return;
    const dx = ev.clientX - flick.x;
    const dy = ev.clientY - flick.y;
    const dt = Math.max(16, performance.now() - flick.t) / 1000;
    const clamped = function (v) { return Math.max(-1400, Math.min(1400, v)); };
    ball.vx = clamped(dx / dt * 0.9);
    ball.vy = clamped(dy / dt * 0.9);
    if (!ball.present) {
      ball.x = ev.clientX;
      ball.y = ev.clientY;
      ball.present = true;
      ball.inTransit = false;
    }
    flick = null;
  });
  els['arena'].addEventListener('pointerleave', function () { flick = null; });

  /* ------------------------------------------------------------------ *
   * 5 · BROADCAST — peer discovery + handoff (CP1 + CP2)
   * ------------------------------------------------------------------ */
  function post(msg) {
    if (!channel) return;
    msg.id = selfId;
    msg.ts = Date.now();
    try { channel.postMessage(msg); } catch (err) { /* channel closed */ }
  }

  function onHandoff(msg) {
    if (!msg || msg.id === selfId) return;
    if (!msg.ball) return;
    const peer = peers.get(msg.id);
    if (!peer || !peer.alive) return;          // no live peer — stale message
    // Verify the sender really shares our open edge (anti-duplicate/anti-cross)
    const sb = sideBySide(peer);
    if (!sb) return;
    const inbound = sb.side === 'left' ? 'right' : 'left';
    if (msg.fromEdge && msg.fromEdge !== inbound) return;

    // Land on our edge: peer on our left ⇒ enter at x=0 going right;
    // peer on our right ⇒ enter at x=width going left.
    const W = window.innerWidth;
    const onOurLeft = sb.side === 'left';
    ball.x = onOurLeft ? 0 : W;
    const yDelta = sb.yDelta; // our content top − peer content top
    // README Q1: if the peer window sits higher/lower on screen, yDelta
    // shifts the incoming y so the ball lands at the same physical height
    // on both screens:  ourY = peerLocalY − yDelta
    ball.y = Math.max(BALL_R, Math.min(window.innerHeight - BALL_R, msg.ball.y - yDelta));
    ball.vx = msg.ball.vx;
    ball.vy = msg.ball.vy;
    ball.present = true;
    ball.inTransit = false;
  }

  function doHandoff(portal) {
    if (ball.inTransit) return;                 // one handoff per crossing
    ball.inTransit = true;
    ball.present = false;                       // it left THIS window
    const msg = {
      type: 'handoff',
      to: portal.peer.id,
      fromEdge: portal.side === 'left' ? 'left' : 'right',
      ball: {
        x: portal.side === 'left' ? 0 : window.innerWidth,
        y: ball.y,
        vx: ball.vx,
        vy: ball.vy
      }
    };
    post(msg);
    setTimeout(function () { ball.inTransit = false; }, 300); // re-arm quickly
  }

  /* ------------------------------------------------------------------ *
   * 6 · MESSAGE DISPATCH + HEARTBEAT SWEEP
   * ------------------------------------------------------------------ */
  function handleMessage(raw) {
    const m = raw && raw.data;
    if (!m || m.id === selfId || !m.type) return;

    if (m.type === 'hello' || m.type === 'hb') {
      const existed = peers.has(m.id);
      peers.set(m.id, {
        id: m.id,
        lastSeen: Date.now(),
        bounds: m.bounds || null,
        alive: true
      });
      if (!existed) toast('PEER LINKED — ' + m.id.slice(0, 6), 'ok');
      // greet immediately so a newcomer knows we're here (with our bounds)
      if (m.type === 'hello') post({ type: 'hb', bounds: getScreenBounds() });
      sweepPeers();
    } else if (m.type === 'handoff') {
      if (peers.has(m.id) && peers.get(m.id).alive) onHandoff(m);
    } else if (m.type === 'bye') {
      const p = peers.get(m.id);
      if (p) p.alive = false;
      toast('PEER LOST — ' + m.id.slice(0, 6), 'warn');
      sweepPeers();
    }
  }

  function sweepPeers() {
    const now = Date.now();
    peers.forEach(function (peer, id) {
      if (peer.alive && now - peer.lastSeen > PEER_EXPIRY_MS) {
        peer.alive = false;
        toast('PEER ' + id.slice(0, 6) + ' TIMEOUT — EDGE REVERTED TO WALL', 'warn');
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * 7 · CONTROLS
   * ------------------------------------------------------------------ */
  els['btn-spawn'].addEventListener('click', function () {
    ball.present = true;
    ball.inTransit = false;
    ball.x = window.innerWidth / 2;
    ball.y = window.innerHeight / 2;
    ball.vx = 240;
    ball.vy = -180;
  });
  els['btn-clear'].addEventListener('click', function () {
    ball.present = false;
    ball.inTransit = false;
  });

  /* ------------------------------------------------------------------ *
   * 8 · BOOT
   * ------------------------------------------------------------------ */
  function boot() {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = handleMessage;

    post({ type: 'hello', bounds: getScreenBounds() });

    setInterval(function () {
      post({ type: 'hb', bounds: getScreenBounds() });
      sweepPeers();
    }, HEARTBEAT_MS);

    window.addEventListener('resize', function () {
      post({ type: 'hb', bounds: getScreenBounds() }); // re-announce new bounds
    });

    window.addEventListener('beforeunload', function () {
      post({ type: 'bye' });
    });

    ball.present = true;
    ball.x = window.innerWidth * 0.5;
    ball.y = window.innerHeight * 0.4;
    ball.vx = 260;
    ball.vy = 220;

    requestAnimationFrame(loop);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
