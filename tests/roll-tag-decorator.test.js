import { describe, expect, it } from "vitest";
import { makeTagDecorator } from "../modules/apps/roll/roll-dialog-context.js";
import { setPlayer } from "./__helpers__/users.js";

describe("makeTagDecorator", () => {
	it("keeps the Narrator's inversion in a player's cycle so the row shows it", () => {
		setPlayer();
		const row = makeTagDecorator({ isOwner: true })({
			id: "t1",
			type: "power_tag",
			state: "negative",
			narrator: true,
			system: { playerAllowedStates: ",positive,scratched" },
		});
		expect(row.states.split(",")).toContain("negative");
		expect(row.locked).toBe(true);
	});

	it("leaves an ordinary cycle alone", () => {
		setPlayer();
		const row = makeTagDecorator({ isOwner: true })({
			id: "t1",
			type: "power_tag",
			state: "positive",
			system: { playerAllowedStates: ",positive,scratched" },
		});
		expect(row.states).toBe(",positive,scratched");
	});

	it("names a relationship's Hero with their portrait", () => {
		setPlayer();
		const get = game.actors.get;
		game.actors.get = (id) =>
			id === "h2" ? { name: "Arsinia Hawt", img: "arsinia.webp" } : null;
		try {
			const row = makeTagDecorator({ isOwner: true })({
				id: "r1",
				type: "relationship_tag",
				system: { targetId: "h2" },
			});
			expect(row.targetName).toBe("Arsinia Hawt");
			expect(row.targetImg).toBe("arsinia.webp");
		} finally {
			game.actors.get = get;
		}
	});

	it("marks the action's own tags in its Reaction without locking them", () => {
		setPlayer();
		const decorate = makeTagDecorator({
			isOwner: true,
			usedInActionIds: new Set(["Actor.h.ActiveEffect.used"]),
		});
		const used = decorate({
			id: "used",
			uuid: "Actor.h.ActiveEffect.used",
			type: "power_tag",
		});
		const other = decorate({
			id: "other",
			uuid: "Actor.h.ActiveEffect.other",
			type: "power_tag",
		});
		expect(used.isUsedInAction).toBe(true);
		expect(used.locked).toBe(false);
		expect(other.isUsedInAction).toBe(false);
	});
});
