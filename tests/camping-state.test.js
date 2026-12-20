import { describe, expect, it } from "vitest";
import {
	addThreatVignette,
	adjacentStep,
	adjustRestChoice,
	defaultCampingState,
	defaultHeroState,
	defaultQualityTime,
	ensureHeroState,
	isLockedByPeriod,
	isLockedByReady,
	periodsToApply,
	removeThreatVignette,
	SETTERS,
	setActiveStep,
	setActivity,
	setActivityDetail,
	setBackpackKept,
	setCampsiteTags,
	setPhase,
	setPlaceOfStayName,
	setQualityTime,
	setReflectAbandon,
	setReflectMilestone,
	setReflectTarget,
	setRestChoice,
	setRestRecoverTag,
	setSceneTagExpiry,
	setSojournDuration,
	setThirdPeriod,
	setType,
	stepOrder,
	unfinishedRestHeroIds,
} from "../modules/apps/camping/camping-state.js";

describe("defaultCampingState", () => {
	it("starts as a camp, sojourn duration defaults to days, empty hero map", () => {
		const s = defaultCampingState();
		expect(s.type).toBe("camp");
		expect(s.sojournDuration).toBe("days");
		expect(s.heroStates).toEqual({});
		expect(s.placeOfStay).toEqual({
			name: "",
			campsiteTags: "",
			threats: [],
			sceneTagsToExpire: [],
			createdCampsiteEffectIds: [],
		});
	});

	it("starts in the setup phase (GM-private prep)", () => {
		const s = defaultCampingState();
		expect(s.phase).toBe("setup");
	});

	it("starts the wizard on period1 even before active phase", () => {
		const s = defaultCampingState();
		expect(s.activeStep).toBe("period1");
	});
});

describe("defaultHeroState", () => {
	it("has three activity slots and an empty qualityTime slot", () => {
		const h = defaultHeroState();
		expect(h.activities).toHaveLength(3);
		expect(h.activities[0]).toEqual({
			activity: null,
			campActionDetail: "",
			campActionDone: false,
			reflectTargetItemId: null,
			reflectAbandonItemId: null,
			reflectMilestoneItemId: null,
			restChoices: {},
			restRecoverTagIds: [],
		});
		expect(h.thirdPeriodActive).toBe(false);
		expect(h.backpackKept).toEqual([]);
		expect(h.qualityTime).toEqual(defaultQualityTime());
		expect(h.qualityTime.action).toBe("");
	});
});

describe("ensureHeroState", () => {
	it("creates a fresh hero entry on first touch", () => {
		const s = defaultCampingState();
		const h = ensureHeroState(s, "hero-1");
		expect(s.heroStates["hero-1"]).toBe(h);
		expect(h.activities).toHaveLength(3);
	});

	it("returns the same entry on second touch", () => {
		const s = defaultCampingState();
		const h1 = ensureHeroState(s, "hero-1");
		h1.backpackKept.push("fx-1");
		const h2 = ensureHeroState(s, "hero-1");
		expect(h2).toBe(h1);
		expect(h2.backpackKept).toEqual(["fx-1"]);
	});
});

describe("setBackpackKept", () => {
	it("adds an effect id to the keep list when checked", () => {
		const s = defaultCampingState();
		setBackpackKept(s, "hero-1", "fx-1", true);
		expect(s.heroStates["hero-1"].backpackKept).toEqual(["fx-1"]);
	});

	it("removes an effect id when unchecked", () => {
		const s = defaultCampingState();
		setBackpackKept(s, "hero-1", "fx-1", true);
		setBackpackKept(s, "hero-1", "fx-1", false);
		expect(s.heroStates["hero-1"].backpackKept).toEqual([]);
	});

	it("keeps or drops every listed tag via backpack-kept-all", () => {
		const s = defaultCampingState();
		setBackpackKept(s, "hero-1", "fx-1", true);
		SETTERS["backpack-kept-all"](s, {
			heroId: "hero-1",
			effectIds: ["fx-1", "fx-2"],
			kept: true,
		});
		expect(s.heroStates["hero-1"].backpackKept).toEqual(["fx-1", "fx-2"]);
		SETTERS["backpack-kept-all"](s, {
			heroId: "hero-1",
			effectIds: ["fx-1", "fx-2"],
			kept: false,
		});
		expect(s.heroStates["hero-1"].backpackKept).toEqual([]);
	});

	it("does not duplicate when checked twice", () => {
		const s = defaultCampingState();
		setBackpackKept(s, "hero-1", "fx-1", true);
		setBackpackKept(s, "hero-1", "fx-1", true);
		expect(s.heroStates["hero-1"].backpackKept).toEqual(["fx-1"]);
	});
});

