// vitest-isolate: patches foundry.utils.fromUuidSync and game.actors.get
import { beforeEach, describe, expect, it, vi } from "vitest";
import { guardPlayerOp } from "../modules/apps/camping/camping-scene.js";
import { acceptPlayerUndo } from "../modules/apps/camping/camping-undo-guard.js";

const hero = { documentName: "Actor", id: "hero", type: "hero" };
const other = { documentName: "Actor", id: "other", type: "hero" };
const fellowship = { documentName: "Actor", id: "fellow", type: "fellowship" };
const backpack = { documentName: "Item", type: "backpack", parent: hero };
const heroTheme = {
	documentName: "Item",
	type: "theme",
	uuid: "T.mine",
	parent: hero,
};
const otherTheme = {
	documentName: "Item",
	type: "theme",
	uuid: "T.other",
	parent: other,
};
const fellowTheme = {
	documentName: "Item",
	type: "theme",
	uuid: "T.fellow",
	parent: fellowship,
};
const effect = (uuid, type, parent) => ({
	documentName: "ActiveEffect",
	uuid,
	type,
	parent,
});

const docs = {
	"E.made": effect("E.made", "story_tag", backpack),
	"E.onHero": effect("E.onHero", "story_tag", hero),
	"E.otherTag": effect("E.otherTag", "story_tag", other),
	"E.otherPower": effect("E.otherPower", "power_tag", otherTheme),
	"E.status": effect("E.status", "status_tag", hero),
	"E.otherBond": effect("E.otherBond", "relationship_tag", other),
	"T.mine": heroTheme,
	"T.other": otherTheme,
	"T.fellow": fellowTheme,
};
const resolve = (uuid) => docs[uuid] ?? null;
const accept = (entries) =>
	acceptPlayerUndo(entries, { heroId: "hero", resolve });

describe("acceptPlayerUndo: what a player's camp action could have recorded", () => {
	it("keeps a story tag the Hero made in its backpack or on itself", () => {
		expect(
			accept([
				{ kind: "create", uuid: "E.made", name: "Raft", period: 0 },
				{ kind: "create", uuid: "E.onHero", name: "Fire" },
			]),
		).toEqual([
			{
				heroId: "hero",
				name: "Raft",
				period: 0,
				kind: "create",
				uuid: "E.made",
			},
			{ heroId: "hero", name: "Fire", kind: "create", uuid: "E.onHero" },
		]);
	});

	it("drops a 'create' naming another actor's tag, a non-story effect or nothing", () => {
		expect(
			accept([
				{ kind: "create", uuid: "E.otherTag" },
				{ kind: "create", uuid: "E.otherPower" },
				{ kind: "create", uuid: "E.status" },
				{ kind: "create", uuid: "Actor.gone" },
				{ kind: "create" },
			]),
		).toEqual([]);
	});

	it("keeps a burn or recovery of the Hero's own tags, and a scratched story tag anywhere", () => {
		expect(
			accept([
				{ kind: "scratch", uuid: "E.made", name: "Raft" },
				{ kind: "unscratch", uuid: "E.onHero", name: "Fire" },
				{ kind: "scratch", uuid: "E.otherTag", name: "Ladder" },
			]).map((e) => e.name),
		).toEqual(["Raft", "Fire", "Ladder"]);
	});

	// Adjudicator, round 1: Spend Power scratches only story tags on other
	// actors, and recovers only on the Hero or the Fellowship.
	it("drops a scratch of another actor's power tag and any recovery off the Hero", () => {
		expect(
			accept([
				{ kind: "scratch", uuid: "E.otherPower" },
				{ kind: "unscratch", uuid: "E.otherPower" },
				{ kind: "unscratch", uuid: "E.otherTag" },
			]),
		).toEqual([]);
	});

	it("drops a scratch naming a status", () => {
		expect(accept([{ kind: "scratch", uuid: "E.status" }])).toEqual([]);
	});

	it("keeps an Improve on the Hero's own or the Fellowship's theme only", () => {
		const out = accept([
			{ kind: "improve", themeUuid: "T.mine", before: 1, marks: 1, name: "A" },
			{ kind: "improve", themeUuid: "T.fellow", before: 0, name: "B" },
			{ kind: "improve", themeUuid: "T.other", before: 0, name: "C" },
			{ kind: "improve", themeUuid: "T.mine", before: "2", name: "D" },
			{ kind: "improve", themeUuid: "T.mine", before: 0, marks: 0, name: "E" },
		]);
		expect(out.map((e) => e.name)).toEqual(["A", "B"]);
		expect(out[1].marks).toBe(1);
	});

	it("drops a status snapshot or an unknown kind, and rebuilds from known fields", () => {
		expect(
			accept([
				{
					kind: "status",
					parentUuid: "Actor.other",
					id: "x",
					source: {},
					after: null,
				},
				{ kind: "delete-everything", uuid: "E.made" },
			]),
		).toEqual([]);
		expect(
			accept([
				{ kind: "kept", name: "Sharp", heroId: "other", source: { evil: 1 } },
			]),
		).toEqual([{ heroId: "hero", name: "Sharp", kind: "kept" }]);
	});
});

