import { beforeEach, describe, expect, it, vi } from "vitest";
import { mirrorTagEffectsIntoString } from "../modules/system/hooks/actor-hooks.js";

// In play a Challenge's or Journey's effects are canonical, and each change
// to one is mirrored back into `system.tags`, the string edit mode saves and
// play views render. A change that misses the string shows the old tags on
// the sheet and is undone by the next mode switch.
//
// The mirror is a global hook, not the open sheet's: a change made from the
// sidebar, the token HUD or a chat card while the sheet is closed has to
// reach the string too.

const ME = "user-me";
const OTHER = "user-other";

const effect = (name, type, { tier = 0, isSingleUse = false, addon } = {}) => ({
	id: `fx-${type}-${name}`,
	name,
	type,
	parent: null,
	system: {
		currentTier: tier,
		toTagString: (n) =>
			type === "status_tag"
				? `[${n}-${tier}]`
				: isSingleUse
					? `[${n}!]`
					: `[${n}]`,
	},
	getFlag: (_scope, key) => (key === "addonId" ? addon : undefined),
});

/** A Challenge whose tag string is `tags`. No sheet is open on it. */
const actorWith = (
	tags,
	{ isOwner = true, pack = null, type = "challenge" } = {},
) => {
	const actor = {
		documentName: "Actor",
		isOwner,
		pack,
		type,
		system: { tags, syncEffectsFromTagString: vi.fn() },
		update: vi.fn(async (data) => {
			actor.system.tags = data["system.tags"];
		}),
	};
	return actor;
};

const handler = (hook) =>
	Hooks.on.mock.calls.findLast(([name]) => name === hook)[1];

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Fire a hook as Foundry does, for an effect on `actor`. */
const fire = async (hook, actor, fx, { userId = ME, options = {} } = {}) => {
	const doc = { ...fx, parent: actor };
	if (hook === "deleteActiveEffect" || hook === "createActiveEffect")
		handler(hook)(doc, options, userId);
	else handler(hook)(doc, {}, options, userId);
	await settle();
};

beforeEach(() => {
	Hooks.on.mockClear();
	game.userId = ME;
	mirrorTagEffectsIntoString();
});

describe("tag effects mirror into the string: a status changes", () => {
	it("writes the new tier into the string", async () => {
		const actor = actorWith("[wounded-1], [fog]");
		await fire(
			"updateActiveEffect",
			actor,
			effect("wounded", "status_tag", { tier: 3 }),
		);
		expect(actor.system.tags).toBe("[wounded-3], [fog]");
	});

	it("writes a tier onto a status typed without one", async () => {
		const actor = actorWith("[wounded-], [fog]");
		await fire(
			"updateActiveEffect",
			actor,
			effect("wounded", "status_tag", { tier: 2 }),
		);
		expect(actor.system.tags).toBe("[wounded-2], [fog]");
	});

	it("leaves a limit of the same name as a limit", async () => {
		const actor = actorWith("[storm:3], [storm-1]");
		await fire(
			"updateActiveEffect",
			actor,
			effect("storm", "status_tag", { tier: 2 }),
		);
		expect(actor.system.tags).toBe("[storm:3], [storm-2]");
	});

	it("writes nothing when the string already says so", async () => {
		const actor = actorWith("[wounded-2]");
		await fire(
			"updateActiveEffect",
			actor,
			effect("wounded", "status_tag", { tier: 2 }),
		);
		expect(actor.update).not.toHaveBeenCalled();
	});

	it("ignores a story tag's update", async () => {
		const actor = actorWith("[fog]");
		await fire("updateActiveEffect", actor, effect("fog", "story_tag"));
		expect(actor.update).not.toHaveBeenCalled();
	});
});

