import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	applyOperations,
	buildOperations,
	clearHiddenUndo,
	parseCampsiteEntries,
	readHiddenUndo,
	snapshotRest,
	splitHiddenUndo,
	storeHiddenUndo,
	undoRest,
} from "../modules/apps/camping/camping-apply.js";
import {
	addThreatVignette,
	defaultCampingState,
	ensureHeroState,
	setActivity,
	setBackpackKept,
	setQualityTime,
	setReflectAbandon,
	setReflectMilestone,
	setReflectTarget,
	setRestChoice,
	setRestRecoverTag,
	setType,
} from "../modules/apps/camping/camping-state.js";
import { Sockets } from "../modules/system/sockets.js";
import { fakeActor, fakeEffect, fakeItem } from "./__helpers__/factories.js";

// Provide the tag-string regex the apply module reaches for at parse time.
beforeAll(() => {
	globalThis.CONFIG ??= {};
	globalThis.CONFIG.litmv2 ??= {};
	globalThis.CONFIG.litmv2.tagStringRe =
		/\[([^[\]!:-]+)(!)?(?:([-:])(\d+)?)?\]/g;
});

function world({
	heroes = [],
	sceneEffects = [],
	fellowshipActor = null,
	threatItems = [],
} = {}) {
	return { heroes, sceneEffects, fellowshipActor, threatItems };
}

// A theme's `system` in the real schema shape: Improve at the top level,
// Abandon / Milestone nested under `quest.tracks` (theme-data.js).
function questSystem({
	improve = 0,
	abandon = 0,
	milestone = 0,
	...rest
} = {}) {
	return {
		improve: { value: improve },
		quest: {
			tracks: { abandon: { value: abandon }, milestone: { value: milestone } },
		},
		...rest,
	};
}

// The recap is stage-ordered (periods → quality time → pack up); these
// helpers navigate to a stage's hero entries.
const stage = (recap, key) => recap.stages.find((s) => s.key === key);
const stageLines = (recap, key, heroIndex = 0) =>
	stage(recap, key)?.heroes[heroIndex]?.lines ?? [];

describe("buildOperations — backpack scratch", () => {
	it("deactivates all backpack story tags by default (none in keep list)", () => {
		const fx = fakeEffect({
			name: "numbing salve",
			type: "story_tag",
			disabled: false,
		});
		const backpack = fakeItem({ type: "backpack", effects: [fx] });
		const hero = fakeActor({ items: [backpack] });
		hero.system = { backpackItem: backpack };

		const state = defaultCampingState();
		// no setBackpackKept call → not kept → deactivated
		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);

		expect(operations.disables).toContainEqual({ effect: fx });
		// The recap's Pack Up stage lists only what was kept — nothing here.
		expect(stage(recap, "packUp").heroes[0].kept).toEqual([]);
	});

	it("does not deactivate tags the player explicitly kept", () => {
		const fx = fakeEffect({
			name: "lucky charm",
			type: "story_tag",
			disabled: false,
		});
		const backpack = fakeItem({ type: "backpack", effects: [fx] });
		const hero = fakeActor({ items: [backpack] });
		hero.system = { backpackItem: backpack };

		const state = defaultCampingState();
		setBackpackKept(state, hero.id, fx.id, true);
		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);

		expect(operations.disables).toEqual([]);
		expect(stage(recap, "packUp").heroes[0].kept).toContainEqual({
			name: "lucky charm",
			isSingleUse: false,
		});
	});

	it("does not enqueue already-disabled tags (idempotent)", () => {
		const fx = fakeEffect({
			name: "wet match",
			type: "story_tag",
			disabled: true,
		});
		const backpack = fakeItem({ type: "backpack", effects: [fx] });
		const hero = fakeActor({ items: [backpack] });
		hero.system = { backpackItem: backpack };

		const state = defaultCampingState();
		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);

		expect(operations.disables).toEqual([]);
		expect(operations.enables).toEqual([]);
		expect(stage(recap, "packUp").heroes[0].kept).toEqual([]);
	});

	it("ticking a disabled tag enqueues an enable (re-enable at Pack Up)", () => {
		const fx = fakeEffect({
			name: "wet match",
			type: "story_tag",
			disabled: true,
		});
		const backpack = fakeItem({ type: "backpack", effects: [fx] });
		const hero = fakeActor({ items: [backpack] });
		hero.system = { backpackItem: backpack };

		const state = defaultCampingState();
		state.heroStates[hero.id] = {
			backpackKept: [fx.id],
			activities: [],
			qualityTime: {},
		};
		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);

		expect(operations.disables).toEqual([]);
		expect(operations.enables).toContainEqual({ effect: fx });
		expect(stage(recap, "packUp").heroes[0].kept).toContainEqual({
			name: "wet match",
			isSingleUse: false,
		});
	});

	it("partial keep: only unchecked tags get deactivated", () => {
		const keepMe = fakeEffect({
			name: "lucky charm",
			type: "story_tag",
		});
		const dropMe = fakeEffect({
			name: "soggy bread",
			type: "story_tag",
		});
		const backpack = fakeItem({ type: "backpack", effects: [keepMe, dropMe] });
		const hero = fakeActor({ items: [backpack] });
		hero.system = { backpackItem: backpack };

		const state = defaultCampingState();
		setBackpackKept(state, hero.id, keepMe.id, true);
		const { operations } = buildOperations(state, world({ heroes: [hero] }));

		expect(operations.disables).toContainEqual({ effect: dropMe });
		expect(operations.disables).not.toContainEqual({ effect: keepMe });
	});
});

