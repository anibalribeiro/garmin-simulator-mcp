import fs from "node:fs";

/** The package version; package.json sits one level above both src/ and dist/. */
export const VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