describe("tag effects mirror into the string: an effect is renamed", () => {
	const rename = async (actor, from, fx) => {
		const options = {};
		handler("preUpdateActiveEffect")(
			{ ...fx, name: from, parent: actor },
			{ name: fx.name },
			options,
		);
		await fire("updateActiveEffect", actor, fx, { options });
	};

	it("gives a story tag its new name and keeps its single-use mark", async () => {
		const actor = actorWith("[rope!], [fog]");
		await rename(actor, "rope", effect("frayed rope", "story_tag"));
		expect(actor.system.tags).toBe("[frayed rope!], [fog]");
	});

	it("gives a status its new name at its tier now", async () => {
		const actor = actorWith("[hurt-1], [hurt]");
		await rename(actor, "hurt", effect("wounded", "status_tag", { tier: 3 }));
		expect(actor.system.tags).toBe("[wounded-3], [hurt]");
	});

	// Leaving edit mode after re-capitalising two tags renames both effects in
	// one update, and Foundry hands every hook of that update one `options`.
	it("keeps each tag's own old name when one update renames several", async () => {
		const actor = actorWith("[Alert] [Armed], [lost-3] [Wounded-2]");
		const options = {};
		const renames = [
			["alert", effect("Alert", "story_tag")],
			["armed", effect("Armed", "story_tag")],
			["wounded", effect("Wounded", "status_tag", { tier: 2 })],
		];
		for (const [from, fx] of renames) {
			handler("preUpdateActiveEffect")(
				{ ...fx, name: from, parent: actor },
				{ name: fx.name },
				options,
			);
		}
		const retiered = effect("lost", "status_tag", { tier: 3 });
		for (const fx of [...renames.map(([, fx]) => fx), retiered]) {
			handler("updateActiveEffect")({ ...fx, parent: actor }, {}, options, ME);
		}
		await settle();
		await settle();
		expect(actor.update).not.toHaveBeenCalled();
		expect(actor.system.tags).toBe("[Alert] [Armed], [lost-3] [Wounded-2]");
	});

	it("renames two tags of one update, each to its own name", async () => {
		const actor = actorWith("[rope], [fog]");
		const options = {};
		const renames = [
			["rope", effect("frayed rope", "story_tag")],
			["fog", effect("mist", "story_tag")],
		];
		for (const [from, fx] of renames) {
			handler("preUpdateActiveEffect")(
				{ ...fx, name: from, parent: actor },
				{ name: fx.name },
				options,
			);
		}
		for (const [, fx] of renames) {
			handler("updateActiveEffect")({ ...fx, parent: actor }, {}, options, ME);
		}
		await settle();
		await settle();
		expect(actor.system.tags).toBe("[frayed rope], [mist]");
	});

	it("remembers nothing when the name did not change", async () => {
		const options = {};
		handler("preUpdateActiveEffect")(
			{ ...effect("fog", "story_tag"), parent: actorWith("[fog]") },
			{ name: "fog" },
			options,
		);
		expect(options).toEqual({});
	});
});

describe("tag effects mirror into the string: an effect is deleted", () => {
	it("takes a single-use story tag out of the string", async () => {
		const actor = actorWith("[rope!], [fog]");
		await fire("deleteActiveEffect", actor, effect("rope", "story_tag"));
		expect(actor.system.tags).toBe("[fog]");
	});

	it("takes a tier-less status out of the string", async () => {
		const actor = actorWith("[fog], [wounded-]");
		await fire("deleteActiveEffect", actor, effect("wounded", "status_tag"));
		expect(actor.system.tags).toBe("[fog]");
	});

	it("keeps a limit that shares the deleted story tag's name", async () => {
		const actor = actorWith("[storm:3], [storm]");
		await fire("deleteActiveEffect", actor, effect("storm", "story_tag"));
		expect(actor.system.tags).toBe("[storm:3]");
	});

	it("keeps a status that shares the deleted story tag's name", async () => {
		const actor = actorWith("[storm], [storm-2]");
		await fire("deleteActiveEffect", actor, effect("storm", "story_tag"));
		expect(actor.system.tags).toBe("[storm-2]");
	});

	it("leaves the string alone for an addon's effect", async () => {
		const actor = actorWith("[fog]");
		await fire(
			"deleteActiveEffect",
			actor,
			effect("fog", "story_tag", { addon: "a1" }),
		);
		expect(actor.update).not.toHaveBeenCalled();
	});
});