describe("setActivityDetail", () => {
	it("stores the camp action detail text", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "campAction");
		setActivityDetail(s, "hero-1", 0, "stand watch");
		expect(s.heroStates["hero-1"].activities[0].campActionDetail).toBe(
			"stand watch",
		);
	});

	it("treats null/undefined as empty string", () => {
		const s = defaultCampingState();
		setActivityDetail(s, "hero-1", 0, null);
		expect(s.heroStates["hero-1"].activities[0].campActionDetail).toBe("");
	});
});

describe("setActivity", () => {
	it("writes activity and clears sub-state", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "reflect");
		setReflectTarget(s, "hero-1", 0, "theme-1");
		setActivity(s, "hero-1", 0, "rest");
		expect(s.heroStates["hero-1"].activities[0].activity).toBe("rest");
		expect(s.heroStates["hero-1"].activities[0].reflectTargetItemId).toBeNull();
	});

	it("accepts null to clear", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "rest");
		setActivity(s, "hero-1", 0, null);
		expect(s.heroStates["hero-1"].activities[0].activity).toBeNull();
	});

	it("rejects Rest in a second period when another period already claims it", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "rest");
		setActivity(s, "hero-1", 1, "rest");
		expect(s.heroStates["hero-1"].activities[1].activity).toBeNull();
	});

	it("rejects Reflect in a second period when another period already claims it", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "reflect");
		setActivity(s, "hero-1", 1, "reflect");
		expect(s.heroStates["hero-1"].activities[1].activity).toBeNull();
	});

	it("allows Camp Action in multiple periods (unrestricted per Core Book p.181)", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "campAction");
		setActivity(s, "hero-1", 1, "campAction");
		expect(s.heroStates["hero-1"].activities[0].activity).toBe("campAction");
		expect(s.heroStates["hero-1"].activities[1].activity).toBe("campAction");
	});

	it("allows re-setting the SAME activity in the same period (idempotent)", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "rest");
		setActivity(s, "hero-1", 0, "rest");
		expect(s.heroStates["hero-1"].activities[0].activity).toBe("rest");
	});

	it("allows Rest in a second period after the first clears", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "rest");
		setActivity(s, "hero-1", 0, null);
		setActivity(s, "hero-1", 1, "rest");
		expect(s.heroStates["hero-1"].activities[1].activity).toBe("rest");
	});
});

describe("setRestChoice", () => {
	it("stores action and amount per status effect id", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", {
			action: "reduce",
			amount: 2,
			maxTier: 5,
		});
		expect(
			s.heroStates["hero-1"].activities[0].restChoices["status-1"],
		).toEqual({
			action: "reduce",
			amount: 2,
		});
	});

	it("defaults amount to 1 when missing", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", { action: "reduce" });
		expect(
			s.heroStates["hero-1"].activities[0].restChoices["status-1"].amount,
		).toBe(1);
	});

	it("clamps amount to at least 1", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", { action: "reduce", amount: 0 });
		expect(
			s.heroStates["hero-1"].activities[0].restChoices["status-1"].amount,
		).toBe(1);
	});

	it("clamps amount to the provided maxTier", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", {
			action: "reduce",
			amount: 99,
			maxTier: 3,
		});
		expect(
			s.heroStates["hero-1"].activities[0].restChoices["status-1"].amount,
		).toBe(3);
	});
});

