import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSceneStoryTagItems } from "../modules/apps/roll/roll-dialog-context.js";
import { StoryTagsStore } from "../modules/apps/story-tags/story-tags-store.js";

afterEach(() => vi.restoreAllMocks());

describe("buildSceneStoryTagItems", () => {
	it("leaves a scratched scene tag out, even when picked", () => {
		vi.spyOn(StoryTagsStore, "tags", "get").mockReturnValue([
			{ uuid: "rain", name: "rain", values: [], isScratched: false },
			{ uuid: "smoke", name: "smoke", values: [], isScratched: true },
			{ uuid: "wet", name: "wet", values: [0, 2], isScratched: false },
		]);
		const items = buildSceneStoryTagItems(() => ({ state: "positive" }));
		expect(items.map((t) => t.uuid)).toEqual(["rain"]);
	});
});