describe("buildOperations — rest", () => {
	it("rests a hidden status without naming it in the public recap", () => {
		const hidden = fakeEffect({
			name: "secret grace",
			type: "status_tag",
			system: { currentTier: 2, isHidden: true },
		});
		const hero = fakeActor({ effects: [hidden] });
		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "rest");
		setRestChoice(state, hero.id, 0, hidden.id, { action: "remove" });

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.statusDeletes).toContainEqual({ effect: hidden });
		expect(stageLines(recap, "period1")).toEqual([]);
	});

	it("leaves an active hidden backpack tag as it is at Pack Up", () => {
		const hidden = fakeEffect({
			name: "cursed coin",
			type: "story_tag",
			system: { isHidden: true },
		});
		const backpack = fakeItem({ type: "backpack", effects: [hidden] });
		const hero = fakeActor({ items: [backpack] });
		hero.system = { backpackItem: backpack };

		const { operations } = buildOperations(
			defaultCampingState(),
			world({ heroes: [hero] }),
		);
		expect(operations.disables).toEqual([]);
	});

	it("packs a hidden backpack tag without naming it in the public recap", () => {
		const hidden = fakeEffect({
			name: "cursed coin",
			type: "story_tag",
			disabled: true,
			system: { isHidden: true },
		});
		const backpack = fakeItem({ type: "backpack", effects: [hidden] });
		const hero = fakeActor({ items: [backpack] });
		hero.system = { backpackItem: backpack };
		const state = defaultCampingState();
		setBackpackKept(state, hero.id, hidden.id, true);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.enables).toContainEqual({ effect: hidden });
		expect(stage(recap, "packUp").heroes[0].kept).toEqual([]);
	});

	it("queues status reduction and removal", () => {
		const s1 = fakeEffect({
			name: "tired",
			type: "status_tag",
			system: { currentTier: 3 },
		});
		const s2 = fakeEffect({
			name: "bruised",
			type: "status_tag",
			system: { currentTier: 2 },
		});
		const hero = fakeActor({ effects: [s1, s2] });

		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "rest");
		setRestChoice(state, hero.id, 0, s1.id, { action: "reduce", amount: 2 });
		setRestChoice(state, hero.id, 0, s2.id, { action: "remove" });

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.statusReductions).toContainEqual({
			effect: s1,
			amount: 2,
		});
		expect(operations.statusDeletes).toContainEqual({ effect: s2 });
		// The recap files the rest under Period 1 with chip-ready lines.
		expect(stage(recap, "period1").heroes[0].activity).toBe("rest");
		expect(stageLines(recap, "period1")).toContainEqual({
			kind: "status-reduced",
			name: "tired",
			from: 3,
			to: 1,
		});
		expect(stageLines(recap, "period1")).toContainEqual({
			kind: "status-cleared",
			name: "bruised",
			tier: 2,
		});
	});

	it("clamps reduce amount to the status's currentTier", () => {
		const s1 = fakeEffect({
			name: "tired",
			type: "status_tag",
			system: { currentTier: 3 },
		});
		const hero = fakeActor({ effects: [s1] });
		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "rest");
		// Inject an inflated amount past the setter (simulates stale state).
		ensureHeroState(state, hero.id).activities[0].restChoices[s1.id] = {
			action: "reduce",
			amount: 99,
		};
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.statusReductions).toContainEqual({
			effect: s1,
			amount: 3,
		});
	});

	it("queues power-tag unscratch for selected scratched tags", () => {
		const fx = fakeEffect({
			name: "sharp eye",
			type: "power_tag",
			system: { isScratched: true },
		});
		const theme = fakeItem({ type: "theme", effects: [fx] });
		const hero = fakeActor({ items: [theme] });

		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "rest");
		setRestRecoverTag(state, hero.id, 0, fx.id, true);

		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.unscratches).toContainEqual({ effect: fx });
	});
});

describe("buildOperations — camp-mode reflect", () => {
	it("queues improve+1 on the chosen own theme", () => {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = { improve: { value: 1 } };
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };

		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, theme.id);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.improves).toContainEqual({
			theme,
			owner: hero,
			newValue: 2,
		});
		expect(operations.improvements).toEqual([]);
		expect(stageLines(recap, "period1")).toContainEqual(
			expect.objectContaining({ kind: "reflect", themeName: theme.name }),
		);
	});

	it("queues improve+1 on the fellowship theme via fellowship actor", () => {
		const fwTheme = fakeItem({ type: "theme", effects: [] });
		fwTheme.system = { isFellowship: true, improve: { value: 0 } };
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const hero = fakeActor();
		hero.system = { themes: [], fellowshipActor };

		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, fwTheme.id);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero], fellowshipActor }),
		);
		expect(operations.improves).toContainEqual({
			theme: fwTheme,
			owner: fellowshipActor,
			newValue: 1,
		});
		expect(stageLines(recap, "period1")).toContainEqual(
			expect.objectContaining({
				kind: "reflect",
				themeName: `${fellowshipActor.name}: ${fwTheme.name}`,
			}),
		);
	});

	it("two heroes both reflecting on the fellowship theme accumulate into one op", () => {
		const fwTheme = fakeItem({ type: "theme", effects: [] });
		fwTheme.system = { isFellowship: true, improve: { value: 1 } };
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const heroA = fakeActor();
		heroA.system = { themes: [], fellowshipActor };
		const heroB = fakeActor();
		heroB.system = { themes: [], fellowshipActor };

		const state = defaultCampingState();
		setActivity(state, heroA.id, 0, "reflect");
		setReflectTarget(state, heroA.id, 0, fwTheme.id);
		setActivity(state, heroB.id, 0, "reflect");
		setReflectTarget(state, heroB.id, 0, fwTheme.id);

		const { operations } = buildOperations(
			state,
			world({ heroes: [heroA, heroB], fellowshipActor }),
		);
		const fwImproves = operations.improves.filter((i) => i.theme === fwTheme);
		expect(fwImproves).toHaveLength(1);
		expect(fwImproves[0].newValue).toBe(3); // 1 baseline + 1 + 1
	});
});