describe("adjustRestChoice", () => {
	const choice = (state, statusId = "status-1") =>
		state.heroStates["hero-1"].activities[0].restChoices[statusId];

	it("from keep, a -1 nudge enters reduce mode at amount 1", () => {
		const s = defaultCampingState();
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 3 });
		expect(choice(s)).toEqual({ action: "reduce", amount: 1 });
	});

	it("accumulating -1 nudges raises the reduction up to maxTier - 1, then flips to remove at cap", () => {
		const s = defaultCampingState();
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 3 });
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 3 });
		expect(choice(s)).toEqual({ action: "reduce", amount: 2 });
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 3 });
		expect(choice(s)).toEqual({ action: "remove", amount: 3 });
	});

	it("a +1 nudge from remove drops back into reduce at cap - 1", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", { action: "remove", maxTier: 3 });
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: 1, maxTier: 3 });
		expect(choice(s)).toEqual({ action: "reduce", amount: 2 });
	});

	it("a +1 nudge from reduce-1 returns to keep (entry deleted)", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", {
			action: "reduce",
			amount: 1,
			maxTier: 3,
		});
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: 1, maxTier: 3 });
		expect(choice(s)).toBeUndefined();
	});

	it("-1 past the cap stays at remove (no overflow)", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", { action: "remove", maxTier: 3 });
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 3 });
		expect(choice(s)).toEqual({ action: "remove", amount: 3 });
	});

	it("+1 past keep stays at keep (no underflow)", () => {
		const s = defaultCampingState();
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: 1, maxTier: 3 });
		expect(choice(s)).toBeUndefined();
	});

	it("defaults maxTier to 6 when not provided", () => {
		const s = defaultCampingState();
		for (let i = 0; i < 5; i++) {
			adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1 });
		}
		expect(choice(s)).toEqual({ action: "reduce", amount: 5 });
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1 });
		expect(choice(s)).toEqual({ action: "remove", amount: 6 });
	});

	it("clamps an invalid maxTier (zero or negative) to the default of 6", () => {
		const s = defaultCampingState();
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 0 });
		expect(choice(s)).toEqual({ action: "reduce", amount: 1 });
		for (let i = 0; i < 5; i++) {
			adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 0 });
		}
		expect(choice(s)).toEqual({ action: "remove", amount: 6 });
	});

	it("missing delta is a no-op", () => {
		const s = defaultCampingState();
		setRestChoice(s, "hero-1", 0, "status-1", {
			action: "reduce",
			amount: 2,
			maxTier: 3,
		});
		adjustRestChoice(s, "hero-1", 0, "status-1", { maxTier: 3 });
		expect(choice(s)).toEqual({ action: "reduce", amount: 2 });
	});

	it("interprets a stored reduce amount above the cap as the cap", () => {
		const s = defaultCampingState();
		// Stored state from a prior maxTier; new call uses a smaller cap.
		s.heroStates = {
			"hero-1": {
				...defaultHeroState(),
				activities: [
					{
						activity: "rest",
						campActionDetail: "",
						reflectTargetItemId: null,
						reflectAbandonItemId: null,
						reflectMilestoneItemId: null,
						restChoices: { "status-1": { action: "reduce", amount: 9 } },
						restRecoverTagIds: [],
					},
					...defaultHeroState().activities.slice(1),
				],
			},
		};
		adjustRestChoice(s, "hero-1", 0, "status-1", { delta: -1, maxTier: 3 });
		expect(choice(s)).toEqual({ action: "remove", amount: 3 });
	});
});

describe("setRestRecoverTag", () => {
	it("toggles an effect id in the recover list", () => {
		const s = defaultCampingState();
		setRestRecoverTag(s, "hero-1", 0, "fx-1", true);
		setRestRecoverTag(s, "hero-1", 0, "fx-2", true);
		expect(s.heroStates["hero-1"].activities[0].restRecoverTagIds).toEqual([
			"fx-1",
			"fx-2",
		]);
		setRestRecoverTag(s, "hero-1", 0, "fx-1", false);
		expect(s.heroStates["hero-1"].activities[0].restRecoverTagIds).toEqual([
			"fx-2",
		]);
	});
});

describe("setThirdPeriod", () => {
	it("per-hero opt-in", () => {
		const s = defaultCampingState();
		setThirdPeriod(s, "hero-1", true);
		expect(s.heroStates["hero-1"].thirdPeriodActive).toBe(true);
		expect(ensureHeroState(s, "hero-2").thirdPeriodActive).toBe(false);
	});

	it("clears the third slot when turned off", () => {
		const s = defaultCampingState();
		setThirdPeriod(s, "hero-1", true);
		setActivity(s, "hero-1", 2, "rest");
		setThirdPeriod(s, "hero-1", false);
		expect(s.heroStates["hero-1"].activities[2].activity).toBeNull();
	});
});

