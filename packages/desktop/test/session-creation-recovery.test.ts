import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { done } from "../../../tests/fake-server.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { cleanup, fixture } from "./helpers/host-fixture.ts";

it("recovers a committed CLI session after interrupted shell publication", async () => {
  const { host, settings, dir, a } = await fixture((_, response) => done(response));
  const failure = vi.spyOn(settings.state, "upsertTask").mockImplementation(() => {
    throw new Error("task commit failed");
  });
  await expect(host.createSession(a.id)).rejects.toThrow("task commit failed");
  failure.mockRestore();
  expect(host.listRecentSessions()).toEqual([]);
  expect(settings.state.listTasks()).toEqual([]);
  const [pending] = settings.state.listIntents();
  expect(pending.creation?.task.id).toBe(pending.taskId);
  await host.close();
  const reopened = new SessionHost(dir, settings, join(dir, "agent"));
  cleanup.push(() => reopened.close());
  await reopened.init();
  expect(reopened.listRecentSessions().map((task) => task.id)).toEqual([pending.taskId]);
  expect(settings.state.listIntents()).toEqual([]);
});
