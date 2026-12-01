import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../modules/utils.js", async (importOriginal) => ({
	...(await importOriginal()),
	enrichPlainText: vi.fn(async (text, _doc, options) => ({ text, options })),
}));

import { TagStringSyncMixin } from "../modules/sheets/tag-string-sync-mixin.js";

// The Journey and Challenge play sheets share one path from tag string to
// chips. A player must not get a hidden status or an unrevealed limit by name.
describe("TagStringSyncMixin#_enrichTagString", () => {
	afterEach(() => {
		game.user.isGM = false;
	});

	const effect = (name, type, isHidden) => ({
		name,
		type,
		system: { isHidden },
	});
	const journey = {
		allApplicableEffects: () => [
			effect("fog", "story_tag", false),
			effect("lost", "status_tag", true),
		],
	};
	const limits = [
		{ label: "storm", hidden: false },
		{ label: "ambush", hidden: true },
	];
	const playTags = "[fog] [lost-2] [storm:3] [ambush:2]";

	const sheet = (isEditMode) => {
		const Sheet = TagStringSyncMixin(class {});
		const instance = new Sheet();
		instance.document = journey;
		instance._isEditMode = isEditMode;
		return instance;
	};

	it("drops a hidden status and an unrevealed limit for a player in play mode", async () => {
		const { text, options } = await sheet(false)._enrichTagString({
			playTags,
			limits,
		});
		expect(text).toBe("[fog] [storm:3]");
		expect(options).toBeUndefined();
	});

	// A Journey's tag removed in play while its sheet was closed is still in the
	// string; so is one typed and never synced. A player reads neither.
	it("drops a tag with no effect behind it for a player", async () => {
		const { text } = await sheet(false)._enrichTagString({
			playTags: "[fog] [removed] [gone-2] [-weak] [storm:3]",
			limits,
		});
		expect(text).toBe("[fog] [-weak] [storm:3]");
	});

	it("keeps a tag with no effect behind it for the Narrator", async () => {
		game.user.isGM = true;
		const { text } = await sheet(false)._enrichTagString({
			playTags: "[fog] [typed-not-synced]",
			limits,
		});
		expect(text).toBe("[fog] [typed-not-synced]");
	});

	// The mark tells the Narrator what the table can't see; a chip with no
	// effect behind it is one of those.
	it("marks a tag with no effect behind it for the Narrator", async () => {
		game.user.isGM = true;
		const { options } = await sheet(false)._enrichTagString({
			playTags: "[fog] [typed-not-synced] [gone-2] [-weak]",
			limits: [],
		});
		expect([...options.hiddenTagKeys].sort()).toEqual([
			"status:gone",
			"status:lost",
			"story:typed-not-synced",
		]);
	});

	it("keeps everything for the Narrator and marks what players can't see", async () => {
		game.user.isGM = true;
		const { text, options } = await sheet(false)._enrichTagString({
			playTags,
			limits,
		});
		expect(text).toBe(playTags);
		expect([...options.hiddenTagKeys]).toEqual(
			expect.arrayContaining(["limit:ambush"]),
		);
		expect(options.hiddenTagKeys.size).toBe(2);
	});

	it("renders the raw edit string in edit mode", async () => {
		const { text, options } = await sheet(true)._enrichTagString({
			playTags: "[derived]",
			editTags: playTags,
			limits,
		});
		expect(text).toBe(playTags);
		expect(options).toBeUndefined();
	});
});
