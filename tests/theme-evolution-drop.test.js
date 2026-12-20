import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyDroppedTheme,
	ThemeEvolutionWizard,
} from "../modules/apps/theme-evolution.js";
import { fakeElement } from "./__helpers__/dom.js";
import { fakeActor, fakeEffect, fakeItem } from "./__helpers__/factories.js";

// The wizard's drop-to-replace path: dropping a theme item on the "new theme"
// fieldset replaces the theme being evolved with a full copy of it.

const originalUx = foundry.applications.ux;
const originalConfirm = foundry.applications.api.DialogV2.confirm;

/** A power/weakness effect that can hand back creation data like a real one. */
function tagEffect({ name, type = "power_tag", isTitleTag = false }) {
	const effect = fakeEffect({ name, type, system: { isTitleTag } });
	effect.toObject = () => ({
		_id: effect.id,
		name,
		type,
		system: { isTitleTag },
	});
	return effect;
}

/**
 * A theme item whose effect collection really empties when effects are
 * deleted, as Foundry's EmbeddedCollection does. `power` counts the power
 * tags besides the title tag, which every theme also carries.
 */
function fakeTheme({
	name = "Theme",
	power = 3,
	weakness = 2,
	isFellowship = false,
	specials = [],
} = {}) {
	const effects = [tagEffect({ name: `${name} title`, isTitleTag: true })];
	for (let i = 0; i < power; i++) {
		effects.push(tagEffect({ name: `${name} power ${i}` }));
	}
	for (let i = 0; i < weakness; i++) {
		effects.push(
			tagEffect({ name: `${name} weakness ${i}`, type: "weakness_tag" }),
		);
	}
	const theme = fakeItem({ name, type: "theme", effects });
	theme.system = {
		isFellowship,
		themebook: `${name} book`,
		level: "origin",
		description: `${name} description`,
		quest: { description: `${name} quest` },
		specialImprovements: specials,
	};
	theme.deleteEmbeddedDocuments = vi.fn(async (_type, ids) => {
		for (const id of ids) {
			const idx = theme.effects.findIndex((e) => e.id === id);
			if (idx >= 0) theme.effects.splice(idx, 1);
		}
		return [];
	});
	return theme;
}

const POWER_NAMES = (call) => call.map((e) => e.name);

beforeEach(() => {
	vi.clearAllMocks();
	game.actors.get = vi.fn();
	game.user.isGM = false;
});

afterEach(() => {
	foundry.applications.ux = originalUx;
	foundry.applications.api.DialogV2.confirm = originalConfirm;
});

