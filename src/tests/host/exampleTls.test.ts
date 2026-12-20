import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const cli = createRequire(import.meta.url).resolve("vite-node/cli");
const message = "AHP_ROUTING_TLS_CERT, AHP_ROUTING_TLS_KEY and AHP_ROUTING_TLS_CA must all be set together.";

describe("example routing TLS configuration", () => {
  it.each([
    ["CA only", { AHP_ROUTING_TLS_CA: "ca.pem" }],
    ["certificate and key without CA", { AHP_ROUTING_TLS_CERT: "cert.pem", AHP_ROUTING_TLS_KEY: "key.pem" }],
  ])("rejects %s at startup", async (_label, tls) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AHP_")));
    const child = spawn(process.execPath, [cli, "examples/host/node.ts"], {
      env: { ...env, AHP_HOST_ID: "example", AHP_NAMESPACE_ID: "ahp-namespace:example/test", ...tls },
      timeout: 45000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [status] = await once(child, "close") as unknown[];
    expect(status).not.toBeNull();
    expect(status).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain(message);
  }, 60000);
});
