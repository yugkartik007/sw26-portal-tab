'use strict';

(function () {
  // 0 · CONFIG
  const BALL_R = 13;
  const CHANNEL = 'portaltab-sync';
  const HEARTBEAT_MS = 500;          // ping cadence
  const BOUNDS_POLL_MS = 150;        // fast window-move detection
  const PEER_EXPIRY_MS = 2000;      // ~1–2s heartbeat timeout
  const ADJ_TOLERANCE_PX = 48;      // how much gap/overlap we still call "edge-to-edge"
  const MIN_OVERLAP_FRAC = 0.4;     // required vertical overlap for a portal
  const GRAVITY_PX_S2 = 900;        // optional gravity mode

  // 1 · STATE
  const selfId = (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : 'w-' + Math.random().toString(36).slice(2, 10);

  let ball = { x: 0, y: 0, vx: 0, vy: 0, present: false, inTransit: false };
  let gravityEnabled = false;
  let handoffCount = 0;
  const trail = [];
  const ripples = [];
  let remoteGhost = null;           // { x, y, expiry }
  let lastSentBounds = null;
  const peers = new Map();          // id -> { lastSeen, bounds, alive }
  let channel = null;

  const els = {};
  ['arena', 'fx-canvas', 'ball', 'glow-left', 'glow-right',
   'hud-id', 'hud-peer', 'hud-portal', 'hud-speed', 'hud-handoffs',
   'btn-spawn', 'btn-clear', 'btn-gravity', 'btn-duplicate', 'theme-toggle', 'toast-region'].forEach(function (id) {
    els[id] = document.getElementById(id);
  });
  const fxCtx = els['fx-canvas'] ? els['fx-canvas'].getContext('2d') : null;

  function toast(msg, kind) {
    if (!els['toast-region']) return;
    const t = document.createElement('div');
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.textContent = msg;
    els['toast-region'].appendChild(t);
    setTimeout(function () { if (t.parentNode) t.remove(); }, 3200);
  }

  // 2 · SCREEN GEOMETRY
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

  // 3 · PHYSICS — CP1 (delta-time wall bounces + optional gravity + seam ghost)
  let lastT = 0;
  function update(dt) {
    for (let i = ripples.length - 1; i >= 0; i--) {
      ripples[i].r += 165 * dt;
      ripples[i].alpha -= 2.3 * dt;
      if (ripples[i].alpha <= 0) ripples.splice(i, 1);
    }

    if (!ball.present || ball.inTransit) return;
    const W = window.innerWidth, H = window.innerHeight;

    if (gravityEnabled) ball.vy += GRAVITY_PX_S2 * dt;
    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;

    const portals = activePortals();
    const leftOpen = !!portals.left;
    const rightOpen = !!portals.right;

    // Emit split-ball seam ghost while straddling an open edge
    if (leftOpen && ball.vx < 0 && ball.x < BALL_R && ball.x > 0) {
      post({ type: 'ghost', to: portals.left.peer.id, fromEdge: 'left', y: ball.y, offsetX: ball.x });
    } else if (rightOpen && ball.vx > 0 && ball.x > W - BALL_R && ball.x < W) {
      post({ type: 'ghost', to: portals.right.peer.id, fromEdge: 'right', y: ball.y, offsetX: W - ball.x });
    }

    // horizontal walls / portal edges (hand off when center crosses seam)
    if (ball.x <= 0 && leftOpen && ball.vx < 0) {
      doHandoff(portals.left);
      return;
    } else if (!leftOpen && ball.x <= BALL_R) {
      ball.x = BALL_R;
      ball.vx = Math.abs(ball.vx);
    }
    if (ball.x >= W && rightOpen && ball.vx > 0) {
      doHandoff(portals.right);
      return;
    } else if (!rightOpen && ball.x >= W - BALL_R) {
      ball.x = W - BALL_R;
      ball.vx = -Math.abs(ball.vx);
    }

    // vertical walls always solid
    if (ball.y <= BALL_R) { ball.y = BALL_R; ball.vy = Math.abs(ball.vy); }
    if (ball.y >= H - BALL_R) {
      ball.y = H - BALL_R;
      ball.vy = gravityEnabled ? -Math.abs(ball.vy) * 0.86 : -Math.abs(ball.vy);
      if (gravityEnabled && Math.abs(ball.vy) < 35) ball.vy = 0;
    }

    trail.push({ x: ball.x, y: ball.y });
    if (trail.length > 16) trail.shift();
  }

  function spawnRipple(x, y) {
    ripples.push({ x: x, y: y, r: 8, alpha: 0.9 });
  }

  function drawFx() {
    if (!fxCtx || !els['fx-canvas']) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = window.innerWidth, H = window.innerHeight;
    const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
    if (els['fx-canvas'].width !== cw || els['fx-canvas'].height !== ch) {
      els['fx-canvas'].width = cw;
      els['fx-canvas'].height = ch;
    }
    fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    fxCtx.clearRect(0, 0, W, H);

    // Motion trail
    if (ball.present && trail.length > 1) {
      for (let i = 0; i < trail.length - 1; i++) {
        const t = (i + 1) / trail.length;
        fxCtx.beginPath();
        fxCtx.arc(trail[i].x, trail[i].y, BALL_R * (0.25 + 0.55 * t), 0, Math.PI * 2);
        fxCtx.fillStyle = 'rgba(10, 132, 255, ' + (t * 0.22).toFixed(3) + ')';
        fxCtx.fill();
      }
    }

    // Split-ball seam ghost emerging from peer
    if (remoteGhost && performance.now() < remoteGhost.expiry) {
      const gx = remoteGhost.x, gy = remoteGhost.y;
      const grad = fxCtx.createRadialGradient(gx - 4, gy - 4, 2, gx, gy, BALL_R);
      grad.addColorStop(0, '#E0F2FE');
      grad.addColorStop(0.65, '#0A84FF');
      grad.addColorStop(1, '#0051A8');
      fxCtx.save();
      fxCtx.beginPath();
      fxCtx.arc(gx, gy, BALL_R, 0, Math.PI * 2);
      fxCtx.fillStyle = grad;
      fxCtx.shadowColor = 'rgba(10, 132, 255, 0.7)';
      fxCtx.shadowBlur = 18;
      fxCtx.fill();
      fxCtx.lineWidth = 2;
      fxCtx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
      fxCtx.stroke();
      fxCtx.restore();
    }

    // Portal ripples
    for (let i = 0; i < ripples.length; i++) {
      const rp = ripples[i];
      fxCtx.beginPath();
      fxCtx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
      fxCtx.strokeStyle = 'rgba(48, 209, 88, ' + Math.max(0, rp.alpha).toFixed(3) + ')';
      fxCtx.lineWidth = 2.5;
      fxCtx.stroke();
    }

    // Slingshot aim line + 10 trajectory preview dots
    if (flick && flick.moved) {
      const ox = ball.present ? ball.x : flick.x;
      const oy = ball.present ? ball.y : flick.y;
      const dx = flick.curX - flick.x;
      const dy = flick.curY - flick.y;
      const clampV = function (v) { return Math.max(-1400, Math.min(1400, v)); };
      let pvx = clampV(dx * 4.5), pvy = clampV(dy * 4.5);

      fxCtx.save();
      fxCtx.setLineDash([5, 5]);
      fxCtx.strokeStyle = 'rgba(90, 200, 250, 0.75)';
      fxCtx.lineWidth = 2;
      fxCtx.beginPath();
      fxCtx.moveTo(ox, oy);
      fxCtx.lineTo(ox + dx, oy + dy);
      fxCtx.stroke();
      fxCtx.restore();

      let px = ox, py = oy;
      const stepDt = 0.032;
      for (let s = 1; s <= 10; s++) {
        if (gravityEnabled) pvy += GRAVITY_PX_S2 * stepDt;
        px += pvx * stepDt;
        py += pvy * stepDt;
        if (px < BALL_R) { px = BALL_R; pvx = Math.abs(pvx); }
        if (px > W - BALL_R) { px = W - BALL_R; pvx = -Math.abs(pvx); }
        if (py < BALL_R) { py = BALL_R; pvy = Math.abs(pvy); }
        if (py > H - BALL_R) { py = H - BALL_R; pvy = -Math.abs(pvy); }
        fxCtx.beginPath();
        fxCtx.arc(px, py, 3.2 - s * 0.18, 0, Math.PI * 2);
        fxCtx.fillStyle = 'rgba(90, 200, 250, ' + (0.82 - s * 0.065).toFixed(2) + ')';
        fxCtx.fill();
      }
    }
  }

  function render() {
    drawFx();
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
    if (els['hud-handoffs']) els['hud-handoffs'].textContent = String(handoffCount);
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

  // 4 · CLICK-AND-FLICK SLINGSHOT — CP1
  let flick = null;
  els['arena'].addEventListener('pointerdown', function (ev) {
    flick = { x: ev.clientX, y: ev.clientY, curX: ev.clientX, curY: ev.clientY, moved: false };
  });
  els['arena'].addEventListener('pointermove', function (ev) {
    if (!flick) return;
    flick.curX = ev.clientX;
    flick.curY = ev.clientY;
    if (Math.hypot(flick.curX - flick.x, flick.curY - flick.y) > 6) flick.moved = true;
  });
  els['arena'].addEventListener('pointerup', function (ev) {
    if (!flick) return;
    const dx = ev.clientX - flick.x;
    const dy = ev.clientY - flick.y;
    const clampV = function (v) { return Math.max(-1400, Math.min(1400, v)); };
    if (flick.moved) {
      ball.vx = clampV(dx * 4.5);
      ball.vy = clampV(dy * 4.5);
    } else if (!ball.present) {
      ball.vx = 360;
      ball.vy = -200;
    }
    if (!ball.present) {
      ball.x = ev.clientX;
      ball.y = ev.clientY;
      ball.present = true;
      ball.inTransit = false;
      trail.length = 0;
    }
    flick = null;
  });
  els['arena'].addEventListener('pointerleave', function () { flick = null; });

  // 5 · BROADCAST — peer discovery + handoff (CP1 + CP2)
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
    // if the peer window sits higher/lower on screen, yDelta
    // shifts the incoming y so the ball lands at the same physical height
    // on both screens:  ourY = peerLocalY − yDelta
    ball.y = Math.max(BALL_R, Math.min(window.innerHeight - BALL_R, msg.ball.y - yDelta));
    ball.vx = msg.ball.vx;
    ball.vy = msg.ball.vy;
    ball.present = true;
    ball.inTransit = false;
    remoteGhost = null;
    trail.length = 0;
    handoffCount += 1;
    spawnRipple(ball.x, ball.y);
  }

  function doHandoff(portal) {
    if (ball.inTransit) return;                 // one handoff per crossing
    ball.inTransit = true;
    ball.present = false;                       // it left THIS window
    const exitX = portal.side === 'left' ? 0 : window.innerWidth;
    handoffCount += 1;
    spawnRipple(exitX, ball.y);
    trail.length = 0;
    const msg = {
      type: 'handoff',
      to: portal.peer.id,
      fromEdge: portal.side === 'left' ? 'left' : 'right',
      ball: {
        x: exitX,
        y: ball.y,
        vx: ball.vx,
        vy: ball.vy
      }
    };
    post(msg);
    setTimeout(function () { ball.inTransit = false; }, 300); // re-arm quickly
  }

  // 6 · MESSAGE DISPATCH + HEARTBEAT SWEEP
  function setGravity(enabled, broadcast) {
    gravityEnabled = !!enabled;
    if (els['btn-gravity']) {
      els['btn-gravity'].textContent = gravityEnabled ? 'GRAVITY: ON' : 'GRAVITY: OFF';
      els['btn-gravity'].classList.toggle('active', gravityEnabled);
      els['btn-gravity'].setAttribute('aria-pressed', String(gravityEnabled));
    }
    if (broadcast) post({ type: 'gravity', enabled: gravityEnabled });
  }

  function handleMessage(raw) {
    const m = raw && raw.data;
    if (!m || m.id === selfId || !m.type) return;

    if (m.type === 'hello' || m.type === 'hb') {
      const existed = peers.has(m.id);
      peers.set(m.id, {
        id: m.id,
        lastSeen: Date.now(),
        bounds: m.bounds || null,
        hasBall: !!m.hasBall,
        alive: true
      });
      if (!existed) toast('PEER LINKED — ' + m.id.slice(0, 6), 'ok');
      // greet immediately so a newcomer knows we're here (with our bounds + ball state)
      if (m.type === 'hello') {
        post({ type: 'hb', bounds: getScreenBounds(), hasBall: ball.present });
        if (gravityEnabled) post({ type: 'gravity', enabled: true });
      }
      sweepPeers();
    } else if (m.type === 'claim') {
      ball.present = false;
      ball.inTransit = false;
      trail.length = 0;
      remoteGhost = null;
    } else if (m.type === 'ghost') {
      const peer = peers.get(m.id);
      if (!peer || !peer.alive) return;
      const sb = sideBySide(peer);
      if (!sb) return;
      const gx = sb.side === 'left' ? -m.offsetX : window.innerWidth + m.offsetX;
      const gy = Math.max(BALL_R, Math.min(window.innerHeight - BALL_R, m.y - sb.yDelta));
      remoteGhost = { x: gx, y: gy, expiry: performance.now() + 80 };
    } else if (m.type === 'gravity') {
      setGravity(m.enabled, false);
    } else if (m.type === 'theme') {
      applyTheme(m.light, false);
    } else if (m.type === 'handoff') {
      if (peers.has(m.id) && peers.get(m.id).alive) onHandoff(m);
    } else if (m.type === 'bye') {
      const p = peers.get(m.id);
      if (p) p.alive = false;
      remoteGhost = null;
      toast('PEER LOST — ' + m.id.slice(0, 6), 'warn');
      sweepPeers();
    }
  }

  function sweepPeers() {
    const now = Date.now();
    peers.forEach(function (peer, id) {
      if (peer.alive && now - peer.lastSeen > PEER_EXPIRY_MS) {
        peer.alive = false;
        remoteGhost = null;
        toast('PEER ' + id.slice(0, 6) + ' TIMEOUT — EDGE REVERTED TO WALL', 'warn');
      }
    });
  }

  // 7 · CONTROLS
  els['btn-spawn'].addEventListener('click', function () {
    post({ type: 'claim' });
    ball.present = true;
    ball.inTransit = false;
    trail.length = 0;
    ball.x = window.innerWidth / 2;
    ball.y = window.innerHeight / 2;
    ball.vx = 240;
    ball.vy = -180;
  });
  els['btn-clear'].addEventListener('click', function () {
    ball.present = false;
    ball.inTransit = false;
    trail.length = 0;
  });
  if (els['btn-gravity']) {
    els['btn-gravity'].addEventListener('click', function () {
      setGravity(!gravityEnabled, true);
    });
  }
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'g' || ev.key === 'G') setGravity(!gravityEnabled, true);
  });
  els['btn-duplicate'].addEventListener('click', function () {
    const w = Math.max(420, Math.round(window.outerWidth));
    const h = Math.max(420, Math.round(window.outerHeight));
    const availRight = (window.screen.availLeft || 0) + window.screen.availWidth;
    let left = Math.round(window.screenX + w);
    if (left + 120 > availRight) left = Math.max(window.screen.availLeft || 0, Math.round(window.screenX - w));
    const top = Math.round(window.screenY);
    const features = 'popup=yes,width=' + w + ',height=' + h + ',left=' + left + ',top=' + top;
    const beforePeers = peers.size;
    const win = window.open(window.location.href, '_blank', features);
    if (!win) {
      setTimeout(function () {
        if (peers.size <= beforePeers) toast('Allow popups or open this URL in a 2nd window.', 'warn');
      }, 600);
    }
  });

  function applyTheme(light, broadcast) {
    document.documentElement.dataset.theme = light ? 'light' : '';
    if (els['theme-toggle']) els['theme-toggle'].setAttribute('aria-checked', String(!light));
    try { localStorage.setItem('portal-tab.theme.v1', light ? 'light' : 'dark'); } catch (e) {}
    if (broadcast) post({ type: 'theme', light: !!light });
  }
  try { if (localStorage.getItem('portal-tab.theme.v1') === 'light') applyTheme(true, false); } catch (e) {}
  if (els['theme-toggle']) {
    els['theme-toggle'].addEventListener('click', function () {
      const light = document.documentElement.dataset.theme !== 'light';
      applyTheme(light, true);
    });
  }

  // 8 · BOOT
  function boot() {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = handleMessage;

    lastSentBounds = getScreenBounds();
    post({ type: 'hello', bounds: lastSentBounds });

    setInterval(function () {
      lastSentBounds = getScreenBounds();
      post({ type: 'hb', bounds: lastSentBounds, hasBall: ball.present });
      sweepPeers();
    }, HEARTBEAT_MS);

    setInterval(function () {
      const b = getScreenBounds();
      if (!lastSentBounds || b.x !== lastSentBounds.x || b.y !== lastSentBounds.y ||
          b.width !== lastSentBounds.width || b.height !== lastSentBounds.height) {
        lastSentBounds = b;
        post({ type: 'hb', bounds: b, hasBall: ball.present });
      }
    }, BOUNDS_POLL_MS);

    window.addEventListener('resize', function () {
      post({ type: 'hb', bounds: getScreenBounds(), hasBall: ball.present }); // re-announce new bounds
    });

    window.addEventListener('beforeunload', function () {
      post({ type: 'bye' });
    });

    setTimeout(function () {
      let peerHasBall = false;
      peers.forEach(function (p) { if (p.alive && p.hasBall) peerHasBall = true; });
      if (!peerHasBall && !ball.present) {
        ball.present = true;
        ball.x = window.innerWidth * 0.5;
        ball.y = window.innerHeight * 0.4;
        ball.vx = 260;
        ball.vy = 220;
      }
    }, 300);

    requestAnimationFrame(loop);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
