import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

// Test files share one loaded keys module, so they share one config folder; the app key stays out of the Keychain.
process.env.HERDR_CHAT_CONFIG ??= mkdtempSync(`${tmpdir()}/hc-keys-`);
process.env.HERDR_CHAT_APP_KEY_FILE ??= `${process.env.HERDR_CHAT_CONFIG}/app-key`;
process.env.HERDR_CHAT_STATE ??= mkdtempSync(`${tmpdir()}/hc-state-`);
export const dir = process.env.HERDR_CHAT_CONFIG!;
