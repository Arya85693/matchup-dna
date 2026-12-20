#!/usr/bin/env node
/**
 * Moves the forecasting state between a machine and the private state bucket (Cloudflare R2), for runs on GitHub
 * Actions (Phase 8). The state bucket is separate from the site's bucket; the site's key cannot read it.
 *
 *     node web/scripts/state.mjs pack <name> <path> [...] [--exclude <pattern> ...]
 *                                                                    tar.gz the paths (from the repo root) and upload
 *     node web/scripts/state.mjs unpack <name>                       download, check, and extract into the repo root
 *     node web/scripts/state.mjs pull-store <slot> [--allow-missing]  download store/<slot>/live.sqlite
 *     node web/scripts/state.mjs push-store <slot>                    upload it back, only if nobody changed it meanwhile
 *     node web/scripts/state.mjs put <key> <file> | get <key> <file>  one file (e.g. a rehearsal store for comparison)
 *
 * <slot> is "live" for the official store and "shadow" for the trial runs, which never touch the official one.
 * Keys: R2_ACCOUNT_ID, R2_STATE_BUCKET, R2_STATE_ACCESS_KEY_ID, R2_STATE_SECRET_ACCESS_KEY, from the environment
 * (GitHub secrets) or web/.env.state (never committed).
 *
 * Safety rules:
 * - Every object carries the sha256 of its bytes; a download that does not match is refused.
 * - push-store uploads with If-Match on the version pull-store downloaded (If-None-Match for a new store), so two runs
 *   can never silently overwrite each other: the later upload is refused (HTTP 412) and the run fails loudly.
 * - Each push-store also keeps a dated backup copy (store/<slot>/backups/), the newest BACKUPS kept.
 * - An archive is uploaded in parts of at most PART_BYTES (archives/<name>.parts/<id>/000, 001, ...), then a manifest
 *   (archives/<name>.parts.json) naming them, written last, so a reader only ever sees a complete set. Node's fetch
 *   cannot send a body of about 2 GiB or more ("fetch failed"), and the main-tour archive passed that size in
 *   December 2026. The newest PART_SETS_KEPT sets are kept. unpack still reads the old single-object form
 *   (archives/<name>.tar.gz) when an archive has no manifest yet.
 */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync,
         writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AwsClient } from "aws4fetch";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WEB, "..");
const BACKUPS = 60;
const PART_BYTES = 512 * 1024 * 1024;   // well under the ~2 GiB a single fetch body can carry
const PART_SETS_KEPT = 2;               // the new set and the one before it, which a reader may still be fetching
const SLOTS = new Set(["live", "shadow", "itf"]);   // itf: the ITF extension's store (data/store/itf.sqlite)
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// On Windows, Windows' own tar (bsdtar). Git Bash's GNU tar, first on the PATH on GitHub's Windows machines, reads
// "C:\..." as a remote host called C.
const TAR = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

