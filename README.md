# PortalTab (2-Window Edition) — Cross-Window Physics Handoff

**Script Wars 2026 · TASK_03 (MODERATE · 200 pts — CP1 100 + CP2 100)** — pure Vanilla HTML/CSS/JS. No physics engines, no frameworks, no network.

Open **this same URL in two browser windows placed side-by-side**. A ball bounces within each window; when two windows share an edge, the ball travels **seamlessly across the portal**, preserving vertical position, velocity, and angle. Closing a window reverts its glowing edge to a solid wall within ~2s.

## Try it (2 windows)

1. Open `index.html` (or the live URL) in **two** browser windows.
2. Drag them to the same horizontal band, **touching** left-to-right.
3. Watch the HUD — **PEER: LINKED**, **PORTAL: LEFT/RIGHT EDGE OPEN**, and the shared edge glows green.
4. Flick the ball into the shared edge → it re-appears in the other window at the same height, continuing at the same velocity/angle.
5. Close one window → the other's edge glow dies within ~2s (heartbeat timeout) and the edge becomes a solid wall again.

## Run it

```
index.html · style.css · script.js · README.md
```
No build step. (The demo needs two windows of the same origin — deploy it, then open the live URL twice.)

## Live demo

_Deploy link goes here (Vercel / GitHub Pages / Netlify / Cloudflare Pages). **Required:** the live URL — two same-origin windows are needed for the portal to open._

## Screenshot

![Arena mid-flight with live HUD — WINDOW id, PEER state, PORTAL state, SPEED](assets/portal-hud.png)

## Checkpoint coverage

**CP1 — Physics & Peer Discovery (100):**
- ✅ Canvas-free DOM ball with delta-time wall bounces (`update()`)
- ✅ Click-and-flick launch (`pointerdown/up`, velocity from drag vector, clamped)
- ✅ Automatic 2nd-window discovery via `BroadcastChannel` (`hello`/`hb`), live HUD (Window ID / PEER / PORTAL / SPEED)

**CP2 — Portal Handoff & Heartbeat (100):**
- ✅ Side-by-side detection via shared desktop geometry (`getScreenBounds()`, `sideBySide()`) with a ≥40% vertical-overlap validation
- ✅ Seamless edge transfer preserving `y`, `vx`, `vy` — and re-aligning `y` when the two windows sit at different screen heights
- ✅ Glowing open edges (CSS `.edge-glow.open`)
- ✅ Heartbeat sweep: 500ms pings, 2s expiry → reverts the edge to a wall when a window closes
- ✅ "Spawn / Reset Ball" button

**Also:** `beforeunload` → `bye` message so peers notice instantly; resize re-announces bounds; tab-blur jump guard on the RAF loop.

## How it works (data structures)

```
selfId    crypto.randomUUID()
peers     Map<peerId, { lastSeen, bounds, alive }>
ball      { x, y, vx, vy, present, inTransit }
messages  hello | hb (bounds) | handoff (ball, fromEdge, to) | bye
```

## Judge questions (05_README_QUESTIONS.MD)

### Q1 — What exact values cross BroadcastChannel, and how is the ball's `y` re-aligned if Window B sits lower than Window A?

A `handoff` message carries only the ball's **local** state plus which edge it left:

```js
post({
  type: 'handoff',
  to: <peerId>,
  fromEdge: 'left' | 'right',      // the edge of the SENDER it exited
  ball: { x, y, vx, vy }          // y is the sender's LOCAL viewport y
});
```

Re-alignment: each window periodically broadcasts `getScreenBounds()` = `{ x: screenX, y: screenY + (outerHeight − innerHeight), width: innerWidth, height: innerHeight }` (the `outerHeight − innerHeight` term is the **chrome offset** — the title bar + address bar that `screenY` does not include). On a handoff, the receiver computes `yDelta = myContentTop − peerContentTop` and lands the ball at `msg.ball.y − yDelta`, clamped to the viewport. So if Window B's content top is 60px **below** Window A's, `yDelta = +60` on B, and a ball leaving A at local `y=300` lands at `300 − 60 = 240` on B — the same physical height on the screen.

### Q2 — Walk through the exact frame where the ball hits the portal edge; how do you stop multiple handoffs / duplicate balls?

In `update()`, when the ball crosses `x ≤ BALL_R` **and** the left edge is open **and** `vx < 0`, `doHandoff(portal.left)` fires instead of a wall bounce. `doHandoff`:
1. `if (ball.inTransit) return;` — the guard flag means **one crossing = one handoff**; a second frame in the same sub-threshold region can't re-fire.
2. Sets `ball.inTransit = true` and `ball.present = false` — the ball is now "out of this window," so the local renderer hides it and the local physics `update()` early-returns on `!ball.present`.
3. Posts **a single** `handoff` message with `to` pinned to the specific peer id (not a broadcast).

On the receiver, `onHandoff` re-validates that the sender truly shares our open edge (`sideBySide`) **and** that `msg.fromEdge === inbound` — the anti-cross check. A stale or cross-wired message (sender not actually adjacent, or arriving after the edge closed) is dropped. Because every message is addressed to one `to` and carries `id = selfId`, each sender's ball can only create **one** ball on the receiver; the receiver's own local ball is replaced (not duplicated) on handoff. The `inTransit` flag re-arms after 300ms so rapid back-and-forth stays responsive but can't double-fire within a single crossing.

## Deploy notes (2 minutes)

Public GitHub repo → Netlify Drop / Vercel import. Because it needs two same-origin windows, **submit the deployed URL** (not a local `file://` link) in SUBMIT.EXE, challenge "3. PortalTab (2-Window Edition)", and mention the 2-window setup in the notes field.