describe("setQualityTime", () => {
	it("setting the action stores it on qualityTime", () => {
		const s = defaultCampingState();
		setQualityTime(s, "hero-1", "action", "recoverFellowship");
		expect(s.heroStates["hero-1"].qualityTime.action).toBe("recoverFellowship");
	});

	it("rejects unknown actions (coerces to '')", () => {
		const s = defaultCampingState();
		setQualityTime(s, "hero-1", "action", "garbage");
		expect(s.heroStates["hero-1"].qualityTime.action).toBe("");
	});

	it("sub-field writes only land when an action is selected", () => {
		const s = defaultCampingState();
		setQualityTime(s, "hero-1", "fellowshipTagId", "fx-1");
		expect(s.heroStates["hero-1"].qualityTime.fellowshipTagId).toBe("");
		setQualityTime(s, "hero-1", "action", "recoverFellowship");
		setQualityTime(s, "hero-1", "fellowshipTagId", "fx-1");
		expect(s.heroStates["hero-1"].qualityTime.fellowshipTagId).toBe("fx-1");
	});

	it("switching action clears sub-fields of the previous selection", () => {
		const s = defaultCampingState();
		setQualityTime(s, "hero-1", "action", "rephraseRelationship");
		setQualityTime(s, "hero-1", "relationshipEffectId", "rel-1");
		setQualityTime(s, "hero-1", "relationshipRephrase", "uneasy allies");
		setQualityTime(s, "hero-1", "action", "newRelationship");
		expect(s.heroStates["hero-1"].qualityTime.relationshipEffectId).toBe("");
		expect(s.heroStates["hero-1"].qualityTime.relationshipRephrase).toBe("");
	});

	it("ignores unknown sub-fields", () => {
		const s = defaultCampingState();
		setQualityTime(s, "hero-1", "action", "newRelationship");
		setQualityTime(s, "hero-1", "garbageField", "x");
		expect(s.heroStates["hero-1"].qualityTime).not.toHaveProperty(
			"garbageField",
		);
	});
});

describe("Reflect Quest mark setters", () => {
	it("setReflectAbandon stores the theme id only when Reflect is the activity", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "reflect");
		setReflectAbandon(s, "hero-1", 0, "theme-1");
		expect(s.heroStates["hero-1"].activities[0].reflectAbandonItemId).toBe(
			"theme-1",
		);
	});

	it("setReflectMilestone stores the theme id", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "reflect");
		setReflectMilestone(s, "hero-1", 0, "theme-1");
		expect(s.heroStates["hero-1"].activities[0].reflectMilestoneItemId).toBe(
			"theme-1",
		);
	});

	it("falsy ids clear the field", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "reflect");
		setReflectAbandon(s, "hero-1", 0, "theme-1");
		setReflectAbandon(s, "hero-1", 0, "");
		expect(
			s.heroStates["hero-1"].activities[0].reflectAbandonItemId,
		).toBeNull();
	});

	it("switching activity clears all three reflect targets (Improve / Abandon / Milestone)", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "reflect");
		setReflectTarget(s, "hero-1", 0, "theme-1");
		setReflectAbandon(s, "hero-1", 0, "theme-2");
		setReflectMilestone(s, "hero-1", 0, "theme-3");
		setActivity(s, "hero-1", 0, "rest");
		const a = s.heroStates["hero-1"].activities[0];
		expect(a.reflectTargetItemId).toBeNull();
		expect(a.reflectAbandonItemId).toBeNull();
		expect(a.reflectMilestoneItemId).toBeNull();
	});
});

