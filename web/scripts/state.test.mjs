import assert from "node:assert/strict";
import test from "node:test";
import { fakeR2 } from "./fake-r2.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bucket, downloadArchive, uploadArchive } from "./state.mjs";

test("archives: uploaded in parts, rebuilt byte for byte, damage refused, old sets removed", async () => {
  const r2 = fakeR2();
  const port = await r2.listen();
  const b = bucket({ R2_ACCOUNT_ID: "a", R2_STATE_BUCKET: "state", R2_STATE_ACCESS_KEY_ID: "k", R2_STATE_SECRET_ACCESS_KEY: "s",
                     R2_ENDPOINT: `http://127.0.0.1:${port}` });
  const dir = mkdtempSync(path.join(tmpdir(), "state-test-"));
  const file = (name, bytes) => { const p = path.join(dir, name); if (bytes) writeFileSync(p, bytes); return p; };
  try {
    // the old single-object form is still read when an archive has no manifest
    await b.put("archives/raw.tar.gz", Buffer.from("legacy archive"));
    assert.equal(await downloadArchive(b, "raw", file("legacy")), 14);
    assert.equal(readFileSync(file("legacy"), "utf8"), "legacy archive");
    await assert.rejects(downloadArchive(b, "nothing", file("none")), /archive nothing not found/);

    // 10 bytes in parts of 4: three parts (4, 4, 2), and the manifest is preferred to the old object
    const bytes = Buffer.from("0123456789");
    assert.deepEqual(await uploadArchive(b, "raw", file("a", bytes), 4), { size: 10, parts: 3 });
    assert.equal(await downloadArchive(b, "raw", file("a-out")), 10);
    assert.deepEqual(readFileSync(file("a-out")), bytes);
    const manifest = JSON.parse((await b.get("archives/raw.parts.json")).bytes.toString());
    assert.deepEqual(manifest.parts.map((p) => p.size), [4, 4, 2]);

    // an exact multiple, a single part, and an empty archive
    assert.equal((await uploadArchive(b, "x8", file("b", Buffer.from("abcdefgh")), 4)).parts, 2);
    assert.equal((await uploadArchive(b, "x1", file("c", Buffer.from("ab")), 4)).parts, 1);
    assert.deepEqual(await uploadArchive(b, "x0", file("d", Buffer.alloc(0)), 4), { size: 0, parts: 1 });
    assert.equal(await downloadArchive(b, "x0", file("d-out")), 0);
    assert.equal(readFileSync(file("d-out")).length, 0);

    // a damaged part is refused
    r2.objects.get(`state/${manifest.parts[1].key}`).body = Buffer.from("XXXX");
    await assert.rejects(downloadArchive(b, "raw", file("bad")), /does not match/);

    // only the newest two sets are kept, and the newest is the one read
    await uploadArchive(b, "raw", file("e", Buffer.from("second")), 4);
    await uploadArchive(b, "raw", file("f", Buffer.from("third!")), 4);
    const sets = new Set((await b.list("archives/raw.parts/")).map((k) => k.split("/")[2]));
    assert.equal(sets.size, 2);
    assert.ok(!sets.has(manifest.id));
    await downloadArchive(b, "raw", file("f-out"));
    assert.equal(readFileSync(file("f-out"), "utf8"), "third!");
  } finally {
    await r2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state bucket: checked downloads, and a store never silently overwritten", async () => {
  const r2 = fakeR2();
  const port = await r2.listen();
  const b = bucket({ R2_ACCOUNT_ID: "a", R2_STATE_BUCKET: "state", R2_STATE_ACCESS_KEY_ID: "k", R2_STATE_SECRET_ACCESS_KEY: "s",
                     R2_ENDPOINT: `http://127.0.0.1:${port}` });
  try {
    assert.equal(await b.get("store/live/live.sqlite"), null);

    const first = await b.put("store/live/live.sqlite", Buffer.from("v1"), { "If-None-Match": "*" });
    await assert.rejects(b.put("store/live/live.sqlite", Buffer.from("other"), { "If-None-Match": "*" }), /not overwritten/);

    const runA = await b.get("store/live/live.sqlite");                 // two runs download the same version
    const runB = await b.get("store/live/live.sqlite");
    assert.equal(runA.etag, first);
    await b.put("store/live/live.sqlite", Buffer.from("v2 from A"), { "If-Match": runA.etag });
    await assert.rejects(b.put("store/live/live.sqlite", Buffer.from("v2 from B"), { "If-Match": runB.etag }), /changed since/);
    assert.equal((await b.get("store/live/live.sqlite")).bytes.toString(), "v2 from A");   // A's work kept, B refused

    r2.objects.get("state/store/live/live.sqlite").body = Buffer.from("tampered");          // damaged in storage
    await assert.rejects(b.get("store/live/live.sqlite"), /does not match its recorded sha256/);

    await b.put("store/live/backups/20261109T000000Z.sqlite", Buffer.from("x"));
    await b.put("store/live/backups/20261110T000000Z.sqlite", Buffer.from("y"));
    assert.deepEqual(await b.list("store/live/backups/"),
                     ["store/live/backups/20261109T000000Z.sqlite", "store/live/backups/20261110T000000Z.sqlite"]);
  } finally {
    await r2.close();
  }
});