describe("applyDroppedTheme", () => {
	it("keeps the copied tags and Promise gain when source and target are the same theme", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		const theme = fakeTheme({ name: "Hardened Warrior" });
		actor.items = [theme];

		await applyDroppedTheme({ actor, theme, dropped: theme });

		const [, created] = theme.createEmbeddedDocuments.mock.calls[0];
		expect(POWER_NAMES(created).sort()).toEqual(
			[
				"Hardened Warrior power 0",
				"Hardened Warrior power 1",
				"Hardened Warrior power 2",
				"Hardened Warrior weakness 0",
				"Hardened Warrior weakness 1",
			].sort(),
		);
		// Creation data must not carry the old ids over.
		expect(created.every((e) => e._id === undefined)).toBe(true);
		// Title + 3 power (1 over baseline) + 2 weakness (1 over baseline) + base 1.
		expect(actor.update).toHaveBeenCalledWith({ "system.promise": 3 });
	});

	it("copies the source's tags onto a different target", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		const target = fakeTheme({ name: "Target", power: 2, weakness: 1 });
		const source = fakeTheme({ name: "Source", power: 4, weakness: 2 });
		actor.items = [target];

		await applyDroppedTheme({ actor, theme: target, dropped: source });

		const [, created] = target.createEmbeddedDocuments.mock.calls[0];
		expect(created).toHaveLength(6);
	});

	// The new theme starts nascent and owes nothing yet (p.192).
	it("does not carry the replaced theme's owed power tags over", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		const target = fakeTheme({ name: "Target", power: 0, weakness: 1 });
		target.system.nascentPending = 2;
		const source = fakeTheme({ name: "Source", power: 2, weakness: 1 });
		actor.items = [target];

		await applyDroppedTheme({ actor, theme: target, dropped: source });

		expect(target.update).toHaveBeenCalledWith(
			expect.objectContaining({
				"system.nascentImprovements": 2,
				"system.nascentPending": 0,
			}),
		);
	});

	// Core Book p.192: Promise for "each power tag beyond the third, each
	// weakness tag beyond the first, and each Special Improvement you have in
	// the theme you are replacing" — the replaced theme, not the dropped one.
	it("counts Promise from the theme being replaced, not the dropped one", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		// Title + 3 power (1 over) + 1 weakness (0 over) + 1 active special = 2
		// extras.
		const target = fakeTheme({
			name: "Target",
			power: 3,
			weakness: 1,
			specials: [{ name: "Quick", isActive: true }],
		});
		// Title + 4 power (2 over) + 2 weakness (1 over) = 3 extras, which must
		// not count.
		const source = fakeTheme({ name: "Source", power: 4, weakness: 2 });

		await applyDroppedTheme({ actor, theme: target, dropped: source });

		expect(actor.update).toHaveBeenCalledWith({ "system.promise": 3 });
	});

	it("gains just the base Promise when the replaced theme has no extras", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		// Title + 2 power and 1 weakness: the baseline theme, nothing beyond it.
		const target = fakeTheme({ name: "Target", power: 2, weakness: 1 });
		const source = fakeTheme({ name: "Source", power: 4, weakness: 2 });

		await applyDroppedTheme({ actor, theme: target, dropped: source });

		expect(actor.update).toHaveBeenCalledWith({ "system.promise": 1 });
	});

	it("refuses a Fellowship theme dropped on a Hero theme without touching anything", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		const theme = fakeTheme({ name: "Hero theme" });
		const dropped = fakeTheme({ name: "Fellowship", isFellowship: true });

		const applied = await applyDroppedTheme({ actor, theme, dropped });

		expect(applied).toBe(false);
		expect(ui.notifications.warn).toHaveBeenCalledWith(
			"LITM.Ui.evolution_drop_theme_kind_mismatch",
		);
		expect(theme.deleteEmbeddedDocuments).not.toHaveBeenCalled();
		expect(Hooks.callAll).not.toHaveBeenCalled();
	});

	it("refuses a Hero theme dropped on a Fellowship theme", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		const theme = fakeTheme({ name: "Fellowship", isFellowship: true });
		const dropped = fakeTheme({ name: "Hero theme" });

		const applied = await applyDroppedTheme({ actor, theme, dropped });

		expect(applied).toBe(false);
		expect(theme.deleteEmbeddedDocuments).not.toHaveBeenCalled();
		expect(Hooks.callAll).not.toHaveBeenCalled();
	});

	it("reports true once the theme has been replaced", async () => {
		const actor = fakeActor({ system: { promise: 0, pendingPromise: 0 } });
		const theme = fakeTheme({ name: "Target" });
		const dropped = fakeTheme({ name: "Source" });

		const applied = await applyDroppedTheme({ actor, theme, dropped });

		expect(applied).toBe(true);
	});

	it("fires litm.themeAdvanced with the replace payload shape the form path uses", async () => {
		const actor = fakeActor({ name: "Gerrin", system: { promise: 0 } });
		// Replaced theme: title + 3 power (1 over) + 2 weakness (1 over) = 2 extras.
		const theme = fakeTheme({ name: "Target", power: 3, weakness: 2 });
		const dropped = fakeTheme({ name: "Source", power: 2, weakness: 1 });

		await applyDroppedTheme({ actor, theme, dropped });

		expect(Hooks.callAll).toHaveBeenCalledTimes(1);
		const [hook, hookActor, hookTheme, payload] = Hooks.callAll.mock.calls[0];
		expect(hook).toBe("litm.themeAdvanced");
		expect(hookActor).toBe(actor);
		expect(hookTheme).toBe(theme);
		// Same keys the form path spreads in from buildThemeUpdate...
		expect(payload).toMatchObject({
			name: "Source",
			"system.themebook": "Source book",
			"system.level": "origin",
			"system.nascentImprovements": 2,
		});
		// ...plus the evolution summary it always carries.
		expect(payload.litmEvolution).toEqual({
			mode: "replace",
			promiseGained: 3,
			tradedCount: 2,
			dropped: true,
		});
	});

	it("posts the replaced notification", async () => {
		const actor = fakeActor({ name: "Gerrin", system: { promise: 0 } });
		const theme = fakeTheme({ name: "Target" });
		const dropped = fakeTheme({ name: "Source" });
		const format = vi.spyOn(game.i18n, "format");

		await applyDroppedTheme({ actor, theme, dropped });

		expect(format).toHaveBeenCalledWith(
			"LITM.Ui.evolution_replaced_notification",
			{ theme: "Source", actor: "Gerrin" },
		);
		expect(ui.notifications.info).toHaveBeenCalledTimes(1);
		format.mockRestore();
	});

	it("gains no Promise for a Fellowship theme, but still fires the hook", async () => {
		const actor = fakeActor({ system: { promise: 0 } });
		const theme = fakeTheme({
			name: "Fellowship A",
			isFellowship: true,
			power: 4,
			weakness: 2,
		});
		const dropped = fakeTheme({
			name: "Fellowship B",
			isFellowship: true,
			power: 2,
			weakness: 1,
		});

		await applyDroppedTheme({ actor, theme, dropped });

		expect(actor.update).not.toHaveBeenCalled();
		const payload = Hooks.callAll.mock.calls[0][3];
		expect(payload.litmEvolution.promiseGained).toBe(0);
		expect(payload.litmEvolution.mode).toBe("replace");
	});
});