describe("buildOperations — reflect Quest marks", () => {
	it("queues an abandon mark when reflectAbandonItemId is set", () => {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = questSystem();
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };

		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, hero.id, 0, "reflect");
		setReflectAbandon(state, hero.id, 0, theme.id);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.questMarks).toContainEqual({
			theme,
			owner: hero,
			track: "abandon",
			path: "system.quest.tracks.abandon.value",
			newValue: 1,
			sourceHero: hero,
		});
		expect(stageLines(recap, "period1")).toContainEqual(
			expect.objectContaining({
				kind: "reflect-quest-mark",
				track: "abandon",
				themeName: theme.name,
			}),
		);
	});

	it("queues a milestone mark when reflectMilestoneItemId is set", () => {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = questSystem({ milestone: 1 });
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };

		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, hero.id, 0, "reflect");
		setReflectMilestone(state, hero.id, 0, theme.id);

		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.questMarks).toContainEqual({
			theme,
			owner: hero,
			track: "milestone",
			path: "system.quest.tracks.milestone.value",
			newValue: 2,
			sourceHero: hero,
		});
	});

	it("Improve, Abandon, and Milestone can all be set in the same Reflect (different or same themes)", () => {
		const themeA = fakeItem({ type: "theme", effects: [] });
		themeA.system = questSystem();
		const themeB = fakeItem({ type: "theme", effects: [] });
		themeB.system = questSystem();
		const hero = fakeActor({ items: [themeA, themeB] });
		hero.system = {
			themes: [
				{ theme: themeA, tags: [] },
				{ theme: themeB, tags: [] },
			],
		};

		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, themeA.id);
		setReflectAbandon(state, hero.id, 0, themeB.id);
		setReflectMilestone(state, hero.id, 0, themeA.id);

		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.improvements).toContainEqual({
			theme: themeA,
			owner: hero,
			sourceHero: hero,
		});
		expect(operations.questMarks).toContainEqual({
			theme: themeB,
			owner: hero,
			track: "abandon",
			path: "system.quest.tracks.abandon.value",
			newValue: 1,
			sourceHero: hero,
		});
		expect(operations.questMarks).toContainEqual({
			theme: themeA,
			owner: hero,
			track: "milestone",
			path: "system.quest.tracks.milestone.value",
			newValue: 1,
			sourceHero: hero,
		});
	});

	it("two heroes both marking Abandon on the same fellowship theme stack into one update", () => {
		const fwTheme = fakeItem({ type: "theme", effects: [] });
		fwTheme.system = questSystem({ isFellowship: true });
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const heroA = fakeActor();
		heroA.system = { themes: [], fellowshipActor };
		const heroB = fakeActor();
		heroB.system = { themes: [], fellowshipActor };

		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, heroA.id, 0, "reflect");
		setReflectAbandon(state, heroA.id, 0, fwTheme.id);
		setActivity(state, heroB.id, 0, "reflect");
		setReflectAbandon(state, heroB.id, 0, fwTheme.id);

		const { operations } = buildOperations(
			state,
			world({ heroes: [heroA, heroB], fellowshipActor }),
		);
		const abandons = operations.questMarks.filter(
			(m) => m.track === "abandon" && m.theme === fwTheme,
		);
		expect(abandons).toHaveLength(1);
		expect(abandons[0].newValue).toBe(2);
	});

	it("accumulated marks clamp at the track max (3) — extras in the same pack-up are dropped", () => {
		// Baseline of 2; two heroes reflect on the same fellowship theme.
		// Without clamping, newValue would land at 4 and detectTrackCompletion
		// (exact-match at 3) would never fire.
		const fwTheme = fakeItem({ type: "theme", effects: [] });
		fwTheme.system = questSystem({ improve: 2, isFellowship: true });
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const heroA = fakeActor();
		heroA.system = { themes: [], fellowshipActor };
		const heroB = fakeActor();
		heroB.system = { themes: [], fellowshipActor };

		const state = defaultCampingState();
		setActivity(state, heroA.id, 0, "reflect");
		setReflectTarget(state, heroA.id, 0, fwTheme.id);
		setActivity(state, heroB.id, 0, "reflect");
		setReflectTarget(state, heroB.id, 0, fwTheme.id);

		const { operations } = buildOperations(
			state,
			world({ heroes: [heroA, heroB], fellowshipActor }),
		);
		const improves = operations.improves.filter((i) => i.theme === fwTheme);
		expect(improves).toHaveLength(1);
		expect(improves[0].newValue).toBe(3);
	});

	it("single-hero mark against a track already at max clamps at 3 (doesn't overflow)", () => {
		// Edge case: a previous camp's improvement chat card is unresolved
		// (improve.value sitting at 3). Bumping again must not silently
		// write 4.
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = questSystem({ improve: 3 });
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };

		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, theme.id);

		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.improves[0].newValue).toBe(3);
	});

	it("sojourn-mode Reflect with Quest marks still does +1 on the Quest tracks (sojourn only accelerates Improve)", () => {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = questSystem({ milestone: 2 });
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };

		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, theme.id);
		setReflectMilestone(state, hero.id, 0, theme.id);

		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.improvements).toHaveLength(1);
		// Quest mark stays +1, not boosted to track-completion.
		expect(operations.questMarks).toContainEqual({
			theme,
			owner: hero,
			track: "milestone",
			path: "system.quest.tracks.milestone.value",
			newValue: 3,
			sourceHero: hero,
		});
	});
});

describe("buildOperations — camp-mode Quest marks", () => {
	// Core Book p.181: Reflect is "also a good time to reflect on each theme's
	// Quest and mark Abandon or Milestone", for a camp and a sojourn alike. Only
	// the Improve reward differs between the two.
	it("a camp Reflect marks Milestone and Abandon alongside Improve", () => {
		const themeA = fakeItem({ type: "theme", effects: [] });
		themeA.system = questSystem({ improve: 1, milestone: 1 });
		const themeB = fakeItem({ type: "theme", effects: [] });
		themeB.system = questSystem({ abandon: 2 });
		const hero = fakeActor({ items: [themeA, themeB] });
		hero.system = {
			themes: [
				{ theme: themeA, tags: [] },
				{ theme: themeB, tags: [] },
			],
		};

		const state = defaultCampingState();
		setType(state, "camp");
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, themeA.id);
		setReflectMilestone(state, hero.id, 0, themeA.id);
		setReflectAbandon(state, hero.id, 0, themeB.id);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);

		expect(operations.improves).toContainEqual({
			theme: themeA,
			owner: hero,
			newValue: 2,
		});
		expect(operations.improvements).toEqual([]);
		expect(operations.questMarks).toContainEqual({
			theme: themeA,
			owner: hero,
			track: "milestone",
			path: "system.quest.tracks.milestone.value",
			newValue: 2,
			sourceHero: hero,
		});
		expect(operations.questMarks).toContainEqual({
			theme: themeB,
			owner: hero,
			track: "abandon",
			path: "system.quest.tracks.abandon.value",
			newValue: 3,
			sourceHero: hero,
		});
		expect(stageLines(recap, "period1")).toContainEqual(
			expect.objectContaining({
				kind: "reflect-quest-mark",
				track: "milestone",
				themeName: themeA.name,
			}),
		);
	});

	it("a camp Reflect with only a Quest mark still marks it", () => {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = questSystem();
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };

		const state = defaultCampingState();
		setType(state, "camp");
		setActivity(state, hero.id, 0, "reflect");
		setReflectAbandon(state, hero.id, 0, theme.id);

		const { operations } = buildOperations(state, world({ heroes: [hero] }));

		expect(operations.improves).toEqual([]);
		expect(operations.questMarks).toHaveLength(1);
		expect(operations.questMarks[0]).toMatchObject({
			track: "abandon",
			newValue: 1,
		});
	});
});

