import { afterEach, describe, expect, it } from "vitest";
import {
	hiddenTagKeys,
	liveTagString,
	playerVisibleTagString,
} from "../modules/item/action/tag-string.js";
import { tagChipHtml } from "../modules/system/renderers/renderer-utils.js";

// A Challenge's tag string is a second copy of its effects; for a player it
// must not name what the Narrator hid.
describe("playerVisibleTagString", () => {
	afterEach(() => {
		game.user.isGM = false;
	});

	const effect = (name, type, isHidden) => ({
		name,
		type,
		system: { isHidden },
	});
	const actor = (...effects) => ({ allApplicableEffects: () => effects });

	const challenge = actor(
		effect("coiled", "story_tag", false),
		effect("venomous", "story_tag", true),
		effect("enraged", "status_tag", true),
		effect("wounded", "status_tag", false),
	);
	const text =
		"[coiled] [venomous] [enraged-3] [wounded-2] [-slow] [harm:4] [flee:3]";
	const limits = [
		{ label: "harm", hidden: false },
		{ label: "flee", hidden: true },
	];

	it("drops hidden tags, statuses and limits for a player", () => {
		expect(playerVisibleTagString(text, challenge, { limits })).toBe(
			"[coiled] [wounded-2] [-slow] [harm:4]",
		);
	});

	it("leaves no stray separators in a comma-separated string", () => {
		expect(
			playerVisibleTagString(
				"[coiled], [venomous], [wounded-2], [enraged-3]",
				challenge,
			),
		).toBe("[coiled], [wounded-2]");
	});

	it("treats a limit with no hidden flag as hidden", () => {
		expect(
			playerVisibleTagString("[harm:4]", actor(), {
				limits: [{ label: "harm" }],
			}),
		).toBe("");
	});

	it("keeps a name a visible effect also carries", () => {
		const both = actor(
			effect("venomous", "story_tag", true),
			effect("venomous", "story_tag", false),
		);
		expect(playerVisibleTagString("[venomous]", both)).toBe("[venomous]");
	});

	it("leaves the string untouched for the Narrator", () => {
		game.user.isGM = true;
		expect(playerVisibleTagString(text, challenge, { limits })).toBe(text);
	});
});

// A player reads a story tag or status only off a visible effect. A token
// with no effect was removed in play, or typed and never brought into it;
// either way nothing says a player may read it.
describe("playerVisibleTagString: a tag with no effect behind it", () => {
	afterEach(() => {
		game.user.isGM = false;
	});

	const effect = (name, type, isHidden = false) => ({
		name,
		type,
		system: { isHidden },
	});
	const actor = (...effects) => ({ allApplicableEffects: () => effects });
	const written = "[warded-3] [reeking] [scoured-2] [-slow] [cleanse:4]";
	const limits = [{ label: "cleanse", hidden: false }];
	// `warded` is hidden; `reeking` was hidden, then removed.
	const bear = actor(
		effect("warded", "status_tag", true),
		effect("Scoured", "status_tag"),
	);

	it("never shows a player a removed tag", () => {
		expect(playerVisibleTagString(written, bear, { limits })).toBe(
			"[scoured-2] [-slow] [cleanse:4]",
		);
	});

	it("shows a player no tag or status of an actor not in play yet", () => {
		expect(playerVisibleTagString(written, actor(), { limits })).toBe(
			"[-slow] [cleanse:4]",
		);
	});

	// A name with a digit is not markup: it sits in the string as bracketed
	// text, where the token filter never sees it.
	it("drops a hidden tag whose name the markup cannot hold", () => {
		const cave = actor(
			effect("alert", "story_tag"),
			effect("room 2", "story_tag", true),
			effect("level 3", "status_tag", true),
		);
		expect(playerVisibleTagString("[alert], [room 2], [level 3-2]", cave)).toBe(
			"[alert]",
		);
	});

	it("drops such a name once its effect is gone, and keeps a visible one", () => {
		const cave = actor(
			effect("Room 2", "story_tag"),
			effect("level 3", "status_tag"),
		);
		expect(
			playerVisibleTagString(
				"[room 2!], [level 3-2], [vault 9], [-slow] [harm:4]",
				cave,
				{ limits: [{ label: "harm", hidden: false }] },
			),
		).toBe("[room 2!], [level 3-2], [-slow] [harm:4]");
	});

	// Brackets that are not tags at all stay: a link, an enricher, an inline roll.
	it("keeps content links and inline rolls for a player", () => {
		const text =
			"[alert], @UUID[Actor.a1b2]{Wolf} @action[Strike] [[/r 2d6]], [room 2]";
		expect(
			playerVisibleTagString(text, actor(effect("alert", "story_tag"))),
		).toBe("[alert], @UUID[Actor.a1b2]{Wolf} @action[Strike] [[/r 2d6]]");
	});

	it("leaves such a name alone for the Narrator", () => {
		game.user.isGM = true;
		expect(playerVisibleTagString("[alert], [room 2]", actor())).toBe(
			"[alert], [room 2]",
		);
	});

	// A tag typed in Edit mode has no effect until the sheet syncs it; the
	// Narrator wrote it and must keep seeing it.
	it("shows the Narrator every tag as written, synced or not", () => {
		game.user.isGM = true;
		expect(playerVisibleTagString(written, bear, { limits })).toBe(written);
		expect(playerVisibleTagString(written, actor(), { limits })).toBe(written);
	});
});

