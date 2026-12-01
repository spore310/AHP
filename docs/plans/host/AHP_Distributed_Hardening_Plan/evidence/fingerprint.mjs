import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";

// Run from the repository root. The product digest also covers executable plan evidence.
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const paths = [...new Set(git("ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean))].sort();
const product = createHash("sha256");
const workspace = createHash("sha256");
for (const path of paths) {
  if (!existsSync(path)) continue;
  const content = createHash("sha256").update(readFileSync(path)).digest();
  workspace.update(path + "\0").update(content);
  const record = path.startsWith("docs/plans/host/AHP_Distributed_Hardening_Plan/") && /\.(?:md|json)$/u.test(path);
  if (!record) product.update(path + "\0").update(content);
}
console.log(JSON.stringify({ branch: git("branch", "--show-current"), commit: git("rev-parse", "HEAD"),
  product: product.digest("hex"), workspace: workspace.digest("hex") }));