describe("applyOperations — reflect Quest marks", () => {
	beforeEach(() => {
		vi.spyOn(Sockets, "dispatch").mockImplementation(() => {});
		Hooks.callAll.mockClear();
	});

	function reflectMark(setMark, system, type = "sojourn") {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = system;
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };
		const state = defaultCampingState();
		setType(state, type);
		setActivity(state, hero.id, 0, "reflect");
		setMark(state, hero.id, 0, theme.id);
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		return { theme, hero, operations };
	}

	it("writes a Milestone mark to the theme's quest track, not a top-level path", async () => {
		const { theme, operations } = reflectMark(
			setReflectMilestone,
			questSystem({ milestone: 1 }),
		);
		await applyOperations(operations);

		expect(theme.update).toHaveBeenCalledTimes(1);
		expect(theme.update).toHaveBeenCalledWith({
			"system.quest.tracks.milestone.value": 2,
		});
		expect(Hooks.callAll).not.toHaveBeenCalled();
	});

	it("writes an Abandon mark to the theme's quest track", async () => {
		const { theme, operations } = reflectMark(
			setReflectAbandon,
			questSystem({ abandon: 0 }),
		);
		await applyOperations(operations);

		expect(theme.update).toHaveBeenCalledWith({
			"system.quest.tracks.abandon.value": 1,
		});
	});

	it("the third Milestone mark fires the track-complete hook", async () => {
		const { theme, hero, operations } = reflectMark(
			setReflectMilestone,
			questSystem({ milestone: 2 }),
		);
		await applyOperations(operations);

		expect(theme.update).toHaveBeenCalledWith({
			"system.quest.tracks.milestone.value": 3,
		});
		expect(Hooks.callAll).toHaveBeenCalledWith(
			"litm.trackCompleted",
			expect.objectContaining({
				actor: hero,
				trackInfo: expect.objectContaining({
					type: "milestone",
					themeId: theme.id,
				}),
			}),
		);
	});

	it("the third Abandon mark fires the track-complete hook", async () => {
		const { theme, operations } = reflectMark(
			setReflectAbandon,
			questSystem({ abandon: 2 }),
		);
		await applyOperations(operations);

		expect(Hooks.callAll).toHaveBeenCalledWith(
			"litm.trackCompleted",
			expect.objectContaining({
				trackInfo: expect.objectContaining({
					type: "abandon",
					themeId: theme.id,
				}),
			}),
		);
	});
});

describe("buildOperations — sojourn-mode reflect", () => {
	it("queues an improvement (not an improve tick) on the chosen own theme", () => {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = { improve: { value: 0 } };
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };

		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, theme.id);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.improves).toEqual([]);
		expect(operations.improvements).toContainEqual({
			theme,
			owner: hero,
			sourceHero: hero,
		});
		expect(stageLines(recap, "period1")).toContainEqual(
			expect.objectContaining({
				kind: "reflect-improvement",
				themeName: theme.name,
			}),
		);
	});

	it("two heroes sojourn-reflecting on the fellowship theme produce TWO improvements (no accumulator)", () => {
		const fwTheme = fakeItem({ type: "theme", effects: [] });
		fwTheme.system = { isFellowship: true, improve: { value: 0 } };
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const heroA = fakeActor();
		heroA.system = { themes: [], fellowshipActor };
		const heroB = fakeActor();
		heroB.system = { themes: [], fellowshipActor };

		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, heroA.id, 0, "reflect");
		setReflectTarget(state, heroA.id, 0, fwTheme.id);
		setActivity(state, heroB.id, 0, "reflect");
		setReflectTarget(state, heroB.id, 0, fwTheme.id);

		const { operations } = buildOperations(
			state,
			world({ heroes: [heroA, heroB], fellowshipActor }),
		);
		expect(operations.improvements).toHaveLength(2);
		expect(operations.improves).toEqual([]);
	});
});

describe("buildOperations — Fellowship Quality Time (exclusive choice)", () => {
	it("does NOT auto-unscratch relationship tags when no quality-time action is selected", () => {
		const rel = fakeEffect({
			name: "rival",
			type: "relationship_tag",
			system: { isScratched: true },
		});
		const hero = fakeActor({ effects: [rel] });

		const state = defaultCampingState();
		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.unscratches).not.toContainEqual({ effect: rel });
		// No quality-time action → no Quality Time stage at all.
		expect(stage(recap, "qualityTime")).toBeUndefined();
	});

	it("recoverFellowship: unscratches the chosen scratched fellowship_tag", () => {
		const fsTag = fakeEffect({
			name: "we never give up",
			type: "fellowship_tag",
			system: { isScratched: true },
		});
		// Fellowship tags live on the Fellowship actor's theme, never on a hero.
		const fwTheme = fakeItem({ type: "theme", effects: [fsTag] });
		fwTheme.system = { isFellowship: true };
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const hero = fakeActor();
		hero.system = { fellowshipActor };

		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "recoverFellowship");
		setQualityTime(state, hero.id, "fellowshipTagId", fsTag.id);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero], fellowshipActor }),
		);
		expect(operations.unscratches).toContainEqual({ effect: fsTag });
		expect(stageLines(recap, "qualityTime")).toContainEqual(
			expect.objectContaining({ kind: "fellowship-tag-recovered" }),
		);
	});

	it("recoverFellowship: falls back to the world's Fellowship when the hero has no link", () => {
		const fsTag = fakeEffect({
			name: "we never give up",
			type: "fellowship_tag",
			system: { isScratched: true },
		});
		const fwTheme = fakeItem({ type: "theme", effects: [fsTag] });
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const hero = fakeActor();
		hero.system = {};

		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "recoverFellowship");
		setQualityTime(state, hero.id, "fellowshipTagId", fsTag.id);

		const { operations } = buildOperations(
			state,
			world({ heroes: [hero], fellowshipActor }),
		);
		expect(operations.unscratches).toContainEqual({ effect: fsTag });
	});

	it("recoverFellowship: ignores a fellowship_tag that is not on the Fellowship", () => {
		const stray = fakeEffect({
			name: "stray",
			type: "fellowship_tag",
			system: { isScratched: true },
		});
		const theme = fakeItem({ type: "theme", effects: [stray] });
		const hero = fakeActor({ items: [theme] });
		hero.system = { fellowshipActor: fakeActor({ type: "fellowship" }) };

		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "recoverFellowship");
		setQualityTime(state, hero.id, "fellowshipTagId", stray.id);

		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.unscratches).toEqual([]);
	});

	it("recoverFellowship: silently drops a stale fellowshipTagId that doesn't match anything", () => {
		const hero = fakeActor();
		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "recoverFellowship");
		setQualityTime(state, hero.id, "fellowshipTagId", "ghost-id");
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.unscratches).toEqual([]);
	});

	it("recoverFellowship: does not target a non-scratched fellowship_tag", () => {
		const fsTag = fakeEffect({
			name: "we endure",
			type: "fellowship_tag",
			system: { isScratched: false },
		});
		const fwTheme = fakeItem({ type: "theme", effects: [fsTag] });
		fwTheme.system = { isFellowship: true };
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		const hero = fakeActor();
		hero.system = { fellowshipActor };

		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "recoverFellowship");
		setQualityTime(state, hero.id, "fellowshipTagId", fsTag.id);
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.unscratches).toEqual([]);
	});

	it("rephraseRelationship without a rename: unscratches and reports as 'renewed'", () => {
		const rel = fakeEffect({
			name: "rival",
			type: "relationship_tag",
			system: { isScratched: true },
		});
		const hero = fakeActor({ effects: [rel] });

		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "rephraseRelationship");
		setQualityTime(state, hero.id, "relationshipEffectId", rel.id);

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.unscratches).toContainEqual({ effect: rel });
		expect(operations.renames).toEqual([]);
		expect(stageLines(recap, "qualityTime")).toContainEqual(
			expect.objectContaining({ kind: "relationship-renewed" }),
		);
	});

	it("rephraseRelationship with a new name: unscratches AND renames", () => {
		const rel = fakeEffect({
			name: "rival",
			type: "relationship_tag",
			system: { isScratched: true },
		});
		const hero = fakeActor({ effects: [rel] });

		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "rephraseRelationship");
		setQualityTime(state, hero.id, "relationshipEffectId", rel.id);
		setQualityTime(state, hero.id, "relationshipRephrase", "uneasy allies");

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.unscratches).toContainEqual({ effect: rel });
		expect(operations.renames).toContainEqual({
			effect: rel,
			newName: "uneasy allies",
		});
		expect(stageLines(recap, "qualityTime")).toContainEqual(
			expect.objectContaining({
				kind: "relationship-rephrased",
				from: "rival",
				to: "uneasy allies",
			}),
		);
	});

	it("rephraseRelationship works on a non-scratched relationship tag (renew + reframe)", () => {
		const rel = fakeEffect({
			name: "rival",
			type: "relationship_tag",
			system: { isScratched: false },
		});
		const hero = fakeActor({ effects: [rel] });

		const state = defaultCampingState();
		setQualityTime(state, hero.id, "action", "rephraseRelationship");
		setQualityTime(state, hero.id, "relationshipEffectId", rel.id);
		setQualityTime(state, hero.id, "relationshipRephrase", "uneasy allies");

		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.unscratches).toEqual([{ effect: rel }]);
		expect(operations.renames).toEqual([
			{ effect: rel, newName: "uneasy allies" },
		]);
	});

	it("newRelationship: forges a relationship toward a fellowship hero with no existing one", () => {
		const heroA = fakeActor({ name: "Alice" });
		const heroB = fakeActor({ name: "Bob" });
		const state = defaultCampingState();
		setQualityTime(state, heroA.id, "action", "newRelationship");
		setQualityTime(state, heroA.id, "newRelationshipTargetId", heroB.id);
		setQualityTime(state, heroA.id, "newRelationshipName", "comrades");

		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [heroA, heroB] }),
		);
		expect(operations.relationshipCreations).toContainEqual({
			heroActor: heroA,
			targetId: heroB.id,
			name: "comrades",
		});
		expect(stageLines(recap, "qualityTime")).toContainEqual(
			expect.objectContaining({
				kind: "relationship-created",
				name: "comrades",
				partnerName: "Bob",
			}),
		);
	});

	it("newRelationship: does not create a duplicate if the relationship already exists", () => {
		const heroA = fakeActor({ name: "Alice" });
		const heroB = fakeActor({ name: "Bob" });
		const rel = fakeEffect({
			name: "rival",
			type: "relationship_tag",
			system: { targetId: heroB.id, isScratched: false },
		});
		heroA.effects.push(rel);
		rel.parent = heroA;

		const state = defaultCampingState();
		setQualityTime(state, heroA.id, "action", "newRelationship");
		setQualityTime(state, heroA.id, "newRelationshipTargetId", heroB.id);
		setQualityTime(state, heroA.id, "newRelationshipName", "comrades");

		const { operations } = buildOperations(
			state,
			world({ heroes: [heroA, heroB] }),
		);
		expect(operations.relationshipCreations).toEqual([]);
	});

	it("newRelationship: ignores targets that aren't fellowship heroes", () => {
		const heroA = fakeActor({ name: "Alice" });
		const state = defaultCampingState();
		setQualityTime(state, heroA.id, "action", "newRelationship");
		setQualityTime(state, heroA.id, "newRelationshipTargetId", "stranger-id");
		setQualityTime(state, heroA.id, "newRelationshipName", "comrades");

		const { operations } = buildOperations(state, world({ heroes: [heroA] }));
		expect(operations.relationshipCreations).toEqual([]);
	});

	it("newRelationship requires both a target and a non-empty name", () => {
		const heroA = fakeActor({ name: "Alice" });
		const heroB = fakeActor({ name: "Bob" });
		const state = defaultCampingState();
		setQualityTime(state, heroA.id, "action", "newRelationship");
		setQualityTime(state, heroA.id, "newRelationshipTargetId", heroB.id);
		// name not set
		const { operations } = buildOperations(
			state,
			world({ heroes: [heroA, heroB] }),
		);
		expect(operations.relationshipCreations).toEqual([]);
	});
});

