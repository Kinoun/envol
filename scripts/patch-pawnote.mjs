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

// Parent accounts: PRONOTE needs to know which child each request is about ("membre" in the request
// signature). The library never sends it, so PRONOTE refuses every request about the child.
const RE = /(=class\{constructor\((\w),(\w),(\w)\)\{this\.session=\2,this\.name=\3,this\.data=\4)\}/;
const ADD = (e, t) => `;try{if(7===${e}.information?.accountKind&&${t}&&${e}.userResource)for(const k of["Signature","signature"])${t}[k]&&"object"==typeof ${t}[k]&&!${t}[k].membre&&(${t}[k].membre={N:${e}.userResource.id,G:4})}catch{}}`;
for (const f of ["index.mjs", "index.js"]) {
  const path = `node_modules/@blockshub/pawnote-lts/dist/${f}`;
  if (!existsSync(path)) continue;
  const src = readFileSync(path, "utf8");
  if (src.includes('!==undefined&&"membre"') || src.includes(".membre={N:")) { console.log(`pawnote ${f}: parent fix already there`); continue; }
  const m = src.match(RE);
  if (!m) { console.warn(`pawnote ${f}: request class not found, parent fix not applied`); continue; }
  writeFileSync(path, src.replace(RE, (all, head, e, s, t) => head + ADD(e, t)));
  console.log(`pawnote ${f}: parent fix applied`);
}