// Filip, 2026-12-20: Cancel undoes what a helping Hero lent.
describe("acceptPlayerUndo: a helping Hero in the same camp", () => {
	const withCamp = (entries, campHeroIds) =>
		acceptPlayerUndo(entries, { heroId: "hero", resolve, campHeroIds });
	const lent = [
		{ kind: "scratch", uuid: "E.otherBond", name: "Old friend" },
		{ kind: "improve", themeUuid: "T.other", before: 0, name: "Their theme" },
	];

	it("keeps their used-up relationship tag and their Improve mark", () => {
		expect(withCamp(lent, ["hero", "other"]).map((e) => e.name)).toEqual([
			"Old friend",
			"Their theme",
		]);
	});

	it("drops both when that Hero is not in the camp", () => {
		expect(withCamp(lent, ["hero"])).toEqual([]);
	});

	it("drops an Improve mark no roll could log: one that fills the track", () => {
		CONFIG.litmv2 = { ...CONFIG.litmv2, improveThreshold: 3 };
		expect(
			withCamp(
				[{ kind: "improve", themeUuid: "T.other", before: 1, marks: 2 }],
				["hero", "other"],
			),
		).toEqual([]);
		expect(
			withCamp(
				[{ kind: "improve", themeUuid: "T.other", before: 0, marks: 2 }],
				["hero", "other"],
			),
		).toHaveLength(1);
	});

	it("still drops a recovery or a power tag on them", () => {
		expect(
			withCamp(
				[
					{ kind: "unscratch", uuid: "E.otherBond" },
					{ kind: "scratch", uuid: "E.otherPower" },
				],
				["hero", "other"],
			),
		).toEqual([]);
	});
});

describe("guardPlayerOp: a non-GM sender's camp ops", () => {
	const player = { id: "p2", isGM: false };
	const owned = { id: "hero", testUserPermission: vi.fn((u) => u.id === "p2") };

	beforeEach(() => {
		game.actors.get = vi.fn((id) => (id === "hero" ? owned : null));
		foundry.utils.fromUuidSync = vi.fn(resolve);
	});

	it("drops a step change: moving the camp along is the Narrator's", () => {
		expect(
			guardPlayerOp("active-step", { value: "pack-up" }, player),
		).toBeNull();
	});

	it("drops camp-undo and camp-action-done for a Hero the sender does not own", () => {
		const stranger = { id: "p3", isGM: false };
		expect(
			guardPlayerOp(
				"camp-action-done",
				{ heroId: "hero", period: 0 },
				stranger,
			),
		).toBeNull();
		expect(
			guardPlayerOp(
				"camp-undo",
				{ heroId: "hero", entries: [{ kind: "kept", name: "x" }] },
				stranger,
			),
		).toBeNull();
		expect(
			guardPlayerOp("camp-undo", { heroId: "nobody", entries: [] }, player),
		).toBeNull();
	});

	it("filters camp-undo entries, and drops a packet left with none", () => {
		const forged = { kind: "create", uuid: "E.otherPower", name: "forged" };
		const real = { kind: "create", uuid: "E.made", name: "Raft" };
		expect(
			guardPlayerOp("camp-undo", { heroId: "hero", entries: [forged] }, player),
		).toBeNull();
		expect(
			guardPlayerOp(
				"camp-undo",
				{ heroId: "hero", entries: [forged, real] },
				player,
			),
		).toEqual({
			heroId: "hero",
			entries: [
				{ heroId: "hero", name: "Raft", kind: "create", uuid: "E.made" },
			],
		});
	});

	it("passes the player's ordinary edits through untouched", () => {
		const payload = { heroId: "hero", period: 0, activity: "rest" };
		expect(guardPlayerOp("activity", payload, player)).toBe(payload);
	});
});
