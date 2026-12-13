import fs from "node:fs";

/** Source workspaces do not have a published distribution version. */
export function cliVersion(file: URL): string {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof manifest?.version === "string" && manifest.version) return manifest.version;
  } catch {
    // An unknown version cannot pass remote capability negotiation.
  }
  return "0.0.0";
}
