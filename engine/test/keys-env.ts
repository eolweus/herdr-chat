import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

// Preloaded by bunfig.toml: engine modules read these paths once on import, so a test file that imports src before this would use the real config and state.
process.env.HERDR_CHAT_CONFIG ??= mkdtempSync(`${tmpdir()}/hc-keys-`);
process.env.HERDR_CHAT_APP_KEY_FILE ??= `${process.env.HERDR_CHAT_CONFIG}/app-key`;
process.env.HERDR_CHAT_STATE ??= mkdtempSync(`${tmpdir()}/hc-state-`);
process.env.HERDR_CHAT_MESSAGES ??= `${process.env.HERDR_CHAT_STATE}/handoffs.db`;
process.env.HERDR_CHAT_MESSAGE_FILES ??= `${process.env.HERDR_CHAT_STATE}/files`;
process.env.HERDR_CHAT_PANES ??= `${process.env.HERDR_CHAT_STATE}/panes.json`;
process.env.HERDR_CHAT_AUDIT ??= `${process.env.HERDR_CHAT_STATE}/audit.jsonl`;
export const dir = process.env.HERDR_CHAT_CONFIG!;
