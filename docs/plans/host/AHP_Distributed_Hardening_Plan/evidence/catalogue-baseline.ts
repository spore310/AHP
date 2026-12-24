import assert from "node:assert/strict";
import type { ListSessionsResult } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { connectPolicyTransport, createToolPolicyHost } from "../../../../../src/tests/websocket/toolPolicyFixture";

// Historical P00 measurement. A repaired public catalogue should handle both sizes.
const fixture = await createToolPolicyHost([], {
  creatorView: true, protectedViews: true, clientExecution: false, roles: { creator: ["discover"] },
  registryCaps: { maxResources: 512, maxBindings: 512, maxAdmissions: 512 },
});
let client: AhpClient | undefined;
try {
  const address = await fixture.host.start();
  client = new AhpClient(await connectPolicyTransport(`ws://127.0.0.1:${String(address.port)}/capacity`, "creator"));
  client.connect();
  await client.initialize({ clientId: "creator", protocolVersions: ["1.0.0"] });
  for (let count = 2; count <= 129; count += 1) {
    await client.request("createSession", { channel: `ahp-session:/catalogue-${String(count)}`, config: { "x-ahp-session-type": fixture.sessionHeader } });
    if (count === 128 || count === 129) {
      assert.equal(fixture.host.sessions.listSessions({ channel: "ahp-root://" }).items.length, count);
      try {
        const page: ListSessionsResult = await client.request("listSessions", { channel: "ahp-root://", limit: 1 });
        assert.equal(page.items.length, 1);
        assert.ok(page.nextCursor);
        console.log(`${String(count)} owner rows: returned one row and a continuation`);
      } catch (error) {
        if (count !== 129 || !(error instanceof Error) || !error.message.includes("Protected view unavailable")) throw error;
        console.log("129 owner rows: owner count confirmed, public page refused (Protected view unavailable)");
      }
    }
  }
} finally {
  try {
    await client?.shutdown();
  } finally {
    await fixture.host.stop();
  }
}