describe("buildOperations — fellowship_tag is NOT recoverable via Rest", () => {
	// Fellowship tags are shared resources; the Quality Time choice is their
	// only refresh path. The Rest activity's recovery list is power_tag only
	// — buildRestOps filters by type so a stale id from a buggy client
	// can't unilaterally restore a shared fellowship resource.
	it("Rest recover-tag silently drops fellowship_tag ids", () => {
		const tag = fakeEffect({
			name: "we never give up",
			type: "fellowship_tag",
			system: { isScratched: true },
		});
		const fellowshipTheme = fakeItem({ type: "theme", effects: [tag] });
		fellowshipTheme.system = { isFellowship: true };
		const hero = fakeActor({ items: [fellowshipTheme] });

		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "rest");
		setRestRecoverTag(state, hero.id, 0, tag.id, true);
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.unscratches).toEqual([]);
	});
});

describe("applyOperations — recovering a fellowship tag", () => {
	// Pack Up applies on the GM's client (camping-scene's #onPackUp is
	// GM-only), who may update any embedded document; the write still goes
	// through the effect's own parent so it lands on the Fellowship's theme.
	function fellowshipWithScratchedTag() {
		const fsTag = fakeEffect({
			name: "we never give up",
			type: "fellowship_tag",
			system: { isScratched: true },
		});
		const fwTheme = fakeItem({ type: "theme", effects: [fsTag] });
		const fellowshipActor = fakeActor({ type: "fellowship", items: [fwTheme] });
		return { fsTag, fwTheme, fellowshipActor };
	}

	function pickFellowshipTag(state, hero, fsTag) {
		setQualityTime(state, hero.id, "action", "recoverFellowship");
		setQualityTime(state, hero.id, "fellowshipTagId", fsTag.id);
	}

	beforeEach(() => {
		vi.spyOn(Sockets, "dispatch").mockImplementation(() => {});
	});

	it("unscratches the tag through its parent theme, not the hero", async () => {
		const { fsTag, fwTheme, fellowshipActor } = fellowshipWithScratchedTag();
		const hero = fakeActor();
		hero.system = { fellowshipActor };
		const state = defaultCampingState();
		pickFellowshipTag(state, hero, fsTag);

		const { operations } = buildOperations(
			state,
			world({ heroes: [hero], fellowshipActor }),
		);
		await applyOperations(operations);

		expect(fwTheme.updateEmbeddedDocuments).toHaveBeenCalledTimes(1);
		expect(fwTheme.updateEmbeddedDocuments).toHaveBeenCalledWith(
			"ActiveEffect",
			[{ _id: fsTag.id, "system.isScratched": false }],
		);
		expect(hero.updateEmbeddedDocuments).not.toHaveBeenCalled();
	});

	it("writes once when two heroes pick the same tag", async () => {
		const { fsTag, fwTheme, fellowshipActor } = fellowshipWithScratchedTag();
		const heroA = fakeActor();
		const heroB = fakeActor();
		heroA.system = { fellowshipActor };
		heroB.system = { fellowshipActor };
		const state = defaultCampingState();
		pickFellowshipTag(state, heroA, fsTag);
		pickFellowshipTag(state, heroB, fsTag);

		const { operations } = buildOperations(
			state,
			world({ heroes: [heroA, heroB], fellowshipActor }),
		);
		await applyOperations(operations);

		expect(fwTheme.updateEmbeddedDocuments).toHaveBeenCalledTimes(1);
		expect(fwTheme.updateEmbeddedDocuments).toHaveBeenCalledWith(
			"ActiveEffect",
			[{ _id: fsTag.id, "system.isScratched": false }],
		);
	});
});