export function bucket(env = process.env) {
  const { R2_ACCOUNT_ID: account, R2_STATE_BUCKET: name = "matchup-dna-state",
          R2_STATE_ACCESS_KEY_ID: id, R2_STATE_SECRET_ACCESS_KEY: secret } = env;
  if (!account || !id || !secret) throw new Error("state keys are missing (R2_ACCOUNT_ID, R2_STATE_ACCESS_KEY_ID, R2_STATE_SECRET_ACCESS_KEY)");
  const endpoint = (env.R2_ENDPOINT ?? `https://${account}.r2.cloudflarestorage.com`).replace(/\/$/, "");
  const client = new AwsClient({ accessKeyId: id, secretAccessKey: secret, service: "s3", region: "auto", retries: 0 });
  const url = (key) => `${endpoint}/${name}/${key.split("/").map(encodeURIComponent).join("/")}`;

  async function call(key, init, minutes = 10, target = url(key)) {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(await client.sign(target, init), { signal: AbortSignal.timeout(minutes * 60_000) });
        if (response.status < 500 || attempt === 3) return response;
      } catch (error) {
        if (attempt === 3) throw error;
      }
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  return {
    /** Uploads bytes with their sha256 as metadata. `condition`: {"If-Match": etag} or {"If-None-Match": "*"}. */
    async put(key, bytes, condition = {}) {
      const response = await call(key, { method: "PUT", body: bytes, headers: {
        "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "x-amz-meta-sha256": sha256(bytes),
        "Content-Type": "application/octet-stream", ...condition } });
      const text = await response.text();
      if (response.status === 412) throw new Error(`${key} changed since it was downloaded (or already exists); not overwritten`);
      if (!response.ok) throw new Error(`upload ${key}: ${response.status} ${text.slice(0, 200)}`);
      return response.headers.get("etag");
    },
    /** {bytes, etag} or null when absent; refuses bytes that do not match their recorded sha256. */
    async get(key) {
      const response = await call(key, { method: "GET" });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`download ${key}: ${response.status} ${(await response.text()).slice(0, 200)}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const recorded = response.headers.get("x-amz-meta-sha256");
      if (recorded && recorded !== sha256(bytes)) throw new Error(`${key} does not match its recorded sha256; refused`);
      return { bytes, etag: response.headers.get("etag") };
    },
    async list(prefix) {
      const target = `${endpoint}/${name}?list-type=2&prefix=${encodeURIComponent(prefix)}`;
      const response = await call(prefix, { method: "GET" }, 2, target);
      const xml = await response.text();
      return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]);
    },
    async remove(key) {
      const response = await call(key, { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw new Error(`delete ${key}: ${response.status}`);
    },
  };
}

/** Uploads `file` as archive `name` in parts, then its manifest, then removes all but the newest sets; returns its size. */
export async function uploadArchive(b, name, file, partBytes = PART_BYTES) {
  const size = statSync(file).size;
  const id = `${new Date().toISOString().replace(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`;   // sorts by time
  const prefix = `archives/${name}.parts/`;
  const whole = createHash("sha256");
  const parts = [];
  const fd = openSync(file, "r");
  try {
    for (let offset = 0, i = 0; offset < size || i === 0; offset += partBytes, i++) {
      const bytes = Buffer.alloc(Math.min(partBytes, size - offset));
      for (let done = 0; done < bytes.length;) {
        const read = readSync(fd, bytes, done, bytes.length - done, offset + done);
        if (read === 0) throw new Error(`${file} ended early`);
        done += read;
      }
      whole.update(bytes);
      const key = `${prefix}${id}/${String(i).padStart(3, "0")}`;
      await b.put(key, bytes);
      parts.push({ key, size: bytes.length, sha256: sha256(bytes) });
    }
  } finally {
    closeSync(fd);
  }
  const manifest = { id, size, sha256: whole.digest("hex"), parts };
  await b.put(`archives/${name}.parts.json`, Buffer.from(JSON.stringify(manifest, null, 1)));
  const keys = await b.list(prefix);
  const sets = [...new Set(keys.map((k) => k.slice(prefix.length).split("/")[0]))].sort();
  const old = new Set(sets.filter((s) => s !== id).slice(0, Math.max(0, sets.length - PART_SETS_KEPT)));
  for (const key of keys) if (old.has(key.slice(prefix.length).split("/")[0])) await b.remove(key);
  return { size, parts: parts.length };
}

/** Downloads archive `name` into `file` (its parts, or the old single object), checking every byte; returns its size. */
export async function downloadArchive(b, name, file) {
  const listed = await b.get(`archives/${name}.parts.json`);
  if (!listed) {
    const found = await b.get(`archives/${name}.tar.gz`);
    if (!found) throw new Error(`archive ${name} not found`);
    writeFileSync(file, found.bytes);
    return found.bytes.length;
  }
  const manifest = JSON.parse(listed.bytes.toString("utf8"));
  const whole = createHash("sha256");
  const fd = openSync(file, "w");
  try {
    for (const part of manifest.parts) {
      const found = await b.get(part.key);
      if (!found) throw new Error(`${part.key} is missing: archive ${name} is incomplete`);
      if (found.bytes.length !== part.size || sha256(found.bytes) !== part.sha256) {
        throw new Error(`${part.key} does not match the archive's manifest; refused`);
      }
      for (let done = 0; done < found.bytes.length;) done += writeSync(fd, found.bytes, done, found.bytes.length - done);
      whole.update(found.bytes);
    }
  } finally {
    closeSync(fd);
  }
  if (whole.digest("hex") !== manifest.sha256) throw new Error(`archive ${name} does not match its manifest; refused`);
  return manifest.size;
}

const storeFile = (slot) => path.join(ROOT, "data", "store", slot === "live" ? "live.sqlite" : `${slot}.sqlite`);
const etagFile = (slot) => path.join(ROOT, "data", "store", `.${slot}.etag`);

async function main([command, ...args]) {
  const envFile = path.join(WEB, ".env.state");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const b = bucket();
  if (command === "pack") {
    const [name, ...rest] = args;
    const paths = [], excludes = ["*.etag"];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] !== "--exclude") paths.push(rest[i]);
      else if (rest[i + 1]) excludes.push(rest[++i]);
      else throw new Error("--exclude needs a pattern");
    }
    if (!name || !paths.length) throw new Error("pack <name> <path> [...] [--exclude <pattern> ...]");
    const archive = path.join(tmpdir(), `state-${name}-${process.pid}.tar.gz`);
    try {
      execFileSync(TAR, ["-czf", archive, ...excludes.flatMap((p) => ["--exclude", p]), ...paths],
                   { cwd: ROOT, stdio: "inherit" });
      const { size, parts } = await uploadArchive(b, name, archive);
      console.log(`packed ${name}: ${(size / 1e6).toFixed(1)} MB in ${parts} part(s) (${paths.join(", ")})`);
    } finally {
      rmSync(archive, { force: true });
    }
  } else if (command === "unpack") {
    const [name] = args;
    const archive = path.join(tmpdir(), `state-${name}-${process.pid}.tar.gz`);
    try {
      const size = await downloadArchive(b, name, archive);
      execFileSync(TAR, ["-xzf", archive], { cwd: ROOT, stdio: "inherit" });
      console.log(`unpacked ${name}: ${(size / 1e6).toFixed(1)} MB`);
    } finally {
      rmSync(archive, { force: true });
    }
  } else if (command === "pull-store") {
    const [slot, flag] = args;
    if (!SLOTS.has(slot)) throw new Error(`slot must be one of ${[...SLOTS].join(", ")}`);
    mkdirSync(path.dirname(storeFile(slot)), { recursive: true });
    const found = await b.get(`store/${slot}/live.sqlite`);
    if (!found) {
      if (flag !== "--allow-missing") throw new Error(`no ${slot} store in the state bucket`);
      writeFileSync(etagFile(slot), "*");
      console.log(`no ${slot} store yet; the first push will create it`);
      return;
    }
    writeFileSync(storeFile(slot), found.bytes);
    writeFileSync(etagFile(slot), found.etag);
    console.log(`pulled ${slot} store: ${(found.bytes.length / 1e6).toFixed(1)} MB, sha256 ${sha256(found.bytes).slice(0, 12)}`);
  } else if (command === "push-store") {
    const [slot] = args;
    if (!SLOTS.has(slot)) throw new Error(`slot must be one of ${[...SLOTS].join(", ")}`);
    if (!existsSync(etagFile(slot))) throw new Error(`pull-store ${slot} first: there is no version to check against`);
    const etag = readFileSync(etagFile(slot), "utf8").trim();
    const bytes = readFileSync(storeFile(slot));
    const condition = etag === "*" ? { "If-None-Match": "*" } : { "If-Match": etag };
    const next = await b.put(`store/${slot}/live.sqlite`, bytes, condition);
    writeFileSync(etagFile(slot), next);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    await b.put(`store/${slot}/backups/${stamp}.sqlite`, bytes);
    const backups = (await b.list(`store/${slot}/backups/`)).sort();
    for (const old of backups.slice(0, Math.max(0, backups.length - BACKUPS))) await b.remove(old);
    console.log(`pushed ${slot} store: ${(bytes.length / 1e6).toFixed(1)} MB, sha256 ${sha256(bytes).slice(0, 12)}; backup ${stamp}`);
  } else if (command === "put") {
    const [key, file] = args;
    await b.put(key, readFileSync(path.resolve(file)));
    console.log(`put ${key}`);
  } else if (command === "get") {
    const [key, file] = args;
    const found = await b.get(key);
    if (!found) throw new Error(`${key} not found`);
    mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    writeFileSync(path.resolve(file), found.bytes);
    console.log(`got ${key}`);
  } else {
    throw new Error("commands: pack, unpack, pull-store, push-store, put, get");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`state: ${error.message}`);
    process.exitCode = 1;
  }
}
