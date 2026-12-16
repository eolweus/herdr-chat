import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// An ordinary key in a throwaway ssh-agent signs the way Secretive's Secure Enclave key does.
test("member lists signed through an SSH agent verify with ssh-keygen and pin that key", () => {
  const dir = mkdtempSync(`${tmpdir()}/hc-sshsig-`);
  Bun.spawnSync(["ssh-keygen", "-q", "-t", "ecdsa", "-b", "384", "-N", "", "-C", "test", "-f", `${dir}/k`]);
  const agent = Bun.spawn(["ssh-agent", "-D", "-a", `${dir}/agent.sock`], { stdout: "ignore", stderr: "ignore" });
  try {
    for (let i = 0; i < 50 && !Bun.spawnSync(["test", "-S", `${dir}/agent.sock`]).success; i++) Bun.sleepSync(20);
    expect(Bun.spawnSync(["ssh-add", `${dir}/k`], { env: { ...process.env, SSH_AUTH_SOCK: `${dir}/agent.sock` }, stderr: "ignore" }).exitCode).toBe(0);
    writeFileSync(`${dir}/app-key.ssh.pub`, readFileSync(`${dir}/k.pub`));
    const r = Bun.spawnSync([process.execPath, "run", `${import.meta.dir}/sshsig-check.ts`], { env: { ...process.env, HERDR_CHAT_CONFIG: dir, HERDR_CHAT_APP_AGENT: `${dir}/agent.sock`, HERDR_CHAT_APP_KEY_FILE: `${dir}/unused` }, stdout: "pipe", stderr: "pipe" });
    const out = JSON.parse(r.stdout.toString() || `{"stderr": ${JSON.stringify(r.stderr.toString())}}`);
    expect(out).toEqual({
      alg: "sshsig", armored: true, first: { ok: true, pinned: true },
      tampered: "member list signature doesn't verify", downgraded: "member list signature doesn't verify",
      second: { ok: true, pinned: false },
    });
    expect(readFileSync(`${dir}/app-key.pub`, "utf8")).toStartWith("ecdsa-sha2-nistp384 ");
  } finally {
    agent.kill();
  }
});