describe("parseCampsiteEntries", () => {
	it("parses [tag] syntax → story_tag entries", () => {
		const entries = parseCampsiteEntries("[warm fire] [dry roof]");
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ name: "warm fire", type: "story_tag" });
		expect(entries[1]).toMatchObject({ name: "dry roof", type: "story_tag" });
	});

	it("parses [name-N] syntax → status_tag entries with the tier set", () => {
		const entries = parseCampsiteEntries("[rainy-2] [annoying gnats]");
		const status = entries.find((e) => e.type === "status_tag");
		expect(status).toBeDefined();
		expect(status.name).toBe("rainy");
		expect(status.system.tiers).toEqual([
			false,
			true,
			false,
			false,
			false,
			false,
		]);
	});

	it("parses [name!] syntax → single-use story_tag", () => {
		const entries = parseCampsiteEntries("[lucky charm!]");
		expect(entries[0]).toMatchObject({
			name: "lucky charm",
			type: "story_tag",
			system: { isSingleUse: true },
		});
	});

	it("returns [] on empty / null / non-string input", () => {
		expect(parseCampsiteEntries("")).toEqual([]);
		expect(parseCampsiteEntries(null)).toEqual([]);
		expect(parseCampsiteEntries(undefined)).toEqual([]);
		expect(parseCampsiteEntries(42)).toEqual([]);
	});
});

describe("buildOperations — place of stay", () => {
	it("echoes campsite entries on the recap (creation happens at Begin Camp, not here)", () => {
		const state = defaultCampingState();
		state.placeOfStay.name = "Old shepherd's hut";
		state.placeOfStay.campsiteTags = "[warm fire] [rainy-2]";

		const { recap } = buildOperations(state, world({}));
		expect(recap.placeOfStay.name).toBe("Old shepherd's hut");
		expect(recap.placeOfStay.campsiteTags).toEqual([
			{ name: "warm fire", isStatus: false, tier: 0, isSingleUse: false },
			{ name: "rainy", isStatus: true, tier: 2, isSingleUse: false },
		]);
	});

	it("does NOT queue scene-tag expiry at Pack Up (expiry happens at Begin Camp now)", () => {
		const sceneFx = fakeEffect({ name: "spies everywhere", type: "story_tag" });
		const state = defaultCampingState();
		// Even if the flag still held expiry ids (it shouldn't after Begin
		// Camp clears it), the apply layer must not enqueue duplicate deletes.
		state.placeOfStay.sceneTagsToExpire = [sceneFx.id];

		const { operations } = buildOperations(
			state,
			world({ sceneEffects: [sceneFx] }),
		);
		// Nothing in the plan may name the scene effect: no delete, no write.
		expect(JSON.stringify(operations)).not.toContain(sceneFx.id);
	});

	it("does not throw on empty / null campsiteTags", () => {
		const state = defaultCampingState();
		state.placeOfStay.campsiteTags = null;
		expect(() => buildOperations(state, world({}))).not.toThrow();
		state.placeOfStay.campsiteTags = "";
		expect(() => buildOperations(state, world({}))).not.toThrow();
	});

	it("surfaces resolved threat vignettes on the recap (no ops generated)", () => {
		const state = defaultCampingState();
		addThreatVignette(state, "vignette-1");

		const threatItems = [
			{
				id: "vignette-1",
				name: "Gathering clouds",
				threat: "A storm is brewing on the horizon.",
				consequences: ["Heroes wake [drenched-2]"],
				isConsequenceOnly: false,
			},
		];
		const { recap } = buildOperations(state, world({ threatItems }));
		expect(recap.placeOfStay.threats).toEqual([
			{
				id: "vignette-1",
				name: "Gathering clouds",
				threat: "A storm is brewing on the horizon.",
				consequences: ["Heroes wake [drenched-2]"],
				isConsequenceOnly: false,
			},
		]);
	});

	it("no threats → empty recap list", () => {
		const state = defaultCampingState();
		const { recap } = buildOperations(state, world({}));
		expect(recap.placeOfStay.threats).toEqual([]);
	});
});

// Core Book p.192: a replaced theme takes a power tag for an Improve mark,
// in camp as anywhere else.
describe("applyOperations — a nascent theme in camp", () => {
	beforeEach(() => {
		vi.spyOn(Sockets, "dispatch").mockImplementation(() => {});
		Hooks.callAll.mockClear();
	});

	function nascentTheme() {
		const theme = fakeItem({ type: "theme", effects: [] });
		theme.system = {
			improve: { value: 0 },
			nascentPending: 0,
			nascentTagsToOwe: 2,
		};
		const hero = fakeActor({ items: [theme] });
		hero.system = { themes: [{ theme, tags: [] }] };
		return { theme, hero };
	}

	it("owes a power tag for a camp-mode Improve mark", async () => {
		const { theme, hero } = nascentTheme();
		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, theme.id);
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		await applyOperations(operations);

		expect(theme.update).toHaveBeenCalledWith({ "system.nascentPending": 1 });
		expect(theme.update).not.toHaveBeenCalledWith(
			expect.objectContaining({ "system.improve.value": expect.anything() }),
		);
	});

	it("owes a power tag for a sojourn improvement instead of filling Improve", async () => {
		const { theme, hero } = nascentTheme();
		const state = defaultCampingState();
		setType(state, "sojourn");
		setActivity(state, hero.id, 0, "reflect");
		setReflectTarget(state, hero.id, 0, theme.id);
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.improvements).toHaveLength(1);
		await applyOperations(operations);

		expect(theme.update).toHaveBeenCalledWith({ "system.nascentPending": 1 });
		expect(theme.update).not.toHaveBeenCalledWith({
			"system.improve.value": 3,
		});
	});
});

