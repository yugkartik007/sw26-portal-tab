# PortalTab

A multi-window physics sandbox built with vanilla HTML, CSS, and JS. Open the page in two or more browser windows side by side, slingshot balls from anywhere on the arena, and watch them cross between windows across the glowing portal edge.

Live demo: https://yugkartik007.github.io/sw26-portal-tab/ (open this URL in two separate windows placed next to each other)

![Single window slingshot](screenshots/single-window.png)
![Two windows connected side by side](screenshots/two-windows.png)
![Four windows with ball running](screenshots/four-windows.png)
![Multiple balls colliding](screenshots/multiple-balls.png)
![Light mode and gravity synced](screenshots/light-gravity.png)

Demo video: [Watch on YouTube](https://youtu.be/t7hG2rk_yM0) · [screenshots/demo.mov](screenshots/demo.mov)

## What it does

- **Physics, slingshot & multi-ball:** Smooth `requestAnimationFrame` delta-time loop. Click and drag anywhere in the arena to slingshot from your cursor with a live aim line and 10 trajectory preview dots, add up to 5 colored balls (`+ BALL` / `+`) with elastic ball-to-ball collisions, toggle `Gravity` (`G`) or Light/Dark Glass mode (`L`) synced across windows, or open the `?` shortcut guide.
- **Peer discovery & fast bounds polling:** Uses `BroadcastChannel` (`portaltab-sync`) with `OPEN 2ND WINDOW` to launch a side-by-side peer, plus 150ms window-move detection so dragging windows together opens the portal right away.
- **Side-by-side portal & seam ghost:** Each window shares its screen position and size (`getScreenBounds`). When two windows touch left-to-right with enough vertical overlap, the shared edge glows green, renders a split-ball seam ghost while crossing, emits a portal ripple, and increments the `HANDOFFS` counter.
- **Heartbeat timeout:** Windows ping every 500ms. If you close one window (or it stops responding for 2 seconds), `sweepPeers()` marks it offline and turns the portal back into a solid wall.

## Running locally

Because `BroadcastChannel` requires both windows to share the same origin, serve the folder over localhost (`python3 -m http.server`) and open `http://localhost:8000` in two separate browser windows.

## How handoff & alignment work (`script.js`)

- **Shared coordinates & Y alignment (`getScreenBounds`, `sideBySide`, `onHandoff`):**
  When the ball crosses an open edge, `doHandoff()` sends a `handoff` message over `BroadcastChannel` containing `{ type: 'handoff', to, fromEdge, ball: { x, y, vx, vy } }`.
  Each window calculates its content area's screen position via `getScreenBounds()`, adding `outerHeight - innerHeight` to `screenY` to account for the browser's top bar/chrome. `sideBySide()` stores `yDelta = s.y - p.y` (the vertical offset between our window and the peer). When `onHandoff()` receives the ball, it sets `ball.y = msg.ball.y - yDelta` (clamped inside the viewport), so even if Window B is dragged lower than Window A on your monitor, the ball lines up at the same height.

- **Preventing duplicate handoffs (`update` and `doHandoff`):**
  In the frame where `ball.x` hits the open edge (`<= BALL_R` or `>= W - BALL_R`), `update()` calls `doHandoff()` instead of bouncing. `doHandoff()` immediately checks `if (ball.inTransit) return;`, sets `ball.inTransit = true`, and sets `ball.present = false` so the ball stops rendering and updating in the sender window right away. It sends one targeted message (`to: portal.peer.id`) and re-arms `inTransit` after 300ms, so it can't fire multiple handoff messages or spawn duplicate balls.

## Idea & how I built it

The idea was to make two separate browser windows behave like one continuous physics chamber, without any backend or external libraries—just `BroadcastChannel` and each window's live screen coordinates.

1. Built the single-window physics loop (`requestAnimationFrame` with delta time) and click-and-drag slingshot with a live aim line and 10 trajectory preview dots.
2. Added `BroadcastChannel` peer discovery with `OPEN 2ND WINDOW`, 150ms bounds polling for fast window-drag detection, and a 2-second timeout sweep so closed windows revert to solid walls.
3. Implemented `getScreenBounds()` alignment, green portal edge glow, split-ball seam ghost rendering (`ghost` messages while straddling the edge), portal ripples, and a `HANDOFFS` counter.
4. Added synced `Gravity` (`G` key) and a Light/Dark Apple Liquid Glass dock & header toggle that stay in sync across both windows.

## Issues & bugs I ran into

- **Vertical misalignment between windows:** Early handoffs used raw `window.screenY`, which ignored the browser's toolbar/tab bar height and shifted the ball up or down when crossing into the second window. Added `outerHeight - innerHeight` in `getScreenBounds()` to align the actual viewport coordinates.
- **Two balls spawning when opening a 2nd window:** Both windows auto-spawned a ball on load, leaving two independent balls bouncing at once. Fixed it by having `boot()` wait 300ms for a peer's `hasBall` heartbeat before spawning, and having `SPAWN / RESET BALL` broadcast `claim` so only one ball is active across the desktop.
- **Duplicate handoffs on edge crossing:** Without a transit lock, consecutive frames near the portal edge fired multiple `handoff` messages. Added `ball.inTransit` and cleared `ball.present` immediately on send.
- **False popup warning toast:** `window.open()` can return `null` in some browsers/webviews even when the 2nd window opens and links over `BroadcastChannel`. Added a 600ms check on `peers.size` before showing the fallback toast.
- **`BroadcastChannel` not connecting on `file://`:** Opening `index.html` directly from disk gave each window an opaque origin so peers couldn't see each other; serving over `http://localhost` fixed peer discovery.
