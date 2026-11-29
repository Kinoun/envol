// Fixes @blockshub/pawnote-lts 1.6.4 after install: its published build lower-cases the reconnection
// token when the school compares passwords case-insensitively (modeCompMdp = 1), so PRONOTE rejects it.
// The library's source already only lower-cases passwords; this applies the same rule to the build.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const from = "1===t.modeCompMdp&&(e[s]=e[s].toLowerCase())";
const to = '1===t.modeCompMdp&&"password"===s&&(e[s]=e[s].toLowerCase())';
for (const f of ["index.mjs", "index.js"]) {
  const path = `node_modules/@blockshub/pawnote-lts/dist/${f}`;
  if (!existsSync(path)) continue;
  const src = readFileSync(path, "utf8");
  if (src.includes(to)) { console.log(`pawnote ${f}: already patched`); continue; }
  if (!src.includes(from)) { console.warn(`pawnote ${f}: pattern not found, not patched`); continue; }
  writeFileSync(path, src.replace(from, to));
  console.log(`pawnote ${f}: token case fix applied`);
}