describe("ThemeEvolutionWizard drop handler", () => {
	/** Build a wizard and hand back the drop callback it registers. */
	function wizardFor({ actor, theme, dragged }) {
		let dropCallback;
		foundry.applications.ux = {
			DragDrop: {
				implementation: class {
					constructor(options) {
						dropCallback = options.callbacks.drop;
					}
				},
			},
			TextEditor: {
				implementation: { getDragEventData: () => dragged },
			},
		};
		game.actors.get = vi.fn(() => actor);
		actor.items = { get: vi.fn(() => theme) };
		// The chat card that opened the wizard; resolving it hides its button.
		const message = { isAuthor: true, setFlag: vi.fn(async () => {}) };
		game.messages.get = vi.fn(() => message);
		const wizard = new ThemeEvolutionWizard({
			actorId: actor.id,
			themeId: theme.id,
			messageId: "message-1",
		});
		wizard.close = vi.fn();
		// Reading the getter is what registers the callbacks.
		void wizard._dragDrop;
		return { wizard, message, drop: dropCallback };
	}

	// A Scarring Sacrifice's Replace can also be paid by dropping a kit.
	it("counts a kit drop as done when it fails after the old tags are gone", async () => {
		const actor = fakeActor({ system: { promise: 0 } });
		const theme = fakeTheme({ name: "Old" });
		const source = fakeTheme({ name: "Kit" });
		theme.update = vi.fn(async () => {
			throw new Error("lost connection");
		});
		foundry.applications.api.DialogV2.confirm = vi.fn(async () => true);
		const { wizard, drop } = wizardFor({
			actor,
			theme,
			dragged: { type: "Item", uuid: source.uuid },
		});
		foundry.utils.fromUuid.mockResolvedValueOnce(source);
		const error = vi.spyOn(ui.notifications, "error");

		await expect(drop({})).rejects.toThrow("lost connection");

		await expect(wizard.done).resolves.toBe(true);
		expect(error).toHaveBeenCalledWith("LITM.Ui.evolution_replace_unfinished");
		error.mockRestore();
	});

	it("rejects dropping the theme being evolved onto its own wizard", async () => {
		const actor = fakeActor({ system: { promise: 0 } });
		const theme = fakeTheme({ name: "Hardened Warrior" });
		const confirm = vi.fn(async () => true);
		foundry.applications.api.DialogV2.confirm = confirm;
		const { wizard, message, drop } = wizardFor({
			actor,
			theme,
			dragged: { type: "Item", uuid: theme.uuid },
		});
		foundry.utils.fromUuid.mockResolvedValueOnce(theme);

		await drop({});

		expect(ui.notifications.warn).toHaveBeenCalledWith(
			"LITM.Ui.evolution_drop_theme_same",
		);
		expect(confirm).not.toHaveBeenCalled();
		expect(theme.deleteEmbeddedDocuments).not.toHaveBeenCalled();
		expect(theme.update).not.toHaveBeenCalled();
		expect(Hooks.callAll).not.toHaveBeenCalled();
		expect(message.setFlag).not.toHaveBeenCalled();
		expect(wizard.close).not.toHaveBeenCalled();
		expect(theme.effects).toHaveLength(6); // title + 3 power + 2 weakness
	});

	it("keeps the wizard open and the chat card unresolved when the drop is refused as the wrong kind", async () => {
		const actor = fakeActor({ system: { promise: 0 } });
		const theme = fakeTheme({ name: "Hero theme" });
		const source = fakeTheme({ name: "Fellowship", isFellowship: true });
		foundry.applications.api.DialogV2.confirm = vi.fn(async () => true);
		const { wizard, message, drop } = wizardFor({
			actor,
			theme,
			dragged: { type: "Item", uuid: source.uuid },
		});
		foundry.utils.fromUuid.mockResolvedValueOnce(source);

		await drop({});

		expect(ui.notifications.warn).toHaveBeenCalledWith(
			"LITM.Ui.evolution_drop_theme_kind_mismatch",
		);
		expect(message.setFlag).not.toHaveBeenCalled();
		expect(wizard.close).not.toHaveBeenCalled();
		// A refused drop must not leave the wizard stuck mid-submit.
		expect(wizard._submitting).toBe(false);
	});

	// Filip, 2026-12-20: the kit drop stays open on a Milestone-only theme, as
	// the way to replace under Inexorable Failure (p.190).
	it("replaces the theme with a dropped kit when only Milestone is full", async () => {
		const actor = fakeActor({ system: { promise: 0 } });
		const theme = fakeTheme({ name: "Target", power: 2, weakness: 1 });
		theme.system.quest.tracks = {
			milestone: { value: 3 },
			abandon: { value: 0 },
		};
		const source = fakeTheme({ name: "Source", power: 4, weakness: 2 });
		foundry.applications.api.DialogV2.confirm = vi.fn(async () => true);
		const { drop } = wizardFor({
			actor,
			theme,
			dragged: { type: "Item", uuid: source.uuid },
		});
		foundry.utils.fromUuid.mockResolvedValueOnce(source);

		await drop({});

		expect(ui.notifications.warn).not.toHaveBeenCalled();
		expect(theme.createEmbeddedDocuments).toHaveBeenCalled();
	});

	it("replaces the theme with a different dropped theme, fires the hook and closes", async () => {
		const actor = fakeActor({ system: { promise: 0 } });
		const theme = fakeTheme({ name: "Target", power: 2, weakness: 1 });
		const source = fakeTheme({ name: "Source", power: 4, weakness: 2 });
		foundry.applications.api.DialogV2.confirm = vi.fn(async () => true);
		const { wizard, message, drop } = wizardFor({
			actor,
			theme,
			dragged: { type: "Item", uuid: source.uuid },
		});
		foundry.utils.fromUuid.mockResolvedValueOnce(source);

		await drop({});

		expect(ui.notifications.warn).not.toHaveBeenCalled();
		expect(message.setFlag).toHaveBeenCalledWith(
			"litmv2",
			"evolutionResolved",
			true,
		);
		const [, created] = theme.createEmbeddedDocuments.mock.calls[0];
		expect(created).toHaveLength(6);
		expect(Hooks.callAll).toHaveBeenCalledWith(
			"litm.themeAdvanced",
			actor,
			theme,
			expect.objectContaining({
				litmEvolution: expect.objectContaining({ mode: "replace" }),
			}),
		);
		expect(ui.notifications.info).toHaveBeenCalledTimes(1);
		expect(wizard.close).toHaveBeenCalled();
		await expect(wizard.done).resolves.toBe(true);
	});
});

