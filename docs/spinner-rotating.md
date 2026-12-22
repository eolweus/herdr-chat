# Rotating triangle spinner

The chat's spinner (`mod/spin.js`) is a triangle that turns 120° with an eased snap while its three pieces split apart and rejoin. It's modelled on a CSS loader (`conic-gradient` triangle, `l27` keyframes).

The app has no native eased rotation and can't rotate a group, so it's drawn from JavaScript. Each spinner is its own small view that paints the three pieces with `window.paint_path` and re-renders every 33 ms while drawn. A view can only be made in `init`, a handler or a task, never in `render`. So each `HerdrChat` copy (except viewers, files and MCP dialogs) has a `SpinPool`. A check every 500 ms makes four spinner views once a render asks for a spinner. It releases them once none has drawn and no render has asked for 2 s, so idle and hidden panes hold none. `render` hands them out with `useSpinPool`, and `spinner()` takes the next one. Past four, it falls back to the native split-only triangle (`.loop()` on left/top, no rotation).

Fail-safes, so views can't pile up:

- At most 32 spinner views are alive across all panes; past that, pools get native ones.
- A spinner that hasn't drawn or been asked for in 10 s stops its own timer and deregisters, even if its pool's check is dead.
- Closing a pane releases its pool.

While drawn, a spinner ticks every 33 ms; undrawn, every 250 ms, only to notice when it's shown again.

Tested 2026-12-22 in a throwaway overlay with 10 pools: 32 alive while shown, 0 about 3 s after hiding. With the pool checks cancelled, all 32 deregistered 10 s after their last draw.

## Cost

Measured on 2026-12-22 with `top -pid` on Herdr, 60 spinners on screen, two rounds:

| | Round 1 | Round 2 |
|---|---|---|
| No spinners | 27.8% | 25.6% |
| 60 native split-only | 27.3% | 38.0% |
| 60 rotating | 45.0% | 44.6% |

That's about 0.3% of a core per visible spinner. The native one is lost in the noise and stops while off screen.