describe("tag effects mirror into the string: an effect is created", () => {
	it("appends its markup to the string", async () => {
		const actor = actorWith("[fog]");
		await fire(
			"createActiveEffect",
			actor,
			effect("rope", "story_tag", { isSingleUse: true }),
		);
		expect(actor.system.tags).toBe("[fog], [rope!]");
	});

	it("starts the string when it was empty", async () => {
		const actor = actorWith("");
		await fire(
			"createActiveEffect",
			actor,
			effect("hurt", "status_tag", { tier: 2 }),
		);
		expect(actor.system.tags).toBe("[hurt-2]");
	});

	// Leaving edit mode creates an effect for each tag typed there; the
	// string already names it and must not gain a second copy.
	it("writes nothing when the string already names the tag", async () => {
		const actor = actorWith("[Fog], [hurt-2]");
		await fire("createActiveEffect", actor, effect("fog", "story_tag"));
		await fire(
			"createActiveEffect",
			actor,
			effect("hurt", "status_tag", { tier: 2 }),
		);
		expect(actor.update).not.toHaveBeenCalled();
	});

	it("does not take a limit of that name for the tag", async () => {
		const actor = actorWith("[storm:3]");
		await fire("createActiveEffect", actor, effect("storm", "story_tag"));
		expect(actor.system.tags).toBe("[storm:3], [storm]");
	});

	// One createEmbeddedDocuments call fires a hook per effect, all before
	// the first write lands.
	it("keeps every tag of a batch", async () => {
		const actor = actorWith("[fog]");
		for (const name of ["rope", "lantern", "map"]) {
			handler("createActiveEffect")(
				{ ...effect(name, "story_tag"), parent: actor },
				{},
				ME,
			);
		}
		await settle();
		await settle();
		expect(actor.system.tags).toBe("[fog], [rope], [lantern], [map]");
	});

	it("leaves the string alone for an addon's effect", async () => {
		const actor = actorWith("[fog]");
		await fire(
			"createActiveEffect",
			actor,
			effect("bramble", "story_tag", { addon: "a1" }),
		);
		expect(actor.update).not.toHaveBeenCalled();
	});
});

describe("tag effects mirror into the string: whose change it mirrors", () => {
	const everyHook = async (actor, options) => {
		await fire(
			"createActiveEffect",
			actor,
			effect("rope", "story_tag"),
			options,
		);
		await fire(
			"updateActiveEffect",
			actor,
			effect("hurt", "status_tag", { tier: 2 }),
			options,
		);
		await fire(
			"deleteActiveEffect",
			actor,
			effect("fog", "story_tag"),
			options,
		);
	};

	it("writes once, on the client of the user who made the change", async () => {
		const actor = actorWith("[fog], [hurt-1]");
		await everyHook(actor, { userId: OTHER });
		expect(actor.update).not.toHaveBeenCalled();
	});

	it("writes nothing on a client that does not own the actor", async () => {
		const actor = actorWith("[fog], [hurt-1]", { isOwner: false });
		await everyHook(actor);
		expect(actor.update).not.toHaveBeenCalled();
	});

	it("leaves a compendium actor alone", async () => {
		const actor = actorWith("[fog], [hurt-1]", { pack: "world.challenges" });
		await everyHook(actor);
		expect(actor.update).not.toHaveBeenCalled();
	});

	it("leaves an actor with no tag string alone", async () => {
		const hero = actorWith("[fog], [hurt-1]", { type: "hero" });
		hero.system = {};
		await everyHook(hero);
		expect(hero.update).not.toHaveBeenCalled();
	});

	it("ignores an effect on an item", async () => {
		const actor = actorWith("[fog]");
		const item = { documentName: "Item", parent: actor };
		handler("deleteActiveEffect")(
			{ ...effect("fog", "story_tag"), parent: item },
			{},
			ME,
		);
		await settle();
		expect(actor.update).not.toHaveBeenCalled();
	});

	it("needs no open sheet", async () => {
		const actor = actorWith("[fog], [hurt-1]");
		await everyHook(actor);
		expect(actor.system.tags).toBe("[hurt-2], [rope]");
	});
});
