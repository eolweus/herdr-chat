# Rotating triangle spinner

The chat's spinner (`mod/spin.js`) is a triangle that turns 120° with an eased snap while its three pieces split apart and rejoin. It's modelled on a CSS loader (`conic-gradient` triangle, `l27` keyframes).

The app has no native eased rotation and can't rotate a group, so it's drawn from JavaScript. Each spinner is its own small view that paints the three pieces with `window.paint_path` and re-renders every 33 ms while drawn. A view can only be made in `init`, a handler or a task, never in `render`. So each `HerdrChat` copy (except viewers, files and MCP dialogs) makes a pool of four in `init`, `render` hands them out with `useSpinPool`, and `spinner()` takes the next one. A fifth spinner on screen falls back to the native split-only triangle (`.loop()` on left/top, no rotation).

An undrawn view never renders, so a spinner whose view hasn't drawn for 250 ms drops to a 250 ms tick. Those ticks only notify, to notice when it's shown again.

## Cost

Measured on 2026-12-22 with `top -pid` on Herdr, 60 spinners on screen, two rounds:

| | Round 1 | Round 2 |
|---|---|---|
| No spinners | 27.8% | 25.6% |
| 60 native split-only | 27.3% | 38.0% |
| 60 rotating | 45.0% | 44.6% |

That's about 0.3% of a core per visible spinner. The native one is lost in the noise and stops while off screen.

With the pools in every chat pane and no spinner on screen, Herdr idled at 17.8% (2026-12-22), below the earlier baselines.