describe("place of stay mutators", () => {
	it("setPlaceOfStayName", () => {
		const s = defaultCampingState();
		setPlaceOfStayName(s, "Old shepherd's hut");
		expect(s.placeOfStay.name).toBe("Old shepherd's hut");
	});

	it("addThreatVignette appends a vignette id once", () => {
		const s = defaultCampingState();
		addThreatVignette(s, "vignette-1");
		addThreatVignette(s, "vignette-1");
		addThreatVignette(s, "vignette-2");
		expect(s.placeOfStay.threats).toEqual(["vignette-1", "vignette-2"]);
	});

	it("addThreatVignette ignores non-strings and empty values", () => {
		const s = defaultCampingState();
		addThreatVignette(s, "");
		addThreatVignette(s, null);
		addThreatVignette(s, { not: "a string" });
		expect(s.placeOfStay.threats).toEqual([]);
	});

	it("removeThreatVignette drops a registered id; absent ids are a no-op", () => {
		const s = defaultCampingState();
		addThreatVignette(s, "vignette-1");
		addThreatVignette(s, "vignette-2");
		removeThreatVignette(s, "vignette-1");
		removeThreatVignette(s, "ghost");
		expect(s.placeOfStay.threats).toEqual(["vignette-2"]);
	});

	it("setCampsiteTags stores the raw string verbatim (parsing happens at apply)", () => {
		const s = defaultCampingState();
		setCampsiteTags(s, "[warm fire] [rainy-2]");
		expect(s.placeOfStay.campsiteTags).toBe("[warm fire] [rainy-2]");
	});

	it("setCampsiteTags coerces non-strings to empty", () => {
		const s = defaultCampingState();
		setCampsiteTags(s, ["bad", "input"]);
		expect(s.placeOfStay.campsiteTags).toBe("");
	});

	it("setSceneTagExpiry toggles ids", () => {
		const s = defaultCampingState();
		setSceneTagExpiry(s, "fx-1", true);
		setSceneTagExpiry(s, "fx-2", true);
		setSceneTagExpiry(s, "fx-1", false);
		expect(s.placeOfStay.sceneTagsToExpire).toEqual(["fx-2"]);
	});
});

describe("setPhase", () => {
	it("only accepts 'setup' or 'active'", () => {
		const s = defaultCampingState();
		setPhase(s, "active");
		expect(s.phase).toBe("active");
		setPhase(s, "setup");
		expect(s.phase).toBe("setup");
		setPhase(s, "garbage");
		expect(s.phase).toBe("setup");
	});

	it("dispatch via SETTERS['set-phase']", () => {
		const s = defaultCampingState();
		SETTERS["set-phase"](s, { value: "active" });
		expect(s.phase).toBe("active");
	});

	it("transitioning setup → active resets the wizard to period1", () => {
		const s = defaultCampingState();
		s.activeStep = "packUp";
		setPhase(s, "active");
		expect(s.activeStep).toBe("period1");
	});

	it("re-entering active from active leaves the wizard step alone", () => {
		const s = defaultCampingState();
		setPhase(s, "active");
		s.activeStep = "qualityTime";
		setPhase(s, "active");
		expect(s.activeStep).toBe("qualityTime");
	});

	it("going back to setup does not touch the wizard step", () => {
		const s = defaultCampingState();
		setPhase(s, "active");
		s.activeStep = "period2";
		setPhase(s, "setup");
		expect(s.activeStep).toBe("period2");
	});
});

describe("setActiveStep", () => {
	it("accepts each of the five valid step ids", () => {
		const s = defaultCampingState();
		for (const step of [
			"period1",
			"period2",
			"period3",
			"qualityTime",
			"packUp",
		]) {
			setActiveStep(s, step);
			expect(s.activeStep).toBe(step);
		}
	});

	it("rejects unknown step ids (leaves the current value alone)", () => {
		const s = defaultCampingState();
		setActiveStep(s, "qualityTime");
		setActiveStep(s, "garbage");
		expect(s.activeStep).toBe("qualityTime");
	});

	it("dispatch via SETTERS['active-step']", () => {
		const s = defaultCampingState();
		SETTERS["active-step"](s, { value: "packUp" });
		expect(s.activeStep).toBe("packUp");
	});
});

