import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LitmRollDialog } from "../modules/apps/roll/roll-dialog.js";
import { StoryTagsStore } from "../modules/apps/story-tags/story-tags-store.js";
import { Sockets } from "../modules/system/sockets.js";

// No double dip (p.162): in a Reaction, a tag the action already invoked asks
// before it is picked again. The confirm is asked once per tag, and an answer
// that arrives after the Reaction ended picks nothing.

const PLAYER_CYCLE = ",positive,scratched";

let effects;
let confirm;
/** Resolve the open confirm with OK (true) or Cancel (false). */
let answer;

const tagOn = (uuid) => {
	effects.set(uuid, {
		_id: uuid,
		id: uuid,
		uuid,
		name: uuid,
		type: "power_tag",
		system: {},
		parent: { documentName: "Actor", id: "hero" },
	});
};

const reaction = (usedTagIds = ["bow"]) => {
	const dialog = new LitmRollDialog({
		actorId: "hero",
		ownerId: "player",
		speaker: {},
	});
	dialog.tabGroups = {};
	dialog.render = vi.fn();
	dialog.updatePresence = vi.fn(async () => {});
	dialog.setType("mitigate");
	dialog.setMitigation({ effects: [], usedTagIds });
	return dialog;
};
const change = (dialog, uuid, value) => {
	const target = {
		tagName: "LITM-SUPER-CHECKBOX",
		name: uuid,
		value,
		isConnected: true,
		dataset: { type: "power_tag" },
		getAttribute: (attr) => (attr === "states" ? PLAYER_CYCLE : null),
	};
	dialog._onTagChange({ target });
	return target;
};
const stateOf = (dialog, uuid) => dialog.getSelection(uuid).state;
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
	effects = new Map();
	vi.spyOn(Sockets, "dispatch").mockImplementation(() => {});
	vi.spyOn(ui.notifications, "warn").mockImplementation(() => {});
	confirm = vi
		.spyOn(foundry.applications.api.DialogV2, "confirm")
		.mockImplementation(
			() =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		);
	game.litmv2 = {};
	const actor = {
		id: "hero",
		type: "hero",
		name: "hero",
		system: { allRollTags: [] },
		testUserPermission: (user, level) =>
			level === "OWNER" && user.id === "player",
	};
	game.actors.get.mockImplementation((id) => (id === "hero" ? actor : null));
	game.users.get.mockImplementation(() => null);
	game.users.filter = () => [];
	vi.spyOn(StoryTagsStore, "actors", "get").mockReturnValue([]);
	foundry.utils.fromUuidSync.mockImplementation(
		(uuid) => effects.get(uuid) ?? null,
	);
	game.user = { id: "player", isGM: false, character: null };
	tagOn("bow");
	tagOn("cloak");
});
afterEach(() => {
	vi.restoreAllMocks();
	game.actors.get.mockReset();
	game.users.get.mockReset();
	delete game.users.filter;
	foundry.utils.fromUuidSync.mockReset();
});

describe("a tag the action used, picked again in its Reaction", () => {
	it("asks first, and Cancel leaves it unpicked", async () => {
		const dialog = reaction();
		change(dialog, "bow", "positive");
		expect(confirm).toHaveBeenCalledOnce();
		expect(stateOf(dialog, "bow")).toBe("");
		answer(false);
		await settle();
		expect(stateOf(dialog, "bow")).toBe("");
	});

	it("is picked on OK, and not asked about again", async () => {
		const dialog = reaction();
		change(dialog, "bow", "positive");
		answer(true);
		await settle();
		expect(stateOf(dialog, "bow")).toBe("positive");
		change(dialog, "bow", "");
		change(dialog, "bow", "positive");
		expect(confirm).toHaveBeenCalledOnce();
		expect(stateOf(dialog, "bow")).toBe("positive");
	});

	it("asks once while its confirm is open", async () => {
		const dialog = reaction();
		change(dialog, "bow", "positive");
		change(dialog, "bow", "positive");
		expect(confirm).toHaveBeenCalledOnce();
	});

	it("doesn't ask for a tag the action didn't use", () => {
		const dialog = reaction();
		change(dialog, "cloak", "positive");
		expect(confirm).not.toHaveBeenCalled();
		expect(stateOf(dialog, "cloak")).toBe("positive");
	});

	it("doesn't ask outside a Reaction", () => {
		const dialog = reaction();
		dialog.setType("quick");
		change(dialog, "bow", "positive");
		expect(confirm).not.toHaveBeenCalled();
		expect(stateOf(dialog, "bow")).toBe("positive");
	});
});

describe("an OK that arrives too late", () => {
	it("picks nothing once the move left the Reaction and came back", async () => {
		const dialog = reaction();
		change(dialog, "bow", "positive");
		dialog.setType("quick");
		dialog.setType("mitigate");
		answer(true);
		await settle();
		expect(stateOf(dialog, "bow")).toBe("");
	});

	it("picks nothing in a new Reaction", async () => {
		const dialog = reaction();
		change(dialog, "bow", "positive");
		dialog.setMitigation({ effects: [], usedTagIds: ["bow"] });
		answer(true);
		await settle();
		expect(stateOf(dialog, "bow")).toBe("");
	});

	it("can't burn a second tag (p.158)", async () => {
		const dialog = reaction();
		dialog.setCharacterTagState("bow", "scratched");
		expect(confirm).toHaveBeenCalledOnce();
		dialog.setCharacterTagState("cloak", "scratched");
		answer(true);
		await settle();
		expect(stateOf(dialog, "cloak")).toBe("scratched");
		expect(stateOf(dialog, "bow")).toBe("");
		expect(ui.notifications.warn).toHaveBeenCalled();
	});
});
