import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSceneStoryTagItems } from "../modules/apps/roll/roll-dialog-context.js";
import { StoryTagsStore } from "../modules/apps/story-tags/story-tags-store.js";

afterEach(() => vi.restoreAllMocks());

describe("buildSceneStoryTagItems", () => {
	const list = (picked) => {
		vi.spyOn(StoryTagsStore, "tags", "get").mockReturnValue([
			{ uuid: "rain", name: "rain", values: [], isScratched: false },
			{ uuid: "smoke", name: "smoke", values: [], isScratched: true },
			{ uuid: "wet", name: "wet", values: [0, 2], isScratched: false },
		]);
		return buildSceneStoryTagItems((uuid) => ({
			state: uuid === picked ? "positive" : "",
		})).map((t) => t.uuid);
	};

	it("leaves a scratched scene tag out", () => {
		expect(list(null)).toEqual(["rain"]);
	});

	it("keeps one picked before it was scratched, which still counts", () => {
		expect(list("smoke")).toEqual(["rain", "smoke"]);
	});
});
