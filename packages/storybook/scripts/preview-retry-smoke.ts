import assert from "node:assert/strict";
import { createTestRenderer } from "@opentui/core/testing";
import { journeyStories } from "@smolai/skit/storybook";
import { Effect } from "effect";
import { mountStorybook } from "../src/browser";

const story = journeyStories.find((entry) => entry.name === "library-sync/fresh-device");
assert.ok(story);
const original = story.record;
let attempts = 0;
const harness = await createTestRenderer({ width: 130, height: 40, kittyKeyboard: true });
try {
  Object.assign(story, {
    record: Effect.suspend(() =>
      ++attempts === 1 ? Effect.die("temporary fixture failure") : original,
    ),
  });
  const app = mountStorybook(harness.renderer, { animate: false });
  async function settle() {
    await harness.flush();
    await app.settled();
    await harness.flush();
  }
  await settle();
  await harness.mockInput.typeText("journey/library-sync/fresh-device");
  await settle();
  assert.match(harness.captureCharFrame(), /temporary fixture failure/);
  harness.mockInput.pressEscape();
  await settle();
  assert.notEqual(app.state().key, "journey/library-sync/fresh-device");
  await harness.mockInput.typeText("journey/library-sync/fresh-device");
  await settle();
  assert.equal(app.state().key, "journey/library-sync/fresh-device");
  assert.equal(attempts, 2, "selecting the failed journey again should retry recording");
  assert.ok(app.state().count);
} finally {
  Object.assign(story, { record: original });
  harness.renderer.destroy();
}
