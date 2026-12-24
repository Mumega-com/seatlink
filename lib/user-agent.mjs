// `mupot-seatlink/<version>`: sent on the requests that carry a signed host identity, so the
// server can tell an old seatlink from one that can confirm a wake test. Read from package.json.
import fs from "node:fs";

let cached = null;
export function seatlinkVersion() {
  if (cached) return cached;
  let v = "unknown";
  try {
    const p = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    if (typeof p?.version === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(p.version)) v = p.version;
  } catch {
    // keep "unknown"
  }
  cached = v;
  return v;
}
export const userAgent = () => `mupot-seatlink/${seatlinkVersion()}`;