// A Scarring Sacrifice (Core Book p.159) replaces a theme whatever its
// tracks say, and waits on the wizard to know whether the price was paid.
describe("ThemeEvolutionWizard forced Replace", () => {
	function wizardOn(theme, options = {}) {
		const actor = fakeActor({ system: { promise: 0 } });
		actor.items = Object.assign([theme], { get: vi.fn(() => theme) });
		game.actors.get = vi.fn(() => actor);
		return new ThemeEvolutionWizard({
			actorId: actor.id,
			themeId: theme.id,
			...options,
		});
	}

	it("offers only Replace, even on a theme whose Milestone is full", async () => {
		const theme = fakeTheme({ name: "Ranger" });
		theme.system.quest.tracks = {
			milestone: { value: 3 },
			abandon: { value: 0 },
		};
		const free = await wizardOn(theme)._prepareContext();
		expect(free.defaultMode).toBe("evolve");
		const forced = await wizardOn(theme, {
			forceReplace: true,
		})._prepareContext();
		expect(forced).toMatchObject({
			defaultMode: "replace",
			showModeSelect: false,
			expandAvailable: false,
			showPathPicker: false,
		});
	});

	// p.192: Replace is the Abandon path; a full Milestone alone offers
	// Evolve and Expand, never Replace.
	it.each([
		["Milestone full", { milestone: 3, abandon: 0 }, ["evolve", "expand"]],
		[
			"Milestone and Abandon full",
			{ milestone: 3, abandon: 3 },
			["evolve", "replace", "expand"],
		],
	])("offers the paths a theme with %s may take", async (_, tracks, paths) => {
		const theme = fakeTheme({ name: "Ranger" });
		theme.system.quest.tracks = {
			milestone: { value: tracks.milestone },
			abandon: { value: tracks.abandon },
		};
		const other = fakeTheme({ name: "Other" });
		const actor = fakeActor({ system: { promise: 0 } });
		const items = [theme, other];
		actor.items = Object.assign(items, {
			get: vi.fn((id) => items.find((i) => i.id === id)),
		});
		game.actors.get = vi.fn(() => actor);
		const ctx = await new ThemeEvolutionWizard({
			actorId: actor.id,
			themeId: theme.id,
		})._prepareContext();
		expect(ctx.showPathPicker).toBe(true);
		expect(ctx.modeOptions.map((o) => o.value)).toEqual(paths);
	});

	// p.192: +1 for the replacement, +1 per power tag beyond the third (the
	// title tag is one of the three), +1 per weakness tag beyond the first,
	// +1 per Special Improvement. Only tags and specials the Hero has gained
	// count; a scratched tag is still the theme's.
	it.each([
		["a baseline theme", { power: 2, weakness: 1 }, 1],
		["one power tag beyond the third", { power: 3, weakness: 1 }, 2],
		["three power tags beyond the third", { power: 5, weakness: 1 }, 4],
		["two weakness tags beyond the first", { power: 2, weakness: 3 }, 3],
		["two Special Improvements", { power: 2, weakness: 1, specials: 2 }, 3],
		["every kind of extra", { power: 4, weakness: 2, specials: 1 }, 5],
		["a nascent theme: title tag only", { power: 0, weakness: 1 }, 1],
		["no weakness tag at all", { power: 2, weakness: 0 }, 1],
		[
			"a power tag not yet gained",
			{ power: 3, weakness: 1, lockedPower: 1 },
			1,
		],
		[
			"a Special Improvement not yet gained",
			{ power: 2, weakness: 1, specials: 1, lockedSpecials: 1 },
			2,
		],
		["a scratched power tag", { power: 3, weakness: 1, scratchedPower: 1 }, 2],
	])("marks the right Promise for %s", async (_label, shape, promise) => {
		const theme = fakeTheme({
			name: "Old",
			power: shape.power,
			weakness: shape.weakness,
			specials: [
				...Array.from({ length: shape.specials ?? 0 }, (_, i) => ({
					name: `s${i}`,
					isActive: true,
				})),
				...Array.from({ length: shape.lockedSpecials ?? 0 }, (_, i) => ({
					name: `l${i}`,
					isActive: false,
				})),
			],
		});
		const power = theme.effects.filter(
			(e) => e.type === "power_tag" && !e.system.isTitleTag,
		);
		for (const e of power.slice(0, shape.lockedPower ?? 0)) e.disabled = true;
		for (const e of power.slice(0, shape.scratchedPower ?? 0))
			e.system.isScratched = true;
		theme.system.quest.tracks = {
			milestone: { value: 3 },
			abandon: { value: 0 },
		};

		const wizard = wizardOn(theme, { forceReplace: true });
		const actor = game.actors.get();
		wizard.close = vi.fn();
		Object.defineProperty(wizard, "element", {
			value: fakeElement(),
		});
		// The form asks to Evolve; a forced Replace must replace all the same.
		foundry.applications.ux = {
			...originalUx,
			FormDataExtended: class {
				object = {
					mode: "evolve",
					name: "New",
					themebook: "Book",
					level: "origin",
					quest: "Q",
					weakness: "W",
				};
			},
		};
		await ThemeEvolutionWizard.DEFAULT_OPTIONS.actions.confirm.call(wizard);

		expect(actor.update).toHaveBeenCalledWith({ "system.promise": promise });
		await expect(wizard.done).resolves.toBe(true);
		const [, created] = theme.createEmbeddedDocuments.mock.calls.at(-1);
		expect(created.map((e) => e.type)).toEqual(["weakness_tag"]);
		expect(
			theme.effects
				.filter((e) => e.type === "power_tag")
				.map((e) => e.system.isTitleTag),
		).toEqual([true]);
	});

	it("reports a close without a transformation as not done", async () => {
		const wizard = wizardOn(fakeTheme());
		wizard._onClose({});
		await expect(wizard.done).resolves.toBe(false);
	});

	// A Scarring Sacrifice waits on `done` to clear its debt. Once the old
	// theme's tags are gone the price is paid, even if a later write fails:
	// otherwise the debt stays owed for a theme already lost.
	async function confirmForced(theme) {
		const wizard = wizardOn(theme, { forceReplace: true });
		wizard.close = vi.fn();
		Object.defineProperty(wizard, "element", {
			value: fakeElement(),
		});
		foundry.applications.ux = {
			...originalUx,
			FormDataExtended: class {
				object = {
					name: "New",
					themebook: "Book",
					level: "origin",
					quest: "Q",
					weakness: "W",
				};
			},
		};
		const error = vi.spyOn(ui.notifications, "error");
		const result = await ThemeEvolutionWizard.DEFAULT_OPTIONS.actions.confirm
			.call(wizard)
			.then(
				() => null,
				(err) => err,
			);
		return { wizard, error, result };
	}

	it("counts the Replace as done when it fails after the old tags are gone", async () => {
		const theme = fakeTheme({ name: "Old" });
		theme.update = vi.fn(async () => {
			throw new Error("lost connection");
		});
		const { wizard, error, result } = await confirmForced(theme);
		await expect(wizard.done).resolves.toBe(true);
		expect(result).toBeInstanceOf(Error);
		expect(error).toHaveBeenCalledWith("LITM.Ui.evolution_replace_unfinished");
		error.mockRestore();
	});

	// The wipe is two writes: the delete, then the title tag's question.
	it("counts the Replace as done when the title tag's reset fails after the delete", async () => {
		const theme = fakeTheme({ name: "Old" });
		const title = theme.effects.find((e) => e.system.isTitleTag);
		title.system.question = 2;
		theme.updateEmbeddedDocuments = vi.fn(async () => {
			throw new Error("lost connection");
		});
		const { wizard, error, result } = await confirmForced(theme);
		expect(result).toBeInstanceOf(Error);
		await expect(wizard.done).resolves.toBe(true);
		expect(error).toHaveBeenCalledWith("LITM.Ui.evolution_replace_unfinished");
		error.mockRestore();
	});

	it("is not done when it fails before any tag was removed", async () => {
		const theme = fakeTheme({ name: "Old" });
		theme.deleteEmbeddedDocuments = vi.fn(async () => {
			throw new Error("lost connection");
		});
		const { wizard, error, result } = await confirmForced(theme);
		expect(result).toBeInstanceOf(Error);
		expect(error).not.toHaveBeenCalled();
		wizard._onClose({});
		await expect(wizard.done).resolves.toBe(false);
		error.mockRestore();
	});
});