describe("Ready", () => {
	it("locks a ready hero's edits, but not the Ready toggle or other heroes", () => {
		const s = defaultCampingState();
		SETTERS.ready(s, { heroId: "a", on: true });
		expect(isLockedByReady(s, "rest-recover", { heroId: "a" })).toBe(true);
		expect(isLockedByReady(s, "ready", { heroId: "a" })).toBe(false);
		expect(isLockedByReady(s, "rest-recover", { heroId: "b" })).toBe(false);
		expect(isLockedByReady(s, "active-step", { value: "period2" })).toBe(false);
	});

	it("clears every hero's Ready when the step changes, not on a no-op", () => {
		const s = defaultCampingState();
		SETTERS.ready(s, { heroId: "a", on: true });
		setActiveStep(s, "period1");
		expect(s.heroStates.a.ready).toBe(true);
		setActiveStep(s, "period2");
		expect(s.heroStates.a.ready).toBe(false);
	});

	it("drops a Ready sent from a step the camp has already left", () => {
		const s = defaultCampingState();
		setActiveStep(s, "period1");
		setActiveStep(s, "period2");
		SETTERS.ready(s, { heroId: "a", on: true, step: "period1" });
		expect(s.heroStates?.a?.ready ?? false).toBe(false);
	});

	it("applies a Ready sent from the current step, or with no step", () => {
		const s = defaultCampingState();
		setActiveStep(s, "period2");
		SETTERS.ready(s, { heroId: "a", on: true, step: "period2" });
		expect(s.heroStates.a.ready).toBe(true);
		SETTERS.ready(s, { heroId: "b", on: true });
		expect(s.heroStates.b.ready).toBe(true);
	});
});

describe("stepOrder", () => {
	it("omits period3 when no hero opted in", () => {
		const s = defaultCampingState();
		expect(stepOrder(s)).toEqual([
			"period1",
			"period2",
			"qualityTime",
			"packUp",
		]);
	});

	it("includes period3 when any hero opted in", () => {
		const s = defaultCampingState();
		setThirdPeriod(s, "hero-1", true);
		expect(stepOrder(s)).toEqual([
			"period1",
			"period2",
			"period3",
			"qualityTime",
			"packUp",
		]);
	});

	it("keeps period3 if it is the current step, even with no opt-ins", () => {
		const s = defaultCampingState();
		s.activeStep = "period3";
		expect(stepOrder(s)).toContain("period3");
	});
});

describe("adjacentStep", () => {
	it("moves forward through the default 4-step order", () => {
		const s = defaultCampingState();
		s.activeStep = "period1";
		expect(adjacentStep(s, "next")).toBe("period2");
		s.activeStep = "period2";
		expect(adjacentStep(s, "next")).toBe("qualityTime");
	});

	it("threads through period3 when a hero opted in", () => {
		const s = defaultCampingState();
		setThirdPeriod(s, "hero-1", true);
		s.activeStep = "period2";
		expect(adjacentStep(s, "next")).toBe("period3");
		s.activeStep = "period3";
		expect(adjacentStep(s, "next")).toBe("qualityTime");
	});

	it("moves backward symmetrically", () => {
		const s = defaultCampingState();
		s.activeStep = "qualityTime";
		expect(adjacentStep(s, "prev")).toBe("period2");
	});

	it("clamps at the first step (no underflow)", () => {
		const s = defaultCampingState();
		s.activeStep = "period1";
		expect(adjacentStep(s, "prev")).toBe("period1");
	});

	it("clamps at the last step (no overflow)", () => {
		const s = defaultCampingState();
		s.activeStep = "packUp";
		expect(adjacentStep(s, "next")).toBe("packUp");
	});

	it("a stale activeStep resolves to the first step", () => {
		const s = defaultCampingState();
		s.activeStep = "ghost";
		expect(adjacentStep(s, "next")).toBe("period1");
	});
});

describe("setType / setSojournDuration", () => {
	it("switching to camp resets the duration to days", () => {
		const s = defaultCampingState();
		setType(s, "sojourn");
		setSojournDuration(s, "months");
		setType(s, "camp");
		expect(s.sojournDuration).toBe("days");
	});

	it("setSojournDuration rejects unknown values", () => {
		const s = defaultCampingState();
		setSojournDuration(s, "centuries");
		expect(s.sojournDuration).toBe("days");
	});
});

