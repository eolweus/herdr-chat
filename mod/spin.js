import { div, svg, View, PathBuilder } from "gpui-kit";
import { theme } from "herdr";

const PERIOD = 1500;
const POOL = 4;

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

const spins = new Map();
let nextId = 1;

class Spin extends View {
  init(props, cx) {
    spins.set(props.id, this);
    this.drawn = this.wanted = 0;
    // A spin that isn't drawn never renders: idle probes find out when it's shown again.
    const tick = (cx) => {
      if (!spins.has(props.id)) return;
      cx.notify();
      cx.timer.after(Date.now() - Math.max(this.drawn, this.wanted) < 250 ? 33 : 250, tick);
    };
    cx.timer.after(33, tick);
  }
  render() {
    const now = this.drawn = Date.now();
    const S = 14, cx = S / 2, cy = S * 0.56, R = S * 0.46;
    const p = (now % PERIOD) / PERIOD;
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
        [cx + ox, cy + oy],
        [cx + Math.cos(a1) * R + ox, cy + Math.sin(a1) * R + oy],
        [cx + Math.cos(a2) * R + ox, cy + Math.sin(a2) * R + oy],
      ], true);
    }
    return div().size(S).flex_none().child(window.paint_path(b.build(), theme().working).size(S));
  }
}

export function makeSpinPool(cx, old) {
  for (const s of old ?? []) { spins.delete(s.id); s.entity.release(); }
  return Array.from({ length: POOL }, () => {
    const id = nextId++;
    return { id, entity: cx.new(Spin, { id }) };
  });
}

let pool = [];
let used = 0;

export function useSpinPool(p) {
  pool = p ?? [];
  used = 0;
}

const PIECES = [["bottom", 0, 1], ["left", -0.866, -0.5], ["right", 0.866, -0.5]];

function splitSpinner(size) {
  const t = Math.round(size * 0.75);
  const pad = (size - t) / 2;
  const d = t * 0.2;
  const loop = (from, to) => ({ from, to, period: PERIOD, easing: "ease-in-out" });
  return div().relative().size(size).flex_none().children(PIECES.map(([name, x, y]) =>
    div().absolute().top(pad).size(t).left(pad).when(x !== 0, (el) => el.loop("left", loop(pad, pad + x * d)))
      .child(svg(`mods/herdr-chat/icons/tri-${name}.svg`).absolute().left(0).size(t).top(0).loop("top", loop(0, y * d)))));
}

export function spinner(size = 14) {
  const s = used < pool.length ? pool[used++] : null;
  const spin = s && spins.get(s.id);
  if (!spin) return splitSpinner(size);
  spin.wanted = Date.now();
  return s.entity;
}