// Rules: a period's results carry into the next period, so the camp applies
// each period's Rest as it moves past it. Reflect waits for Pack Up, so
// Cancel can put back everything the camp changed on the way.
describe("buildOperations — applying a period's Rest as the camp moves on", () => {
	function restingHero() {
		const status = fakeEffect({
			name: "tired",
			type: "status_tag",
			system: { currentTier: 2 },
		});
		const theme = fakeItem({ type: "theme" });
		theme.system = questSystem({ improve: 0 });
		const hero = fakeActor({ effects: [status] });
		hero.system = { themes: [{ theme }] };
		const state = defaultCampingState();
		setActivity(state, hero.id, 0, "rest");
		setRestChoice(state, hero.id, 0, status.id, { action: "remove" });
		setActivity(state, hero.id, 1, "reflect");
		setReflectTarget(state, hero.id, 1, theme.id);
		return { hero, status, state };
	}

	it("builds only the Rest of the named periods", () => {
		const { hero, status, state } = restingHero();
		setBackpackKept(state, hero.id, "x", true);
		const { operations, stageMap } = buildOperations(
			state,
			world({ heroes: [hero] }),
			{ restPeriods: [0, 1] },
		);
		expect(operations.statusDeletes).toEqual([{ effect: status }]);
		expect(operations.improves).toEqual([]);
		expect(stageMap.period1.heroes[0].lines).toEqual([
			{ kind: "status-cleared", name: "tired", tier: 2 },
		]);
		expect(stageMap.period2.heroes).toEqual([]);
		expect(stageMap.packUp.heroes).toEqual([]);
	});

	it("skips an applied Rest at Pack Up, keeps its stored recap, still builds Reflect", () => {
		const { hero, state } = restingHero();
		const stored = { id: hero.id, name: "Hero", activity: "rest", lines: [] };
		state.appliedPeriods = [0, 1];
		state.appliedRecap = { period1: [stored] };
		const { operations, recap } = buildOperations(
			state,
			world({ heroes: [hero] }),
		);
		expect(operations.statusDeletes).toEqual([]);
		expect(operations.improves).toHaveLength(1);
		expect(stage(recap, "period1").heroes).toEqual([stored]);
		expect(stageLines(recap, "period2")[0]).toMatchObject({ kind: "reflect" });
	});

	it("builds at Pack Up the Rest of a Hero who joined after it was applied", () => {
		const { hero, status, state } = restingHero();
		state.appliedPeriods = [0];
		state.appliedRecap = { period1: [] };
		const { operations } = buildOperations(state, world({ heroes: [hero] }));
		expect(operations.statusDeletes).toEqual([{ effect: status }]);
	});
});

describe("snapshotRest / undoRest — Cancel puts a taken Rest back", () => {
	const doc = (id, tiers, parent) => ({
		id,
		name: id,
		uuid: `Effect.${id}`,
		parent,
		system: {
			tiers,
			isScratched: false,
			calculateReduction: (n) =>
				tiers.map((t, i) => (i >= tiers.length - n ? false : t)),
		},
		toObject() {
			return { _id: id, name: id, system: { tiers: [...tiers] } };
		},
		update: vi.fn(async () => {}),
	});

	it("restores a reduced status, recreates a removed one, re-scratches a recovered tag", async () => {
		const parent = {
			uuid: "Actor.h",
			effects: new Map(),
			createEmbeddedDocuments: vi.fn(async () => []),
		};
		const reduced = doc("reduced", [true, true, true], parent);
		const removed = doc("removed", [true, false], parent);
		const tag = {
			uuid: "Effect.tag",
			name: "tag",
			system: { isScratched: true },
		};
		const undo = snapshotRest({
			statusReductions: [{ effect: reduced, amount: 1 }],
			statusDeletes: [{ effect: removed }],
			unscratches: [{ effect: tag }],
		});
		// Rest happened: reduced lost a tier, removed is gone, the tag recovered.
		const after = {
			...reduced,
			system: { tiers: [true, true, false] },
			update: vi.fn(async () => {}),
		};
		parent.effects.set("reduced", after);
		const liveTag = {
			system: { isScratched: false },
			update: vi.fn(async () => {}),
		};
		foundry.utils.fromUuid.mockImplementation(async (uuid) =>
			uuid === "Actor.h" ? parent : uuid === "Effect.tag" ? liveTag : null,
		);

		const skipped = await undoRest(undo);

		expect(skipped).toEqual([]);
		expect(after.update).toHaveBeenCalledWith({
			"system.tiers": [true, true, true],
		});
		expect(parent.createEmbeddedDocuments).toHaveBeenCalledWith(
			"ActiveEffect",
			[{ _id: "removed", name: "removed", system: { tiers: [true, false] } }],
			{ keepId: true },
		);
		expect(liveTag.update).toHaveBeenCalledWith({ "system.isScratched": true });
		foundry.utils.fromUuid.mockReset();
	});

	it("passes over a status the Rest never got to change", async () => {
		const parent = {
			uuid: "Actor.h",
			effects: new Map(),
			createEmbeddedDocuments: vi.fn(),
		};
		const status = doc("untouched", [true, true], parent);
		const undo = snapshotRest({
			statusReductions: [{ effect: status, amount: 1 }],
			statusDeletes: [],
			unscratches: [],
		});
		parent.effects.set("untouched", status);
		foundry.utils.fromUuid.mockImplementation(async () => parent);

		expect(await undoRest(undo)).toEqual([]);
		expect(status.update).not.toHaveBeenCalled();
		foundry.utils.fromUuid.mockReset();
	});

	it("leaves a status that changed again after the Rest, and names it", async () => {
		const parent = {
			uuid: "Actor.h",
			effects: new Map(),
			createEmbeddedDocuments: vi.fn(),
		};
		const reduced = doc("worn", [true, true], parent);
		const undo = snapshotRest({
			statusReductions: [{ effect: reduced, amount: 1 }],
			statusDeletes: [],
			unscratches: [],
		});
		const changed = { system: { tiers: [true, true, true] }, update: vi.fn() };
		parent.effects.set("worn", changed);
		foundry.utils.fromUuid.mockImplementation(async () => parent);

		expect(await undoRest(undo)).toEqual(["worn"]);
		expect(changed.update).not.toHaveBeenCalled();
		foundry.utils.fromUuid.mockReset();
	});

	it("does not bring back a removed status whose name was given again since", async () => {
		const parent = {
			uuid: "Actor.h",
			effects: new Map(),
			createEmbeddedDocuments: vi.fn(),
		};
		const removed = doc("Exhausted", [true, true], parent);
		const undo = snapshotRest({
			statusReductions: [],
			statusDeletes: [{ effect: removed }],
			unscratches: [],
		});
		// A camp action gave the status again: same name, new id.
		parent.effects.set("new", { type: "status_tag", name: "exhausted" });
		foundry.utils.fromUuid.mockImplementation(async () => parent);

		expect(await undoRest(undo)).toEqual(["Exhausted"]);
		expect(parent.createEmbeddedDocuments).not.toHaveBeenCalled();
		foundry.utils.fromUuid.mockReset();
	});
});