describe("SETTERS dispatch table", () => {
	it("every entry is a callable function", () => {
		for (const [key, fn] of Object.entries(SETTERS)) {
			expect(typeof fn, `SETTERS["${key}"]`).toBe("function");
		}
	});

	it("set-type routes through setType", () => {
		const s = defaultCampingState();
		SETTERS["set-type"](s, { value: "sojourn" });
		expect(s.type).toBe("sojourn");
	});

	it("backpack-kept routes through setBackpackKept", () => {
		const s = defaultCampingState();
		SETTERS["backpack-kept"](s, { heroId: "h1", effectId: "fx1", kept: true });
		expect(s.heroStates.h1.backpackKept).toEqual(["fx1"]);
	});

	it("rest-choice routes amount + maxTier clamping", () => {
		const s = defaultCampingState();
		SETTERS["rest-choice"](s, {
			heroId: "h1",
			period: 0,
			statusId: "fx",
			action: "reduce",
			amount: 99,
			maxTier: 2,
		});
		expect(s.heroStates.h1.activities[0].restChoices.fx).toEqual({
			action: "reduce",
			amount: 2,
		});
	});

	it("activity routes through setActivity and respects once-per-scene", () => {
		const s = defaultCampingState();
		SETTERS.activity(s, { heroId: "h", period: 0, activity: "rest" });
		SETTERS.activity(s, { heroId: "h", period: 1, activity: "rest" });
		expect(s.heroStates.h.activities[0].activity).toBe("rest");
		expect(s.heroStates.h.activities[1].activity).toBeNull();
	});

	it("scene-tag-expiry toggles via `on` flag", () => {
		const s = defaultCampingState();
		SETTERS["scene-tag-expiry"](s, { effectId: "fx", on: true });
		expect(s.placeOfStay.sceneTagsToExpire).toEqual(["fx"]);
		SETTERS["scene-tag-expiry"](s, { effectId: "fx", on: false });
		expect(s.placeOfStay.sceneTagsToExpire).toEqual([]);
	});

	it("quality-time routes through setQualityTime, multiplexed by field", () => {
		const s = defaultCampingState();
		SETTERS["quality-time"](s, {
			heroId: "h1",
			field: "action",
			value: "newRelationship",
		});
		SETTERS["quality-time"](s, {
			heroId: "h1",
			field: "newRelationshipTargetId",
			value: "h2",
		});
		SETTERS["quality-time"](s, {
			heroId: "h1",
			field: "newRelationshipName",
			value: "comrades",
		});
		expect(s.heroStates.h1.qualityTime.action).toBe("newRelationship");
		expect(s.heroStates.h1.qualityTime.newRelationshipTargetId).toBe("h2");
		expect(s.heroStates.h1.qualityTime.newRelationshipName).toBe("comrades");
	});

	it("threat-add routes through addThreatVignette", () => {
		const s = defaultCampingState();
		SETTERS["threat-add"](s, { itemId: "vignette-1" });
		SETTERS["threat-add"](s, { itemId: "vignette-2" });
		expect(s.placeOfStay.threats).toEqual(["vignette-1", "vignette-2"]);
	});

	it("threat-remove routes through removeThreatVignette", () => {
		const s = defaultCampingState();
		s.placeOfStay.threats = ["vignette-1", "vignette-2"];
		SETTERS["threat-remove"](s, { itemId: "vignette-1" });
		expect(s.placeOfStay.threats).toEqual(["vignette-2"]);
	});

	it("reflect-target / reflect-abandon / reflect-milestone read the select's `value` payload", () => {
		// The camping-scene change handler puts the <select>'s chosen
		// option into payload.value (the select element doesn't carry a
		// data-item-id attribute).
		const s = defaultCampingState();
		SETTERS.activity(s, { heroId: "h1", period: 0, activity: "reflect" });
		SETTERS["reflect-target"](s, { heroId: "h1", period: 0, value: "theme-I" });
		SETTERS["reflect-abandon"](s, {
			heroId: "h1",
			period: 0,
			value: "theme-A",
		});
		SETTERS["reflect-milestone"](s, {
			heroId: "h1",
			period: 0,
			value: "theme-M",
		});
		expect(s.heroStates.h1.activities[0].reflectTargetItemId).toBe("theme-I");
		expect(s.heroStates.h1.activities[0].reflectAbandonItemId).toBe("theme-A");
		expect(s.heroStates.h1.activities[0].reflectMilestoneItemId).toBe(
			"theme-M",
		);
	});
});

