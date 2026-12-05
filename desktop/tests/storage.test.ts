import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Disk } from "../src/storage";

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "oxa-storage-"));

test("only an old keychain key without a private key needs the keychain", () => {
  const root = folder();
  assert.equal(Disk.needsKeychain(root), false);
  fs.writeFileSync(path.join(root, "device-key"), "old");
  assert.equal(Disk.needsKeychain(root), process.platform !== "win32");
  fs.writeFileSync(path.join(root, "device.key"), Buffer.alloc(32));
  assert.equal(Disk.needsKeychain(root), false);
});

test("an unreadable keychain library is kept aside, not deleted", () => {
  const root = folder();
  fs.writeFileSync(path.join(root, "device-key"), "old");
  fs.writeFileSync(path.join(root, "library-guest.vault"), "sealed");
  fs.writeFileSync(path.join(root, "notes.txt"), "keep");
  Disk.setAside(root);
  const aside = fs
    .readdirSync(root)
    .find((n) => n.startsWith("keychain-library-"))!;
  assert.deepEqual(fs.readdirSync(path.join(root, aside)).sort(), [
    "device-key",
    "library-guest.vault",
  ]);
  assert.ok(fs.existsSync(path.join(root, "notes.txt")));
});
