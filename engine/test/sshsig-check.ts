const k = await import("../src/keys");
const out: Record<string, unknown> = {};
const list = await k.signMembers([{ machine: "a", ...k.publicKeys() }]);
out.alg = list.alg;
out.armored = list.sig.startsWith("-----BEGIN SSH SIGNATURE-----");
out.first = k.setMembers(list);
await Bun.sleep(2);
const next = await k.signMembers([{ machine: "a", ...k.publicKeys() }]);
try { k.setMembers({ ...next, members: [...next.members, { ...next.members[0]!, machine: "evil" }] }); out.tampered = "accepted"; } catch (e: any) { out.tampered = e.message; }
try { k.setMembers({ ...next, alg: undefined }); out.downgraded = "accepted"; } catch (e: any) { out.downgraded = e.message; }
out.second = k.setMembers(next);
console.log(JSON.stringify(out));