describe("periods applied as the camp moves on", () => {
	const camp = (activeStep, third = false) => {
		const s = defaultCampingState();
		s.activeStep = activeStep;
		if (third) setThirdPeriod(s, "hero-1", true);
		return s;
	};

	it("applies every period before the active step, once", () => {
		expect(periodsToApply(camp("period1"))).toEqual([]);
		expect(periodsToApply(camp("period2"))).toEqual([0]);
		expect(periodsToApply(camp("qualityTime"))).toEqual([0, 1]);
		expect(periodsToApply(camp("qualityTime", true))).toEqual([0, 1, 2]);
		const s = camp("packUp");
		s.appliedPeriods = [0];
		expect(periodsToApply(s)).toEqual([1]);
	});

	it("locks the activity and Rest of an applied period, for the Narrator too", () => {
		const s = camp("period2");
		s.appliedPeriods = [0];
		const p0 = { heroId: "hero-1", period: 0 };
		expect(isLockedByPeriod(s, "rest-recover", p0, true)).toBe(true);
		setActivity(s, "hero-1", 0, "rest");
		expect(isLockedByPeriod(s, "activity", p0, true)).toBe(true);
		// A late Reflect can still be picked in a passed period; a Rest can't.
		const empty = { heroId: "hero-2", period: 0 };
		expect(
			isLockedByPeriod(s, "activity", { ...empty, activity: "reflect" }),
		).toBe(false);
		expect(
			isLockedByPeriod(s, "activity", { ...empty, activity: "rest" }),
		).toBe(true);
		expect(isLockedByPeriod(s, "activity-detail", p0)).toBe(false);
		expect(isLockedByPeriod(s, "reflect-target", p0)).toBe(false);
		expect(isLockedByPeriod(s, "camp-action-done", p0)).toBe(false);
		expect(isLockedByPeriod(s, "activity", { ...p0, period: 1 })).toBe(false);
	});

	it("keeps a rolled camp action from its player, not the Narrator", () => {
		const s = camp("period1");
		setActivity(s, "hero-1", 0, "campAction");
		SETTERS["camp-action-done"](s, { heroId: "hero-1", period: 0 });
		const p0 = { heroId: "hero-1", period: 0 };
		expect(s.heroStates["hero-1"].activities[0].campActionDone).toBe(true);
		expect(isLockedByPeriod(s, "activity", p0, false)).toBe(true);
		expect(isLockedByPeriod(s, "activity", p0, true)).toBe(false);
		expect(isLockedByReady(s, "camp-action-done", p0)).toBe(false);
	});
});

describe("camp-undo: what a camp action changed, for Cancel", () => {
	it("appends after the Rests already logged, whether or not the hero is Ready", () => {
		const s = defaultCampingState();
		s.restUndo = [{ kind: "unscratch", uuid: "a", name: "a" }];
		const payload = {
			heroId: "hero-1",
			entries: [{ kind: "scratch", uuid: "b", name: "b" }],
		};
		s.heroStates = { "hero-1": { ready: true } };
		expect(isLockedByReady(s, "camp-undo", payload)).toBe(false);
		SETTERS["camp-undo"](s, payload);
		expect(s.restUndo.map((e) => e.uuid)).toEqual(["a", "b"]);
	});
});

describe("camp-undo: only for a camp action still made", () => {
	it("drops entries of a slot the Narrator has reset", () => {
		const s = defaultCampingState();
		setActivity(s, "hero-1", 0, "campAction");
		const entry = {
			kind: "create",
			uuid: "rope",
			name: "rope",
			heroId: "hero-1",
			period: 0,
		};
		SETTERS["camp-undo"](s, { heroId: "hero-1", entries: [entry] });
		expect(s.restUndo).toEqual([]);
		s.heroStates["hero-1"].activities[0].campActionDone = true;
		SETTERS["camp-undo"](s, { heroId: "hero-1", entries: [entry] });
		expect(s.restUndo).toEqual([entry]);
	});
});

describe("unfinishedRestHeroIds: a Rest about to be applied with nothing chosen", () => {
	const camp = () => {
		const s = defaultCampingState();
		s.activeStep = "period1";
		setActivity(s, "a", 0, "rest");
		setActivity(s, "b", 0, "rest");
		setActivity(s, "c", 1, "rest");
		return s;
	};

	it("names the resting Heroes of the periods the move applies, unless something is chosen", () => {
		const s = camp();
		s.heroStates.b.activities[0].restChoices = { st: { action: "expire" } };
		expect(unfinishedRestHeroIds(s, "period2")).toEqual(["a"]);
		expect(unfinishedRestHeroIds(s, "qualityTime").sort()).toEqual(["a", "c"]);
	});

	it("skips a period already applied", () => {
		const s = camp();
		s.appliedPeriods = [0];
		expect(unfinishedRestHeroIds(s, "period2")).toEqual([]);
	});
});