describe("undoRest — what a camp action changed", () => {
	afterEach(() => {
		foundry.utils.fromUuid.mockReset();
	});

	const tag = (isScratched, name) => ({
		name,
		system: { isScratched },
		update: vi.fn(async () => {}),
		delete: vi.fn(async () => {}),
	});

	it("un-scratches a burned tag, deletes a made one, takes back the Improve mark", async () => {
		const burned = tag(true);
		const made = tag(false, "Potion");
		const theme = {
			system: { improve: { value: 2 } },
			update: vi.fn(async () => {}),
		};
		const docs = { burned, made, theme };
		foundry.utils.fromUuid.mockImplementation(
			async (uuid) => docs[uuid] ?? null,
		);

		const skipped = await undoRest([
			{ kind: "scratch", uuid: "burned", name: "Bow" },
			{ kind: "create", uuid: "made", name: "Potion" },
			{ kind: "improve", themeUuid: "theme", before: 1, name: "Hunter" },
			{ kind: "kept", name: "Wounded" },
		]);

		expect(burned.update).toHaveBeenCalledWith({ "system.isScratched": false });
		expect(made.delete).toHaveBeenCalled();
		expect(theme.update).toHaveBeenCalledWith({ "system.improve.value": 1 });
		expect(skipped).toEqual(["Wounded"]);
	});

	it("leaves a tag recovered since, and names an Improve track that moved on", async () => {
		const recovered = tag(false);
		const theme = {
			name: "Hunter",
			system: { improve: { value: 0 } },
			update: vi.fn(async () => {}),
		};
		foundry.utils.fromUuid.mockImplementation(async (uuid) =>
			uuid === "t" ? recovered : uuid === "theme" ? theme : null,
		);

		const skipped = await undoRest([
			{ kind: "scratch", uuid: "t", name: "Bow" },
			{ kind: "improve", themeUuid: "theme", before: 2, name: "Hunter" },
			{ kind: "create", uuid: "gone", name: "Potion" },
		]);

		expect(recovered.update).not.toHaveBeenCalled();
		expect(theme.update).not.toHaveBeenCalled();
		expect(skipped).toEqual(["Hunter"]);
	});
});

describe("undoRest — one entry at a time", () => {
	afterEach(() => {
		foundry.utils.fromUuid.mockReset();
	});

	it("keeps a made tag renamed since, and names it", async () => {
		const made = { name: "Fine Potion", delete: vi.fn(async () => {}) };
		foundry.utils.fromUuid.mockImplementation(async () => made);

		const skipped = await undoRest([
			{ kind: "create", uuid: "m", name: "Potion" },
		]);

		expect(made.delete).not.toHaveBeenCalled();
		expect(skipped).toEqual(["Potion"]);
	});

	it("puts back the other entries when one throws, and names the one that failed", async () => {
		const burned = {
			system: { isScratched: true },
			update: vi.fn(async () => {}),
		};
		const broken = {
			system: { isScratched: true },
			update: vi.fn(async () => {
				throw new Error("parent deleted");
			}),
		};
		foundry.utils.fromUuid.mockImplementation(async (uuid) =>
			uuid === "burned" ? burned : broken,
		);

		const skipped = await undoRest([
			{ kind: "scratch", uuid: "burned", name: "Bow" },
			{ kind: "scratch", uuid: "broken", name: "Rope" },
		]);

		expect(burned.update).toHaveBeenCalledWith({ "system.isScratched": false });
		expect(skipped).toEqual(["Rope"]);
	});
});

describe("undoRest — Improve marks", () => {
	afterEach(() => foundry.utils.fromUuid.mockReset());

	it("takes back several marks at once, and says nothing for a mark never written", async () => {
		const two = {
			system: { improve: { value: 2 } },
			update: vi.fn(async () => {}),
		};
		const none = {
			system: { improve: { value: 1 } },
			update: vi.fn(async () => {}),
		};
		foundry.utils.fromUuid.mockImplementation(
			async (uuid) => ({ two, none })[uuid],
		);

		const skipped = await undoRest([
			{ kind: "improve", themeUuid: "two", before: 0, marks: 2, name: "Two" },
			{ kind: "improve", themeUuid: "none", before: 1, name: "None" },
		]);

		expect(two.update).toHaveBeenCalledWith({ "system.improve.value": 0 });
		expect(none.update).not.toHaveBeenCalled();
		expect(skipped).toEqual([]);
	});
});

// PR #243 review: the Rest snapshot put a hidden status's name and data in the
// scene flag, which every player reads.
describe("a hidden status's Rest undo stays off the scene flag", () => {
	const hiddenEntry = {
		kind: "status",
		parentUuid: "Actor.h",
		id: "s1",
		name: "cursed",
		source: { name: "cursed", system: { isHidden: true, tiers: [0, 1] } },
		after: null,
	};
	const shownEntry = {
		kind: "status",
		parentUuid: "Actor.h",
		id: "s2",
		name: "tired",
		source: { name: "tired", system: { isHidden: false, tiers: [1] } },
		after: null,
	};

	beforeEach(() => {
		const store = new Map();
		vi.stubGlobal("localStorage", {
			getItem: (k) => store.get(k) ?? null,
			setItem: (k, v) => store.set(k, v),
			removeItem: (k) => store.delete(k),
		});
		game.i18n.localize = vi.fn((k) => k);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		foundry.utils.fromUuid.mockReset();
	});

	it("leaves only an opaque placeholder for the hidden one", () => {
		const { visible, hidden } = splitHiddenUndo([hiddenEntry, shownEntry]);

		expect(visible).toEqual([
			{ kind: "status", hidden: true, key: "Actor.h.s1" },
			shownEntry,
		]);
		expect(JSON.stringify(visible)).not.toContain("cursed");
		expect(hidden).toEqual([hiddenEntry]);
	});

	it("restores the hidden status on Cancel from the applying GM's store", async () => {
		const { visible, hidden } = splitHiddenUndo([hiddenEntry]);
		storeHiddenUndo("camp-1", hidden);
		const parent = {
			effects: { get: () => null, values: () => [] },
			createEmbeddedDocuments: vi.fn(async () => {}),
		};
		foundry.utils.fromUuid.mockImplementation(async () => parent);

		const skipped = await undoRest(visible, readHiddenUndo("camp-1"));

		expect(parent.createEmbeddedDocuments).toHaveBeenCalledWith(
			"ActiveEffect",
			[hiddenEntry.source],
			{ keepId: true },
		);
		expect(skipped).toEqual([]);
		clearHiddenUndo("camp-1");
		expect(readHiddenUndo("camp-1")).toEqual({});
	});

	it("names it generically when this browser holds no entry for it", async () => {
		const { visible } = splitHiddenUndo([hiddenEntry]);

		const skipped = await undoRest(visible, {});

		expect(skipped).toEqual(["LITM.Ui.camping_hidden_status"]);
	});
});
