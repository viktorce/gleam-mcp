import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function loadPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fallback if package.json is unavailable.
  }
  return "0.1.0";
}

export const PACKAGE_VERSION: string = loadPackageVersion();
