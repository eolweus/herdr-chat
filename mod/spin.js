import { div, image } from "gpui-kit";

const PIECES = [["bottom", 0, 1], ["left", -0.866, -0.5], ["right", 0.866, -0.5]];
const PERIOD = 1500;

export function spinner(size = 14) {
  const t = Math.round(size * 0.75);
  const pad = (size - t) / 2;
  const d = t * 0.2;
  const loop = (from, to) => ({ from, to, period: PERIOD, easing: "ease-in-out" });
  return div().relative().size(size).flex_none().children(PIECES.map(([name, x, y]) =>
    div().absolute().top(pad).size(t).left(pad).when(x !== 0, (el) => el.loop("left", loop(pad, pad + x * d)))
      .child(image(`mods/herdr-chat/icons/tri-${name}.svg`).absolute().left(0).size(t).top(0).loop("top", loop(0, y * d)))));
}
