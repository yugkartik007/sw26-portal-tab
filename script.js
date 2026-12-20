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
  const MAX_BALLS = 5;
  const BALL_PALETTE = [
    { hi: '#E0F2FE', mid: '#0A84FF', lo: '#0051A8', glow: 'rgba(10, 132, 255, 0.7)' },
    { hi: '#DCFCE7', mid: '#30D158', lo: '#15803D', glow: 'rgba(48, 209, 88, 0.7)' },
    { hi: '#F3E8FF', mid: '#BF5AF2', lo: '#7E22CE', glow: 'rgba(191, 90, 242, 0.7)' },
    { hi: '#FEF3C7', mid: '#FF9F0A', lo: '#B45309', glow: 'rgba(255, 159, 10, 0.7)' },
    { hi: '#FFE4E6', mid: '#FF375F', lo: '#BE123C', glow: 'rgba(255, 55, 95, 0.7)' }
  ];

  // 1 · STATE
  const selfId = (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : 'w-' + Math.random().toString(36).slice(2, 10);

  let balls = [];
  let ballSeq = 1;
  let gravityEnabled = false;
  let handoffCount = 0;
  const ripples = [];
  let remoteGhost = null;           // { x, y, colorIdx, expiry }
  let lastSentBounds = null;
  const peers = new Map();          // id -> { lastSeen, bounds, hasBall, alive }
  let channel = null;

  function makeBall(x, y, vx, vy, colorIdx) {
    const idx = typeof colorIdx === 'number' ? colorIdx : ((ballSeq - 1) % BALL_PALETTE.length);
    return { id: selfId.slice(0, 4) + '-' + (ballSeq++), x: x, y: y, vx: vx, vy: vy, colorIdx: idx, inTransit: false, trail: [] };
  }

  const els = {};
  ['arena', 'fx-canvas', 'ball', 'glow-left', 'glow-right',
   'hud-id', 'hud-peer', 'hud-portal', 'hud-speed', 'hud-handoffs',
   'btn-spawn', 'btn-add-ball', 'btn-clear', 'btn-gravity', 'btn-duplicate',
   'btn-help', 'btn-close-help', 'help-modal', 'theme-toggle', 'toast-region'].forEach(function (id) {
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

  // 3 · PHYSICS — CP1 (delta-time wall bounces + collisions + gravity + seam ghost)
  let lastT = 0;
  function resolveBallCollisions() {
    for (let i = 0; i < balls.length; i++) {
      for (let j = i + 1; j < balls.length; j++) {
        const a = balls[i], b = balls[j];
        if (a.inTransit || b.inTransit) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        const minDist = BALL_R * 2;
        if (dist > 0 && dist < minDist) {
          const nx = dx / dist, ny = dy / dist;
          const overlap = (minDist - dist) * 0.5;
          a.x -= nx * overlap; a.y -= ny * overlap;
          b.x += nx * overlap; b.y += ny * overlap;
          const rvx = b.vx - a.vx, rvy = b.vy - a.vy;
          const velAlong = rvx * nx + rvy * ny;
          if (velAlong < 0) {
            const jImp = -velAlong;
            a.vx -= jImp * nx; a.vy -= jImp * ny;
            b.vx += jImp * nx; b.vy += jImp * ny;
          }
        }
      }
    }
  }

  function update(dt) {
    for (let i = ripples.length - 1; i >= 0; i--) {
      ripples[i].r += 165 * dt;
      ripples[i].alpha -= 2.3 * dt;
      if (ripples[i].alpha <= 0) ripples.splice(i, 1);
    }

    const W = window.innerWidth, H = window.innerHeight;
    const portals = activePortals();
    const leftOpen = !!portals.left;
    const rightOpen = !!portals.right;

    for (let i = balls.length - 1; i >= 0; i--) {
      const b = balls[i];
      if (b.inTransit) continue;
      if (gravityEnabled) b.vy += GRAVITY_PX_S2 * dt;
      b.x += b.vx * dt;
      b.y += b.vy * dt;

      if (leftOpen && b.vx < 0 && b.x < BALL_R && b.x > 0) {
        post({ type: 'ghost', to: portals.left.peer.id, fromEdge: 'left', y: b.y, offsetX: b.x, colorIdx: b.colorIdx });
      } else if (rightOpen && b.vx > 0 && b.x > W - BALL_R && b.x < W) {
        post({ type: 'ghost', to: portals.right.peer.id, fromEdge: 'right', y: b.y, offsetX: W - b.x, colorIdx: b.colorIdx });
      }

      if (b.x <= 0 && leftOpen && b.vx < 0) {
        doHandoff(b, i, portals.left);
        continue;
      } else if (!leftOpen && b.x <= BALL_R) {
        b.x = BALL_R; b.vx = Math.abs(b.vx);
      }
      if (b.x >= W && rightOpen && b.vx > 0) {
        doHandoff(b, i, portals.right);
        continue;
      } else if (!rightOpen && b.x >= W - BALL_R) {
        b.x = W - BALL_R; b.vx = -Math.abs(b.vx);
      }

      if (b.y <= BALL_R) { b.y = BALL_R; b.vy = Math.abs(b.vy); }
      if (b.y >= H - BALL_R) {
        b.y = H - BALL_R;
        b.vy = gravityEnabled ? -Math.abs(b.vy) * 0.86 : -Math.abs(b.vy);
        if (gravityEnabled && Math.abs(b.vy) < 35) b.vy = 0;
      }

      b.trail.push({ x: b.x, y: b.y });
      if (b.trail.length > 14) b.trail.shift();
    }
    resolveBallCollisions();
  }

  function spawnRipple(x, y) {
    ripples.push({ x: x, y: y, r: 8, alpha: 0.9 });
  }

  function drawSphere(x, y, colorIdx) {
    const pal = BALL_PALETTE[colorIdx % BALL_PALETTE.length] || BALL_PALETTE[0];
    const grad = fxCtx.createRadialGradient(x - 4, y - 4, 2, x, y, BALL_R);
    grad.addColorStop(0, pal.hi);
    grad.addColorStop(0.65, pal.mid);
    grad.addColorStop(1, pal.lo);
    fxCtx.save();
    fxCtx.beginPath();
    fxCtx.arc(x, y, BALL_R, 0, Math.PI * 2);
    fxCtx.fillStyle = grad;
    fxCtx.shadowColor = pal.glow;
    fxCtx.shadowBlur = 18;
    fxCtx.fill();
    fxCtx.lineWidth = 2;
    fxCtx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
    fxCtx.stroke();
    fxCtx.restore();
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

    // Motion trails + spheres
    for (let bi = 0; bi < balls.length; bi++) {
      const b = balls[bi];
      const pal = BALL_PALETTE[b.colorIdx % BALL_PALETTE.length] || BALL_PALETTE[0];
      for (let i = 0; i < b.trail.length - 1; i++) {
        const t = (i + 1) / b.trail.length;
        fxCtx.beginPath();
        fxCtx.arc(b.trail[i].x, b.trail[i].y, BALL_R * (0.25 + 0.55 * t), 0, Math.PI * 2);
        fxCtx.fillStyle = pal.mid;
        fxCtx.globalAlpha = t * 0.22;
        fxCtx.fill();
      }
      fxCtx.globalAlpha = 1;
      drawSphere(b.x, b.y, b.colorIdx);
    }

    // Split-ball seam ghost emerging from peer
    if (remoteGhost && performance.now() < remoteGhost.expiry) {
      drawSphere(remoteGhost.x, remoteGhost.y, remoteGhost.colorIdx || 0);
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

    // Project from anywhere: slingshot aim line + 10 trajectory preview dots
    if (flick && flick.moved) {
      const ox = flick.x, oy = flick.y;
      const dx = flick.curX - flick.x;
      const dy = flick.curY - flick.y;
      const clampV = function (v) { return Math.max(-1400, Math.min(1400, v)); };
      let pvx = clampV(dx * 4.5), pvy = clampV(dy * 4.5);

      fxCtx.save();
      fxCtx.setLineDash([5, 5]);
      fxCtx.strokeStyle = 'rgba(90, 200, 250, 0.8)';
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
        fxCtx.fillStyle = 'rgba(90, 200, 250, ' + (0.85 - s * 0.065).toFixed(2) + ')';
        fxCtx.fill();
      }
    }
  }

  function render() {
    drawFx();
    if (els['ball']) els['ball'].style.display = 'none';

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
    const lead = balls[0];
    const speed = lead ? Math.round(Math.hypot(lead.vx, lead.vy)) : 0;
    els['hud-speed'].textContent = String(speed);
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

  // 4 · PROJECT FROM ANYWHERE SLINGSHOT — CP1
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
    const vx = flick.moved ? clampV(dx * 4.5) : 360;
    const vy = flick.moved ? clampV(dy * 4.5) : -200;

    if (!balls.length) {
      balls.push(makeBall(flick.x, flick.y, vx, vy));
    } else if (flick.moved) {
      // Project from anywhere: move & launch the nearest ball from the drag origin
      let target = balls[0], bestD = Infinity;
      for (let i = 0; i < balls.length; i++) {
        const d = Math.hypot(balls[i].x - flick.x, balls[i].y - flick.y);
        if (d < bestD) { bestD = d; target = balls[i]; }
      }
      target.x = flick.x;
      target.y = flick.y;
      target.vx = vx;
      target.vy = vy;
      target.trail.length = 0;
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

    const W = window.innerWidth;
    const onOurLeft = sb.side === 'left';
    const nx = onOurLeft ? 0 : W;
    const yDelta = sb.yDelta;
    const ny = Math.max(BALL_R, Math.min(window.innerHeight - BALL_R, msg.ball.y - yDelta));
    const nb = makeBall(nx, ny, msg.ball.vx, msg.ball.vy, msg.ball.colorIdx || 0);
    balls.push(nb);
    remoteGhost = null;
    handoffCount += 1;
    spawnRipple(nx, ny);
  }

  function doHandoff(b, idx, portal) {
    if (b.inTransit) return;                 // one handoff per crossing
    b.inTransit = true;
    balls.splice(idx, 1);                    // it left THIS window
    const exitX = portal.side === 'left' ? 0 : window.innerWidth;
    handoffCount += 1;
    spawnRipple(exitX, b.y);
    const msg = {
      type: 'handoff',
      to: portal.peer.id,
      fromEdge: portal.side === 'left' ? 'left' : 'right',
      ball: {
        x: exitX,
        y: b.y,
        vx: b.vx,
        vy: b.vy,
        colorIdx: b.colorIdx
      }
    };
    post(msg);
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
      if (m.type === 'hello') {
        post({ type: 'hb', bounds: getScreenBounds(), hasBall: balls.length > 0 });
        if (gravityEnabled) post({ type: 'gravity', enabled: true });
      }
      sweepPeers();
    } else if (m.type === 'claim') {
      balls = [];
      remoteGhost = null;
    } else if (m.type === 'ghost') {
      const peer = peers.get(m.id);
      if (!peer || !peer.alive) return;
      const sb = sideBySide(peer);
      if (!sb) return;
      const gx = sb.side === 'left' ? -m.offsetX : window.innerWidth + m.offsetX;
      const gy = Math.max(BALL_R, Math.min(window.innerHeight - BALL_R, m.y - sb.yDelta));
      remoteGhost = { x: gx, y: gy, colorIdx: m.colorIdx || 0, expiry: performance.now() + 80 };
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
  function resetBall() {
    post({ type: 'claim' });
    balls = [makeBall(window.innerWidth / 2, window.innerHeight / 2, 240, -180, 0)];
  }
  function addBall() {
    if (balls.length >= MAX_BALLS) {
      toast('MAX ' + MAX_BALLS + ' BALLS IN THIS CHAMBER.', 'warn');
      return;
    }
    const angle = Math.random() * Math.PI * 2;
    const speed = 280 + Math.random() * 140;
    balls.push(makeBall(
      window.innerWidth * (0.35 + Math.random() * 0.3),
      window.innerHeight * (0.35 + Math.random() * 0.3),
      Math.cos(angle) * speed,
      Math.sin(angle) * speed
    ));
  }
  function toggleHelp(force) {
    if (!els['help-modal']) return;
    const show = typeof force === 'boolean' ? force : els['help-modal'].hidden;
    els['help-modal'].hidden = !show;
  }

  els['btn-spawn'].addEventListener('click', resetBall);
  if (els['btn-add-ball']) els['btn-add-ball'].addEventListener('click', addBall);
  els['btn-clear'].addEventListener('click', function () { balls = []; });
  if (els['btn-gravity']) {
    els['btn-gravity'].addEventListener('click', function () {
      setGravity(!gravityEnabled, true);
    });
  }
  if (els['btn-help']) els['btn-help'].addEventListener('click', function () { toggleHelp(); });
  if (els['btn-close-help']) els['btn-close-help'].addEventListener('click', function () { toggleHelp(false); });
  if (els['help-modal']) {
    els['help-modal'].addEventListener('click', function (ev) {
      if (ev.target === els['help-modal']) toggleHelp(false);
    });
  }
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'g' || ev.key === 'G') setGravity(!gravityEnabled, true);
    else if (ev.key === 'r' || ev.key === 'R') resetBall();
    else if (ev.key === '+' || ev.key === '=') addBall();
    else if (ev.key === 'c' || ev.key === 'C') balls = [];
    else if (ev.key === 'l' || ev.key === 'L') applyTheme(document.documentElement.dataset.theme !== 'light', true);
    else if (ev.key === '?') toggleHelp();
    else if (ev.key === 'Escape') toggleHelp(false);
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
      post({ type: 'hb', bounds: lastSentBounds, hasBall: balls.length > 0 });
      sweepPeers();
    }, HEARTBEAT_MS);

    setInterval(function () {
      const b = getScreenBounds();
      if (!lastSentBounds || b.x !== lastSentBounds.x || b.y !== lastSentBounds.y ||
          b.width !== lastSentBounds.width || b.height !== lastSentBounds.height) {
        lastSentBounds = b;
        post({ type: 'hb', bounds: b, hasBall: balls.length > 0 });
      }
    }, BOUNDS_POLL_MS);

    window.addEventListener('resize', function () {
      post({ type: 'hb', bounds: getScreenBounds(), hasBall: balls.length > 0 }); // re-announce new bounds
    });

    window.addEventListener('beforeunload', function () {
      post({ type: 'bye' });
    });

    setTimeout(function () {
      let peerHasBall = false;
      peers.forEach(function (p) { if (p.alive && p.hasBall) peerHasBall = true; });
      if (!peerHasBall && !balls.length) {
        balls.push(makeBall(window.innerWidth * 0.5, window.innerHeight * 0.4, 260, 220, 0));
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
