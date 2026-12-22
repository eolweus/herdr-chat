# Rotating triangle spinner (not in use)

The chat uses the native split-only triangle in `mod/spin.js`. This is the full effect: the triangle turns 120° with an eased snap, and its three pieces split apart and rejoin. It's modelled on a CSS loader (`conic-gradient` triangle, `l27` keyframes).

The app has no native eased rotation and can't rotate a group, so this one is drawn from JavaScript: each spinner is its own small view that re-renders every 33 ms and paints the three pieces with `window.paint_path`.

## Cost

Measured on 2026-12-22 with `top -pid` on Herdr, 60 spinners on screen, two rounds:

| | Round 1 | Round 2 |
|---|---|---|
| No spinners | 27.8% | 25.6% |
| 60 native split-only | 27.3% | 38.0% |
| 60 rotating (this file) | 45.0% | 44.6% |

That's about 0.3% of a core per visible spinner. The native one is lost in the noise. Neither costs anything while off screen.

## Switching to it

`spinner()` is called while rendering, but a view (`cx.new`) can only be made in `init`, a handler or a task. Each place that shows a spinner needs a `Spin` entity created ahead of time and kept on its view. The places are in `rows.js`, `task.js`, `composer.js`, `side.js` and `markdown.js`. Pass the colour in as a prop: the code below uses the theme's working colour in place of the benchmark's fixed hex.

```js
import { div, View, PathBuilder } from "gpui-kit";

const PERIOD = 1500;

function bezier(x1, y1, x2, y2) {
  const f = (a, b, t) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  return (x) => {
    let lo = 0, hi = 1;
    for (let i = 0; i < 20; i++) { const m = (lo + hi) / 2; if (f(x1, x2, m) < x) lo = m; else hi = m; }
    return f(y1, y2, (lo + hi) / 2);
  };
}
const turn = bezier(0.3, 1, 0, 1);
const ease = bezier(0.25, 0.1, 0.25, 1);

export class Spin extends View {
  init(props, cx) {
    this.color = props?.color ?? "#d97757";
    this.size = props?.size ?? 14;
    this.now = Date.now();
    cx.timer.every(33, (cx) => { this.now = Date.now(); cx.notify(); });
  }
  update(props) {
    if (props?.color) this.color = props.color;
  }
  render() {
    const S = this.size, cxp = S / 2, cyp = S * 0.56, R = S * 0.46;
    const p = (this.now % PERIOD) / PERIOD;
    const rot = p < 0.3 ? 0 : p < 0.7 ? 120 * turn((p - 0.3) / 0.4) : 0;
    const open = p < 0.3 ? ease(p / 0.3) : p < 0.7 ? 1 : 1 - ease((p - 0.7) / 0.3);
    const d = open * S * 0.14;
    const v = [-90, 30, 150].map((a) => ((a + rot) * Math.PI) / 180);
    const b = PathBuilder.fill();
    for (let i = 0; i < 3; i++) {
      const a1 = v[i], a2 = v[(i + 1) % 3];
      const mid = Math.atan2(Math.sin(a1) + Math.sin(a2), Math.cos(a1) + Math.cos(a2));
      const ox = Math.cos(mid) * d, oy = Math.sin(mid) * d;
      b.add_polygon([
        [cxp + ox, cyp + oy],
        [cxp + Math.cos(a1) * R + ox, cyp + Math.sin(a1) * R + oy],
        [cxp + Math.cos(a2) * R + ox, cyp + Math.sin(a2) * R + oy],
      ], true);
    }
    return div().size(S).flex_none().child(window.paint_path(b.build(), this.color).size(S));
  }
}
```

The `color` and `size` props were added after the benchmark and haven't been run. The timer runs as long as the view exists, hidden or not (not measured), so release the entity when its spinner goes away.
