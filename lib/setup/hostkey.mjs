// This computer's host key: an Ed25519 key pair made here, on the user's own machine.
//
// The private half is written once, to a file created with O_EXCL|O_NOFOLLOW, mode 600, in a
// folder of mode 700. It is never printed, logged, put in argv or sent anywhere. Only the public
// half (`x`, the JWK public value mupot's register_agent_key takes) ever leaves this module.
// Reading it back goes through loadHostKey (lib/channel.mjs), the same check the service uses.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadHostKey } from "../channel.mjs";

// Why a key file cannot be used, in plain words, or null when it is fine. Mirrors loadHostKey's
// refusals so the doctor can name the fix instead of "invalid".
export function keyFileProblem(file, { uid = process.getuid?.() } = {}) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return e.code === "ENOENT" ? "missing" : `unreadable (${e.code})`;
  }
  if (st.isSymbolicLink()) return "a symlink (seatlink only reads the real file)";
  if (!st.isFile()) return "not a regular file";
  if (uid !== undefined && st.uid !== uid) return "owned by another user";
  if ((st.mode & 0o077) !== 0) return `readable by others (mode ${(st.mode & 0o777).toString(8)}; it must be 600)`;
  if (!loadHostKey(file)) return "not an Ed25519 private key in JWK form";
  return null;
}

// The public `x` of a usable key file, or null.
export function publicKeyX(file) {
  const key = loadHostKey(file);
  if (!key) return null;
  return crypto.createPublicKey(key).export({ format: "jwk" }).x ?? null;
}

// Makes a new key pair at `file`. Refuses to overwrite anything. Returns the public `x`.
export function createHostKey(file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dst = fs.lstatSync(dir);
  if (!dst.isDirectory()) throw new Error(`${dir} is not a folder`);
  // The key goes only into a folder this user owns, which is then made private (700).
  if (process.getuid && dst.uid !== process.getuid()) throw new Error(`${dir} belongs to another user; choose a key folder you own`);
  if ((dst.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d }) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return publicKey.export({ format: "jwk" }).x;
}
