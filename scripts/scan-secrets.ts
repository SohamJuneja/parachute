// Fails if any tracked file contains something shaped like a Stellar secret seed
// (S followed by 55 base32 characters). Prints file:line only, never the match.
// CI runs the same pattern with grep in .github/workflows/pages.yml.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SEED = /\bS[A-Z2-7]{55}\b/;
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const hits: string[] = [];
for (const f of files) {
  let buf: Buffer;
  try {
    buf = readFileSync(f);
  } catch {
    continue; // deleted in the working tree
  }
  if (buf.includes(0)) continue; // binary, like grep -I
  buf.toString("utf8").split("\n").forEach((line, i) => {
    if (SEED.test(line)) hits.push(`${f}:${i + 1}`);
  });
}
if (hits.length) {
  console.error(`Secret seed pattern found in ${hits.length} tracked line(s):`);
  for (const h of hits) console.error(`  ${h}`);
  process.exit(1);
}
console.log(`No secret seeds in ${files.length} tracked files.`);
