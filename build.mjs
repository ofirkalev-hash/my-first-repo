import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
mkdirSync("dist/server", { recursive: true });
const page = readFileSync("index.html", "utf8").replace(
  "const hosted = false",
  "const hosted = true",
);
if (!page.includes("const hosted = true")) throw Error("missing hosted flag");
writeFileSync(
  "dist/server/index.js",
  "const HTML=" +
    JSON.stringify(page) +
    ";\n" +
    readFileSync("hosted.mjs", "utf8"),
);
