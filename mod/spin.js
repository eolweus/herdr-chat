import { svg } from "gpui-kit";

export const spinner = (size = 12) => svg("mods/herdr-chat/icons/orbit.svg").size(size).flex_none().spin(900);
