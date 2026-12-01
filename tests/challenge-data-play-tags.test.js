import { describe, expect, it } from "vitest";
import { ChallengeData } from "../modules/actor/challenge/challenge-data.js";
import { fakeActor, fakeItem } from "./__helpers__/factories.js";

// The Challenge sheet's Play-mode tag line. An addon's tags are written once,
// on the addon; play changes only the effects they were synced into. The line
// used to show the addon's tags as written: a status at its old tier, a
// removed tag still there.

const addon = (id, tags) => {
	const item = fakeItem({ id, type: "addon", name: id });
	item.system = {
		ratingBonus: 0,
		categories: [],
		limits: [],
		might: [],
		tags,
		threats: [],
	};
	return item;
};

const effect = (name, type, { tier, addonId } = {}) => ({
	name,
	type,
	system: { currentTier: tier },
	getFlag: (_scope, key) => (key === "addonId" ? (addonId ?? null) : null),
});

const challenge = ({ tags = "", items = [], effects = [] } = {}) => {
	const model = new ChallengeData({
		rating: 1,
		category: "",
		might: [],
		tags,
		_source: { limits: [] },
	});
	model.parent = fakeActor({ type: "challenge", items, effects });
	model.prepareDerivedData();
	return model;
};

describe("ChallengeData.playTags", () => {
	const miasmatic = () => addon("miasmatic", "[warded-3] [reeking]");

	it("shows an addon's status at its tier now and drops a removed tag", () => {
		const model = challenge({
			tags: "[scoured-2]",
			items: [miasmatic()],
			effects: [
				effect("scoured", "status_tag", { tier: 2 }),
				effect("warded", "status_tag", { tier: 1, addonId: "miasmatic" }),
			],
		});

		expect(model.playTags).toBe("[scoured-2] [warded-1]");
		expect(model.derivedTags).toBe("[scoured-2] [warded-3] [reeking]");
	});

	it("drops an addon's tags once play has removed them all", () => {
		const model = challenge({
			tags: "[scoured-2]",
			items: [miasmatic()],
			effects: [effect("scoured", "status_tag", { tier: 2 })],
		});

		expect(model.playTags).toBe("[scoured-2]");
	});

	// The own string is kept in step with its effects by a global hook
	// (mirrorTagEffectsIntoString), so here it is rendered as it stands. A tag
	// typed in Edit mode has no effect until the sheet syncs it, and stays.
	it("keeps the Challenge's own tags as written, synced or not", () => {
		const model = challenge({
			tags: "[alert] [new-tag] [bored-2]",
			items: [miasmatic()],
			effects: [
				effect("alert", "story_tag"),
				effect("bored", "status_tag", { tier: 2 }),
				effect("warded", "status_tag", { tier: 3, addonId: "miasmatic" }),
				effect("reeking", "story_tag", { addonId: "miasmatic" }),
			],
		});

		expect(model.playTags).toBe(
			"[alert] [new-tag] [bored-2] [warded-3] [reeking]",
		);
	});

	it("reads each addon off its own effects", () => {
		const model = challenge({
			items: [miasmatic(), addon("armoured", "[warded-2] [plated]")],
			effects: [
				effect("warded", "status_tag", { tier: 1, addonId: "miasmatic" }),
				effect("plated", "story_tag", { addonId: "armoured" }),
			],
		});

		expect(model.playTags).toBe("[warded-1] [plated]");
	});

	// Authored content nobody has brought into play has no effects at all.
	it("shows everything as written while the Challenge has no tag effects", () => {
		const model = challenge({ tags: "[alert]", items: [miasmatic()] });

		expect(model.playTags).toBe("[alert] [warded-3] [reeking]");
	});

	it("is empty for a Challenge with no tags", () => {
		expect(challenge().playTags).toBe("");
	});
});
