import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	actionTagUuids,
	formatMitigationEffects,
	mitigationBannerText,
	mitigationPreselect,
	reactionContextFromRoll,
	rollOffersReaction,
} from "../modules/apps/mitigation.js";

const ctx = {
	effects: [
		{ kind: "status", name: "wounded", tier: 2 },
		{ kind: "story", name: "tangled" },
	],
	sourceLabel: "Bandit Captain",
	targetActorId: "h1",
};

// mitigationBannerText runs the inflicted effects + source through
// game.i18n.format. Stub it locally with the real format strings so this test
// verifies interpolation without depending on the shared key-echoing shim.
let originalFormat;
beforeEach(() => {
	originalFormat = game.i18n.format;
	const templates = {
		"LITM.Actions.reacting_to": "Reacting to {effects}",
		"LITM.Actions.reacting_from": "(from {source})",
	};
	game.i18n.format = (key, data = {}) =>
		Object.entries(data).reduce(
			(s, [k, v]) => s.replace(`{${k}}`, v),
			templates[key] ?? key,
		);
});
afterEach(() => {
	game.i18n.format = originalFormat;
});

describe("formatMitigationEffects", () => {
	it("joins statuses with tier and tags without, separated by ·", () => {
		expect(formatMitigationEffects(ctx.effects)).toBe("wounded-2 · tangled");
	});
	it("handles tier-less statuses and empty input", () => {
		expect(formatMitigationEffects([{ kind: "status", name: "dazed" }])).toBe(
			"dazed",
		);
		expect(formatMitigationEffects([])).toBe("");
	});
});

describe("mitigationBannerText", () => {
	it("interpolates effects and source into the localized format strings", () => {
		const text = mitigationBannerText(ctx);
		expect(text).toContain("wounded-2 · tangled");
		expect(text).toContain("Bandit Captain");
	});
	it("returns '' for a missing context", () => {
		expect(mitigationBannerText(null)).toBe("");
	});

	it("names nothing for narrated Consequences", () => {
		expect(mitigationBannerText({ effects: [], sourceLabel: "" })).toBe("");
	});

	it("still names the source of a Consequence with no tags", () => {
		const text = mitigationBannerText({ effects: [], sourceLabel: "Spirit" });
		expect(text).toContain("Spirit");
	});
});

describe("mitigationPreselect", () => {
	// The owner is the actor the consequence landed on, whoever rolls the
	// Reaction: reduce_status and scratch_tag are multi-owner pickers.
	it("preselects statuses + tags with the owner the consequence landed on", () => {
		expect(mitigationPreselect(ctx, "hero-rolling")).toEqual({
			statuses: [{ name: "wounded", tier: 2 }],
			statusOwnerId: "h1",
			tags: ["tangled"],
			tagOwnerId: "h1",
		});
	});
	it("returns null for a missing context", () => {
		expect(mitigationPreselect(null, "h1")).toBe(null);
	});
});

describe("actionTagUuids", () => {
	it("collects every invoked tag's uuid once, skipping entries without one", () => {
		const litm = {
			powerTags: [{ uuid: "A" }, { uuid: "B" }],
			weaknessTags: [{ uuid: "C" }],
			scratchedTags: [{ uuid: "A" }],
			positiveStatuses: [{ uuid: "D" }],
			negativeStatuses: [{ name: "no uuid" }],
		};
		expect(actionTagUuids(litm)).toEqual(["A", "B", "C", "D"]);
	});

	it("is empty without a roll", () => {
		expect(actionTagUuids(null)).toEqual([]);
		expect(actionTagUuids({})).toEqual([]);
	});
});

describe("reactionContextFromRoll", () => {
	it("reacts to the roll's actor with the action's tags marked", () => {
		expect(
			reactionContextFromRoll({ actorId: "h1", powerTags: [{ uuid: "A" }] }),
		).toEqual({
			effects: [],
			sourceLabel: "",
			targetActorId: "h1",
			usedTagIds: ["A"],
		});
	});

	it("is null without a roll", () => {
		expect(reactionContextFromRoll(undefined)).toBeNull();
	});
});

describe("rollOffersReaction", () => {
	const litm = (type, participantIds) => ({ type, participantIds });

	it("offers a Reaction on a Quick or Detailed roll with Consequences", () => {
		expect(rollOffersReaction(litm("quick"), "consequences")).toBe(true);
		expect(rollOffersReaction(litm("tracked"), "snc")).toBe(true);
	});

	it("not on a 10+, another move, or Acting Together", () => {
		expect(rollOffersReaction(litm("quick"), "success")).toBe(false);
		expect(rollOffersReaction(litm("sacrifice"), "snc")).toBe(false);
		expect(rollOffersReaction(litm("mitigate"), "snc")).toBe(false);
		expect(rollOffersReaction(litm("quick", ["h1"]), "snc")).toBe(false);
		expect(rollOffersReaction(undefined, "snc")).toBe(false);
	});

	it("not on a Fellowship roll that listed no Heroes", () => {
		const actors = game.actors;
		game.actors = new Map([["f", { type: "fellowship" }]]);
		try {
			expect(rollOffersReaction({ type: "quick", actorId: "f" }, "snc")).toBe(
				false,
			);
		} finally {
			game.actors = actors;
		}
	});
});