// Nothing rewrites an addon's tag string as play goes on, so a play view reads
// it off the effects it was synced into.
describe("liveTagString", () => {
	const status = (name, tier, isHidden = false) => ({
		name,
		type: "status_tag",
		system: { isHidden, currentTier: tier },
	});
	const story = (name) => ({ name, type: "story_tag", system: {} });
	const written = "[warded-3], [reeking], [Scoured-2] [-slow] [cleanse:4]";

	it("drops a removed tag and shows each status at its tier now", () => {
		expect(
			liveTagString(written, [status("warded", 1, true), status("scoured", 2)]),
		).toBe("[warded-1], [Scoured-2] [-slow] [cleanse:4]");
	});

	it("leaves the string alone while every tag is as written", () => {
		expect(
			liveTagString(written, [
				status("warded", 3),
				story("reeking"),
				status("scoured", 2),
			]),
		).toBe(written);
	});

	it("writes a status with no tier marked as tier-less", () => {
		expect(liveTagString("[warded-3]", [status("warded", 0)])).toBe(
			"[warded-]",
		);
	});

	it("keeps limit and weakness markup when every effect is gone", () => {
		expect(liveTagString(written, [])).toBe("[-slow] [cleanse:4]");
	});

	it("does not take a story tag for a status of the same name", () => {
		expect(liveTagString("[warded-3] [warded]", [story("warded")])).toBe(
			"[warded]",
		);
	});
});

// The Narrator's Challenge sheet keeps every chip and marks these keys hidden.
describe("hiddenTagKeys", () => {
	const effect = (name, type, isHidden) => ({
		name,
		type,
		system: { isHidden },
	});
	const actor = (...effects) => ({ allApplicableEffects: () => effects });

	it("keys hidden tags, statuses and unrevealed limits, not a name also shown", () => {
		const challenge = actor(
			effect("Venomous", "story_tag", true),
			effect("enraged", "status_tag", true),
			effect("coiled", "story_tag", true),
			effect("coiled", "story_tag", false),
		);
		const limits = [
			{ label: "harm", hidden: false },
			{ label: "Flee", hidden: true },
		];

		expect([...hiddenTagKeys(challenge, { limits })].sort()).toEqual([
			"limit:flee",
			"status:enraged",
			"story:venomous",
		]);
	});
});

describe("tagChipHtml hidden", () => {
	it("dims the chip and puts the eye-slash beside it, outside the dim", () => {
		const html = tagChipHtml(
			{ kind: "story", name: "venomous" },
			{ hidden: true },
		);

		expect(html).toMatch(
			/^<span class="litm--hidden-wrap"><span class="litm-tag litm--tag-hidden"/,
		);
		// The mark follows the chip's closing tag, so the dim can't reach it.
		expect(html).toMatch(/venomous<\/span><i class="[^"]*litm--hidden-mark/);
		expect(html.endsWith("</i></span>")).toBe(true);
	});

	it.each([
		{ kind: "status", name: "enraged", tier: 3 },
		{ kind: "limit", name: "flee", value: "3" },
		{ kind: "weakness", name: "slow" },
	])("dims every chip kind it is asked to hide: %j", (c) => {
		const html = tagChipHtml(c, { hidden: true });
		expect(html).toMatch(
			/^<span class="litm--hidden-wrap"><span class="[^"]*litm--tag-hidden/,
		);
	});

	it("leaves a visible chip alone", () => {
		expect(tagChipHtml({ kind: "story", name: "coiled" })).not.toContain(
			"litm--hidden",
		);
	});
});