// p.192: a new theme is its title tag, one weakness tag and a Quest.
describe("ThemeEvolutionWizard Replace", () => {
	it.each([
		["weakness tag", { weakness: "" }, "LITM.Ui.evolution_weakness_required"],
		["Quest", { quest: "  " }, "LITM.Ui.evolution_quest_required"],
	])("refuses a new theme without its %s", async (_label, blank, warning) => {
		const theme = fakeTheme({ name: "Old" });
		const actor = fakeActor({ system: { promise: 0 } });
		actor.items = Object.assign([theme], { get: vi.fn(() => theme) });
		game.actors.get = vi.fn(() => actor);
		const wizard = new ThemeEvolutionWizard({
			actorId: actor.id,
			themeId: theme.id,
		});
		wizard.close = vi.fn();
		Object.defineProperty(wizard, "element", {
			value: fakeElement(),
		});
		foundry.applications.ux = {
			...originalUx,
			FormDataExtended: class {
				object = {
					mode: "replace",
					name: "New",
					themebook: "Book",
					level: "origin",
					quest: "Q",
					weakness: "Restless",
					...blank,
				};
			},
		};
		await ThemeEvolutionWizard.DEFAULT_OPTIONS.actions.confirm.call(wizard);
		expect(ui.notifications.warn).toHaveBeenCalledWith(warning);
		expect(theme.update).not.toHaveBeenCalled();
		expect(actor.update).not.toHaveBeenCalled();
		expect(wizard.close).not.toHaveBeenCalled();
	});
});
