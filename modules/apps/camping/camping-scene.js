import {
	statusTagEffect,
	storyTagEffect,
} from "../../active-effects/effect-factories.js";
import { themeForImprove } from "../../actor/hero/hero-data.js";
import { campSceneLabel } from "../../hud/camping-hud.js";
import { error, warn } from "../../logger.js";
import { ACTOR_TYPES, IMPROVE_MARKING_TAG_TYPES } from "../../system/config.js";
import { ContentSources } from "../../system/content-sources.js";
import { LitmSettings } from "../../system/settings.js";
import { Sockets } from "../../system/sockets.js";
import {
	enrichPlainText,
	getStoryTagSidebar,
	localize as t,
} from "../../utils.js";
import { awaitingNarrator } from "../roll/moderation.js";
import { tagsToScratch } from "../roll/roll-pipeline.js";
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
} from "./camping-apply.js";
import {
	buildContext,
	buildThreatsContext,
	getCampingHeroes,
} from "./camping-context.js";
import {
	adjacentStep,
	defaultCampingState,
	isLockedByPeriod,
	isLockedByReady,
	periodsToApply,
	SETTERS,
	sojournPowerBonus,
	stepOrder,
	unfinishedRestHeroIds,
} from "./camping-state.js";
import { acceptPlayerUndo } from "./camping-undo-guard.js";

const FLAG_SCOPE = "litmv2";
const FLAG_PATH = "camping";

// Flag on the world-level "Camping" folder so we can find it across renames.
const CAMPING_FOLDER_ROLE = "camping-threats";

/**
 * Locate (or create on first use) the world-level Item folder that holds
 * threat vignettes authored from the camping scene. The folder is found
 * by a stable role flag so a GM-side rename or move doesn't lose it; if
 * none exists yet, a new one is created with the localized default name.
 */
async function getOrCreateCampingFolder() {
	const existing = game.folders?.find(
		(f) =>
			f.type === "Item" &&
			f.getFlag?.(FLAG_SCOPE, "role") === CAMPING_FOLDER_ROLE,
	);
	if (existing) return existing;
	return foundry.documents.Folder.create({
		name: t("LITM.Ui.camping_folder_name"),
		type: "Item",
		color: "#8b6f47",
		flags: { [FLAG_SCOPE]: { role: CAMPING_FOLDER_ROLE } },
	});
}

/**
 * Keep only the ids that still resolve to an effect in `liveEffects`.
 * Session state stores effect ids, and a tag can be deleted elsewhere (the
 * sidebar, another client) while the session is open. Foundry's
 * `ActiveEffect.deleteDocuments` looks every id up strictly and throws if any
 * is missing, so one stale id would abort the whole delete.
 */
export function liveIds(ids, liveEffects) {
	const live = new Set(liveEffects.map((e) => e.id));
	return (ids ?? []).filter((id) => live.has(id));
}

/** Resolve stored story-tag effect ids against the live story-tag pack. */
async function liveStoryTagIds(ids) {
	if (!ids?.length) return [];
	return liveIds(ids, await ContentSources.getStoryTags());
}

/**
 * Id of the scene this client's camp session lives on. The session is a flag
 * on that scene, and a flag cannot say where it is, so each client remembers
 * the scene it opened the camp on. Without it everything would follow
 * `canvas.scene`, and a GM who looks at another scene mid-camp would drop
 * players' edits (or write into that other scene's own session).
 *
 * Set by `open()`, kept across closing the window (so reopening from another
 * scene resumes the same session), cleared when the session ends.
 */
let campSceneId = null;

/**
 * The scene holding this client's camp session. Falls back to the scene being
 * viewed when nothing is bound (no window opened yet) or the bound scene is
 * not available to this client.
 */
function campScene() {
	return (campSceneId && game.scenes?.get(campSceneId)) || canvas.scene || null;
}

/**
 * Read the current camping state from a scene's flags (the camp scene by
 * default), returning a deep clone so callers cannot accidentally mutate the
 * live flag object.
 */
function readState(scene = campScene()) {
	const raw = scene?.flags?.[FLAG_SCOPE]?.[FLAG_PATH];
	if (!raw) return null;
	return foundry.utils.deepClone(raw);
}

/**
 * GM-side apply queue. Serializes ALL setter applications on the GM —
 * local clicks AND incoming socket dispatches — so the read-modify-write
 * cycle around setFlag is atomic per op. Without this, two near-
 * simultaneous incoming socket messages can each read the same baseline
 * state, apply their setter, and have the second setFlag overwrite the
 * first.
 */
let _applyQueue = Promise.resolve();
function enqueueApply(work) {
	_applyQueue = _applyQueue.catch(() => {}).then(work);
	return _applyQueue;
}

/**
 * Apply a named setter against the live scene flag. Runs on the GM only.
 * Drops the op if no camping session is active (i.e. `readState()` is
 * null) — this happens after Pack Up calls `unsetFlag`, and we don't want
 * a stale in-flight op to recreate the flag and resurrect a closed
 * camping session. Also dropped once Pack Up has started: the results are
 * being applied from a snapshot, so later edits could only be lost.
 */
async function applyOpOnGM(
	key,
	payload,
	scene = campScene(),
	byGM = true,
	sender = null,
) {
	const setter = SETTERS[key];
	if (!setter || !scene) return;
	if (!byGM) {
		// The camp's roster, as the camp window shows it: a Hero who has not
		// clicked yet has no saved state, but may already have helped.
		const campHeroIds = getCampingHeroes().map((hero) => hero.id);
		payload = guardPlayerOp(key, payload, sender, campHeroIds);
		if (!payload) return;
	}
	return enqueueApply(async () => {
		const state = readState(scene);
		if (!state || state.packingUp) return;
		// Ready locks the player, not the Narrator.
		if (!byGM && isLockedByReady(state, key, payload)) return;
		// A player's camp bookkeeping counts only for a Hero in this camp.
		if (
			!byGM &&
			(key === "camp-undo" || key === "camp-action-done") &&
			!state.heroStates?.[payload?.heroId]
		)
			return;
		if (isLockedByPeriod(state, key, payload, byGM)) return;
		const { heroId, period } = payload ?? {};
		const done = () =>
			!!state.heroStates?.[heroId]?.activities?.[period]?.campActionDone;
		const wasDone = key === "activity" && done();
		setter(state, payload);
		if (key === "active-step") return applyPassedPeriods(scene, state);
		// Only when the change went through: `setActivity` can refuse it.
		if (wasDone && !done()) return undoCampAction(scene, state, heroId, period);
		await scene.setFlag(FLAG_SCOPE, FLAG_PATH, state);
	});
}

/**
 * Judge an op a non-GM sent by the documents it names (CLAUDE.md, Sockets).
 * Moving the camp along is the Narrator's (every Step control is GM-only, and
 * a step change applies Rest). A camp action's bookkeeping is accepted only
 * for a Hero the sender owns, and its undo entries only as far as that Hero's
 * camp action could have made them (`acceptPlayerUndo`).
 * @returns {object|null} The payload to apply, or null to drop the op
 */
export function guardPlayerOp(key, payload, sender, campHeroIds = []) {
	if (key === "active-step") return null;
	if (key !== "camp-undo" && key !== "camp-action-done") return payload;
	const hero = game.actors?.get(payload?.heroId);
	if (!sender || !hero?.testUserPermission?.(sender, "OWNER")) return null;
	if (key === "camp-action-done") return payload;
	const resolve = (uuid) =>
		typeof uuid === "string"
			? (foundry.utils.fromUuidSync(uuid) ?? null)
			: null;
	const entries = acceptPlayerUndo(payload.entries, {
		heroId: hero.id,
		resolve,
		campHeroIds,
	});
	return entries.length ? { ...payload, entries } : null;
}

/**
 * The Narrator changed a camp action that was already made: put back what it
 * did (its entries in the undo log, `recordCampUndo`) so it can be made again
 * without its burned tags staying burned. Runs inside the apply queue; the
 * entries leave the log before anything changes, so a retry can't undo twice.
 *
 * A tag this action burned that a later period's Rest recovered is live now
 * and was live before the camp; that Rest's entry would scratch it again at
 * Cancel, so it leaves the log with the action's own.
 */
async function undoCampAction(scene, state, heroId, period) {
	const mine = (e) => e.heroId === heroId && e.period === period;
	const log = state.restUndo ?? [];
	const entries = log.filter(mine);
	const burnedAt = new Map();
	log.forEach((e, i) => {
		if (mine(e) && e.kind === "scratch") burnedAt.set(e.uuid, i);
	});
	const recoveredLater = (e, i) =>
		e.kind === "unscratch" && burnedAt.has(e.uuid) && i > burnedAt.get(e.uuid);
	state.restUndo = log.filter((e, i) => !mine(e) && !recoveredLater(e, i));
	await scene.setFlag(FLAG_SCOPE, FLAG_PATH, state);
	let kept;
	try {
		kept = await undoRest(entries);
	} catch (err) {
		error(`Redoing a camp action failed: ${err?.stack ?? err}`);
		kept = entries.map((e) => e.name);
	}
	if (kept.length)
		ui.notifications?.warn(
			game.i18n.format("LITM.Ui.camping_reset_kept", {
				names: kept.join(", "),
			}),
		);
}

/**
 * Apply the Rest of every period the camp has just moved past, so the next
 * period can use it: a tag recovered in Period 1 can be invoked in a Period 2
 * camp action. Reflect waits for Pack Up, so all the camp changes on the way
 * is what Cancel can put back (`restUndo`). Runs inside the apply queue, and
 * saves `state` either way.
 *
 * The periods are marked applied (and their recap and undo stored) before
 * anything is changed, like Pack Up: applying is not idempotent, and a retry
 * after a partial apply would reduce a status twice.
 */
async function applyPassedPeriods(scene, state) {
	const periods = state.phase === "active" ? periodsToApply(state) : [];
	if (!periods.length) return scene.setFlag(FLAG_SCOPE, FLAG_PATH, state);
	const heroes = getCampingHeroes();
	const fellowshipActor = heroes
		.map((h) => h.system?.fellowshipActor)
		.find(Boolean);
	const { operations, stageMap } = buildOperations(
		state,
		{ heroes, fellowshipActor },
		{ restPeriods: periods },
	);
	const { visible, hidden } = splitHiddenUndo(snapshotRest(operations));
	storeHiddenUndo(state.campId, hidden);
	state.restUndo = [...(state.restUndo ?? []), ...visible];
	state.appliedPeriods = [...(state.appliedPeriods ?? []), ...periods];
	state.appliedRecap ??= {};
	for (const p of periods) {
		const key = `period${p + 1}`;
		state.appliedRecap[key] = stageMap[key].heroes;
	}
	await scene.setFlag(FLAG_SCOPE, FLAG_PATH, state);
	try {
		await applyOperations(operations);
	} catch (err) {
		error(`Applying camp periods failed: ${err?.stack ?? err}`);
		ui.notifications?.error(t("LITM.Ui.camping_period_apply_failed"));
	}
}

/**
 * Mark a hero's camp action done once it is rolled or its half Power spent,
 * so the camp stops offering the roll. The camp is found by the slot itself,
 * not by the scene this client is bound to or viewing: after a reload the
 * roller may be looking at another scene. No-op when no camp has that slot
 * waiting.
 */
export function markCampActionDone(heroId, period) {
	if (!heroId || !Number.isInteger(period)) return;
	const waiting = (scene) => {
		const slot = readState(scene)?.heroStates?.[heroId]?.activities?.[period];
		return slot?.activity === "campAction" && !slot.campActionDone;
	};
	const bound = campScene();
	const scene = waiting(bound) ? bound : game.scenes?.find?.(waiting);
	if (scene) enqueueOp("camp-action-done", { heroId, period }, scene);
}

/**
 * Add what a hero's camp action changed to its camp's undo log, so Cancel can
 * put it back (`undoRest`). The camp is the running one that hero is in, found
 * like `markCampActionDone`'s. No-op outside a camp: a Power spend after Pack
 * Up is ordinary play.
 * @param {string} heroId
 * @param {object[]} entries  `{kind: "scratch"|"unscratch"|"create", uuid, name}`,
 *   `{kind: "improve", themeUuid, before, name}` or `{kind: "kept", name}`
 */
export function recordCampUndo(heroId, entries, period) {
	if (!heroId || !entries?.length) return;
	// The slot, so resetting that camp action puts back only its own changes.
	if (Number.isInteger(period))
		entries = entries.map((e) => ({ ...e, heroId, period }));
	// The camp whose slot this is (as `markCampActionDone` finds it): a hero
	// can be in two scenes' camps.
	const inCamp = (scene) => {
		const state = readState(scene);
		if (state?.phase !== "active") return false;
		const hero = state.heroStates?.[heroId];
		return Number.isInteger(period)
			? hero?.activities?.[period]?.activity === "campAction"
			: !!hero;
	};
	const bound = campScene();
	const scene = inCamp(bound) ? bound : game.scenes?.find?.(inCamp);
	if (scene) return enqueueOp("camp-undo", { heroId, entries }, scene);
}

/**
 * What a camp action roll is about to change, read before its post-roll
 * bookkeeping runs (`litm.roll` fires first): the burned tag, the single-use
 * tags it uses up, and the Improve an invoked weakness marks.
 * @param {object} litm  The roll's `litm` options
 * @returns {object[]} Undo entries for {@link recordCampUndo}
 */
export function campRollUndo(litm) {
	// Named as the roll card names them: the log sits in the scene flag.
	const publicName = (tag) =>
		tag.concealedAtRoll ||
		tag.effectHiddenAtRoll ||
		foundry.utils.fromUuidSync?.(tag.uuid ?? "", { strict: false })?.system
			?.isHidden
			? t("LITM.Ui.roll_concealed_tag")
			: tag.name;
	const entries = tagsToScratch(litm ?? {})
		.filter((tag) => tag.uuid)
		.map((tag) => ({ kind: "scratch", uuid: tag.uuid, name: publicName(tag) }));
	if (!LitmSettings.autoMarkImprove) return entries;
	const hero = game.actors?.get(litm.actorId);
	const marks = new Map();
	for (const tag of litm.weaknessTags ?? []) {
		if (!IMPROVE_MARKING_TAG_TYPES.has(tag.type)) continue;
		const theme = themeForImprove(hero, tag)?.theme;
		if (theme) marks.set(theme, (marks.get(theme) ?? 0) + 1);
	}
	for (const [theme, count] of marks) {
		const before = theme.system?.improve?.value ?? 0;
		// A full track or a nascent tag owed takes no mark Cancel could remove.
		if (before >= CONFIG.litmv2.improveThreshold) continue;
		if ((theme.system?.nascentTagsToOwe ?? 0) > 0) continue;
		// Filling the track posts a Choose Improvement card Cancel can't take back.
		if (before + count >= CONFIG.litmv2.improveThreshold) {
			entries.push({ kind: "kept", name: theme.name });
			continue;
		}
		entries.push({
			kind: "improve",
			themeUuid: theme.uuid,
			before,
			marks: count,
			name: theme.name,
		});
	}
	return entries;
}

/**
 * True on the one client that owns the apply queue: the active GM, or any GM
 * when Foundry reports none. A second GM does not, so what it writes would
 * race the queue.
 */
function ownsApplyQueue() {
	const activeGM = game.users.activeGM;
	return game.user.isGM && (!activeGM || activeGM === game.user);
}

/**
 * Dispatch an op. The active GM applies locally (serialized through
 * `_applyQueue`). Everyone else, a second GM included, sends a
 * `campingSaveOp` socket naming the camp's scene; the active GM applies on
 * receipt, sharing the same queue so remote and local edits compose cleanly.
 */
/**
 * Before the GM moves the camp on, ask for confirmation when a hero a player
 * owns (online or not, see `unreadyNotice`) has not pressed Ready. Resolves
 * true to proceed.
 */
async function confirmUnready(state) {
	const notice = unreadyNotice(state);
	if (!notice) return true;
	return foundry.applications.api.DialogV2.confirm({
		window: { title: t("LITM.Ui.camping_not_ready_title") },
		content: notice,
	});
}

/**
 * Before a timeline jump to `to`, ask when it passes a period other than the
 * current one that holds a Rest: moving past applies it, and only Cancel
 * takes it back. Next never passes one, so it does not ask.
 */
async function confirmSkippedRests(state, to) {
	const skipped = periodsToApply({ ...state, activeStep: to }).filter(
		(p) => `period${p + 1}` !== state.activeStep,
	);
	const names = getCampingHeroes()
		.filter((a) =>
			skipped.some(
				(p) => state.heroStates?.[a.id]?.activities?.[p]?.activity === "rest",
			),
		)
		.map((a) => foundry.utils.escapeHTML(a.name));
	if (!names.length) return true;
	return foundry.applications.api.DialogV2.confirm({
		window: { title: t("LITM.Ui.camping_skip_rest_title") },
		content: `<p>${t("LITM.Ui.camping_skip_rest_body")}</p><p>${names.join(", ")}</p>`,
	});
}

/**
 * Ask before a step change applies a Rest nobody has filled in
 * (`unfinishedRestHeroIds`): once applied it is locked until Cancel.
 */
async function confirmUnfinishedRests(state, to) {
	const ids = new Set(unfinishedRestHeroIds(state, to));
	const names = getCampingHeroes()
		.filter((a) => ids.has(a.id))
		.map((a) => foundry.utils.escapeHTML(a.name));
	if (!names.length) return true;
	return foundry.applications.api.DialogV2.confirm({
		window: { title: t("LITM.Ui.camping_unfinished_rest_title") },
		content: `<p>${t("LITM.Ui.camping_unfinished_rest_body")}</p><p>${names.join(", ")}</p>`,
	});
}

/**
 * "Not ready" paragraphs naming the waiting heroes, or "" when all are. A hero
 * with no player owner is left out (nobody can press Ready for it); one whose
 * players are all offline is named, marked offline.
 */
export function unreadyNotice(state) {
	const names = [];
	for (const a of getCampingHeroes()) {
		if (state?.heroStates?.[a.id]?.ready) continue;
		const owners = game.users.filter(
			(u) => !u.isGM && a.testUserPermission(u, "OWNER"),
		);
		if (!owners.length) continue;
		const name = foundry.utils.escapeHTML(a.name);
		names.push(
			owners.some((u) => u.active)
				? name
				: game.i18n.format("LITM.Ui.camping_not_ready_offline", { name }),
		);
	}
	if (!names.length) return "";
	return `<p>${t("LITM.Ui.camping_not_ready_body")}</p><p>${names.join(", ")}</p>`;
}

export function enqueueOp(key, payload, scene = campScene()) {
	if (ownsApplyQueue()) {
		return applyOpOnGM(key, payload, scene);
	}
	Sockets.dispatch("campingSaveOp", { key, payload, sceneId: scene?.id });
	return Promise.resolve();
}

/**
 * Enrich Threat snapshots for display, so their tag-string markup renders as
 * draggable chips the way it does on Journey and Challenge sheets. The
 * snapshots themselves stay raw: Pack Up's recap is enriched as a ChatMessage.
 */
export function enrichThreats(threats) {
	return Promise.all(
		threats.map(async (entry) => {
			const item = game.items.get(entry.id);
			return {
				...entry,
				threat: await enrichPlainText(entry.threat, item),
				consequences: await Promise.all(
					entry.consequences.map((c) => enrichPlainText(c, item)),
				),
			};
		}),
	);
}

/**
 * Extract a setter payload from a change-event target. Reads dataset fields
 * the templates declare alongside `data-update="<key>"`. Boolean inputs
 * report their `checked` state as `on`/`kept`; numeric inputs report Number
 * conversions; everything else passes through as a string `value`.
 */
function buildPayloadFromTarget(target) {
	const ds = target.dataset;
	const payload = {};
	if (ds.heroId) payload.heroId = ds.heroId;
	if (ds.effectId) payload.effectId = ds.effectId;
	if (ds.targetId) payload.targetId = ds.targetId;
	if (ds.itemId) payload.itemId = ds.itemId;
	if (ds.period != null) payload.period = Number(ds.period);
	if (ds.statusId) payload.statusId = ds.statusId;
	if (ds.maxTier != null) payload.maxTier = Number(ds.maxTier);
	if (ds.activity != null) payload.activity = ds.activity || null;
	if (ds.action != null) payload.action = ds.action;
	if (ds.field) payload.field = ds.field;

	const isCheckbox = target.type === "checkbox";
	if (isCheckbox) {
		if (ds.update === "backpack-kept") payload.kept = target.checked;
		else payload.on = target.checked;
	} else {
		payload.value = target.value ?? "";
	}
	return payload;
}

export class LitmCampingScene extends foundry.applications.api.HandlebarsApplicationMixin(
	foundry.applications.api.ApplicationV2,
) {
	static #instance = null;

	static DEFAULT_OPTIONS = {
		id: "litm-camping-scene",
		classes: ["litm", "litm-camping-scene"],
		window: {
			title: "LITM.Ui.camping_title",
			resizable: true,
		},
		position: {
			width: 720,
			height: 720,
		},
		actions: {
			"set-camp-type": LitmCampingScene.#onSetCampType,
			"set-activity": LitmCampingScene.#onSetActivity,
			"begin-camp": LitmCampingScene.#onBeginCamp,
			"pack-up": LitmCampingScene.#onPackUp,
			cancel: LitmCampingScene.#onCancel,
			"toggle-third-period": LitmCampingScene.#onToggleThirdPeriod,
			"backpack-keep-all": LitmCampingScene.#onBackpackKeepAll,
			"launch-camp-roll": LitmCampingScene.#onLaunchCampRoll,
			"add-threat": LitmCampingScene.#onAddThreat,
			"edit-threat": LitmCampingScene.#onEditThreat,
			"remove-threat": LitmCampingScene.#onRemoveThreat,
			"open-sheet": LitmCampingScene.#onOpenSheet,
			"toggle-ready": LitmCampingScene.#onToggleReady,
			"rest-tier-delta": LitmCampingScene.#onRestTierDelta,
			"set-active-step": LitmCampingScene.#onSetActiveStep,
			"next-step": LitmCampingScene.#onNextStep,
			"prev-step": LitmCampingScene.#onPrevStep,
		},
	};

	static PARTS = {
		main: {
			template: "systems/litmv2/templates/apps/camping/camping-scene.html",
			scrollable: [".litm-camping-scene__body"],
			templates: [
				"systems/litmv2/templates/apps/camping/camping-place-of-stay.html",
				"systems/litmv2/templates/apps/camping/camping-threats.html",
				"systems/litmv2/templates/apps/camping/step-timeline.html",
				"systems/litmv2/templates/apps/camping/step-period.html",
				"systems/litmv2/templates/apps/camping/step-quality-time.html",
				"systems/litmv2/templates/apps/camping/step-pack-up.html",
				"systems/litmv2/templates/apps/camping/hero-row.html",
				"systems/litmv2/templates/apps/camping/hero-row-period.html",
				"systems/litmv2/templates/apps/camping/hero-row-rest.html",
				"systems/litmv2/templates/apps/camping/hero-row-reflect.html",
				"systems/litmv2/templates/apps/camping/hero-row-camp-action.html",
				"systems/litmv2/templates/apps/camping/hero-row-quality-time.html",
				"systems/litmv2/templates/apps/camping/hero-row-pack-up.html",
			],
		},
	};

	/** Open or focus the singleton.
	 *
	 *  - GM clicks the camping icon → opens locally in `setup` phase. No
	 *    broadcast yet; players' clients stay quiet until "Begin Camp".
	 *  - Peer receives a `campingOpen` socket (fired only when the GM
	 *    transitions to `active`) → opens to render the active phase.
	 *    Both paths converge on a plain local render — neither
	 *    re-broadcasts.
	 *
	 * The window binds to one scene (see `campSceneId`): the scene the GM
	 * named in the `campingOpen` payload, else the scene of a session this
	 * client already holds, else the scene being viewed.
	 */
	static open({ sceneId } = {}) {
		const named = sceneId ? game.scenes?.get(sceneId) : null;
		if (named) campSceneId = named.id;
		else if (!(campSceneId && readState())) {
			campSceneId = canvas.scene?.id ?? null;
		}
		const scene = campScene();
		if (!scene) {
			ui.notifications?.warn(t("LITM.Ui.camping_no_scene"));
			return null;
		}
		if (!LitmCampingScene.#instance) {
			LitmCampingScene.#instance = new LitmCampingScene();
		}
		// The GM writes the initial flag (phase="setup" by default) so
		// `applyOpOnGM` can safely drop ops after pack-up clears it.
		// Non-GMs render against the fallback default until the flag
		// arrives via `updateScene`.
		if (game.user.isGM && !readState(scene)) {
			scene.setFlag(FLAG_SCOPE, FLAG_PATH, {
				...defaultCampingState(),
				sceneId: scene.id,
			});
		}
		LitmCampingScene.#instance.render(true);
		return LitmCampingScene.#instance;
	}

	/** End the session on this client (and, unless it came from a socket, on every other). */
	static async close({ fromSocket = false } = {}) {
		if (!fromSocket) Sockets.dispatch("campingEnd", {});
		campSceneId = null;
		await LitmCampingScene.#instance?.close();
	}

	static get instance() {
		return LitmCampingScene.#instance;
	}

	/** Id of the scene this client's camp window is bound to, if any. */
	static get sceneId() {
		return campSceneId;
	}

	/** "Camping — <scene>", so the window says which scene's camp it is. */
	get title() {
		const name = campSceneLabel(campScene());
		return name ? `${super.title} — ${name}` : super.title;
	}

	_configureRenderOptions(options) {
		super._configureRenderOptions(options);
		// The frame only reads the title on first render, and this singleton can
		// rebind to another scene's camp while open.
		if (this.hasFrame) {
			options.window ??= {};
			options.window.title = this.title;
		}
	}

	async close(options) {
		LitmCampingScene.#instance = null;
		return super.close(options);
	}

	async _prepareContext(_options) {
		const state = readState() ?? defaultCampingState();
		const isGM = game.user.isGM;
		const ctx = buildContext(state);
		const {
			heroes,
			hasHeroes,
			placeOfStay,
			showThreats,
			threats,
			hasThreats,
			sceneStoryTags,
			hasSceneStoryTags,
			activeStep,
			steps,
			stepIsPeriod1,
			stepIsPeriod2,
			stepIsPeriod3,
			stepIsQualityTime,
			stepIsPackUp,
		} = ctx;
		const isSetup = state.phase === "setup";
		const isCamp = state.type === "camp";
		// Active-phase header is read-only — type + Power bonus + duration
		// were all locked in at Begin Camp. We pre-format it server-side so
		// the template stays markup-only.
		// Duration string already embeds the Power bonus
		// (e.g. "Days (+1 Power)"), so the title format just composes type +
		// duration — no second bonus interpolation needed.
		const activeTitle = isCamp
			? t("LITM.Ui.camping_camp")
			: game.i18n.format("LITM.Ui.camping_sojourn_title", {
					duration: t(`LITM.Ui.camping_duration_${state.sojournDuration}`),
				});
		// Footer button visibility for the active phase. Pack Up only on the
		// final step; Next on every step except the final; Previous on every
		// step except the first. All footer buttons are GM-only.
		const isFirstStep = activeStep === "period1";
		return {
			isGM,
			isCamp,
			sojournDuration: state.sojournDuration,
			isSetup,
			// Each scene keeps its own camp; setup says which one this is.
			sceneName: campSceneLabel(campScene()),
			activeTitle,
			// "Begin Camp" stays as the setup-phase primary footer button.
			canBeginCamp: isGM && isSetup,
			canPackUp: isGM && !isSetup && stepIsPackUp,
			canStepNext: isGM && !isSetup && !stepIsPackUp,
			canStepPrev: isGM && !isSetup && !isFirstStep,
			heroes,
			hasHeroes,
			placeOfStay,
			showThreats,
			threats: await enrichThreats(threats),
			hasThreats,
			sceneStoryTags,
			hasSceneStoryTags,
			activeStep,
			steps,
			stepIsPeriod1,
			stepIsPeriod2,
			stepIsPeriod3,
			stepIsQualityTime,
			stepIsPackUp,
		};
	}

	_onRender(context, options) {
		super._onRender(context, options);
		const html = this.element;
		if (!html) return;

		html.addEventListener("change", (ev) => {
			const target = ev.target;
			const key = target.dataset?.update;
			if (!key || !SETTERS[key]) return;
			const payload = buildPayloadFromTarget(target);
			enqueueOp(key, payload);
		});

		// Threat drop zone — accepts dragged vignette items from the items
		// directory or other sheets. Drops are GM-only; non-GMs can still
		// see the drop zone disabled, but the dispatch is gated below.
		const dropZone = html.querySelector('[data-drop-zone="threats"]');
		if (dropZone) {
			dropZone.addEventListener("dragover", (ev) => {
				if (!game.user.isGM) return;
				ev.preventDefault();
				dropZone.classList.add("dragover");
			});
			dropZone.addEventListener("dragleave", () => {
				dropZone.classList.remove("dragover");
			});
			dropZone.addEventListener("drop", (ev) => {
				dropZone.classList.remove("dragover");
				if (!game.user.isGM) return;
				ev.preventDefault();
				this.#onDropThreat(ev);
			});
		}
	}

	/**
	 * Resolve a drop event into a vignette item and add it to the threats
	 * list. Silently ignores non-vignette drops so dragging an actor or
	 * unrelated item onto the zone doesn't surface a noisy notification.
	 */
	async #onDropThreat(event) {
		const data =
			foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
		if (data?.type !== "Item") return;
		const item = await foundry.documents.Item.implementation.fromDropData(data);
		if (item?.type !== "vignette") return;
		// Vignettes embedded on other documents (challenge/journey actors)
		// are scoped to that parent — we need a world-level copy so the
		// id we store remains resolvable from any client.
		const worldItem = item.parent
			? await this.#cloneIntoCampingFolder(item)
			: item;
		if (!worldItem?.id) return;
		await enqueueOp("threat-add", { itemId: worldItem.id });
	}

	/**
	 * Duplicate an embedded vignette into the world-level Camping folder.
	 * Used when the dragged source lives on an actor (challenge / journey)
	 * — that copy is owned by the parent and cannot be referenced globally.
	 */
	async #cloneIntoCampingFolder(item) {
		const folder = await getOrCreateCampingFolder();
		const data = item.toObject();
		delete data._id;
		data.folder = folder?.id ?? null;
		const [created] =
			await foundry.documents.Item.implementation.createDocuments([data]);
		return created;
	}

	static async #onSetCampType(_event, target) {
		const type = target.dataset.type;
		if (type !== "camp" && type !== "sojourn") return;
		await enqueueOp("set-type", { value: type });
	}

	static async #onSetActivity(_event, target) {
		const heroId = target.dataset.heroId;
		const period = Number(target.dataset.period);
		const requested = target.dataset.activity || null;
		// Toggle: clicking the current activity's chip clears it.
		const state = readState();
		const current =
			state?.heroStates?.[heroId]?.activities?.[period]?.activity ?? null;
		const next = current === requested ? null : requested;
		// Changing a made camp action lets it be made again: ask, then its
		// burned and made tags go back (`undoCampAction`).
		const done =
			state?.heroStates?.[heroId]?.activities?.[period]?.campActionDone;
		if (done && next !== current) {
			const name = foundry.utils.escapeHTML(
				game.actors.get(heroId)?.name ?? "",
			);
			const ok = await foundry.applications.api.DialogV2.confirm({
				window: { title: t("LITM.Ui.camping_reset_action_title") },
				content: `<p>${game.i18n.format("LITM.Ui.camping_reset_action_body", { name })}</p>`,
			});
			if (!ok) return;
		}
		await enqueueOp("activity", { heroId, period, activity: next });
	}

	static async #onCancel() {
		// Non-GM Cancel only closes their own window — it must NOT broadcast
		// `campingEnd`, which would tear down the session for everyone else.
		// Only the GM can actually discard the session.
		if (!game.user.isGM) {
			await LitmCampingScene.#instance?.close();
			return;
		}
		// Once begun, Cancel throws away the whole table's choices and the
		// campsite tags. Setup is the Narrator's private prep: no prompt.
		if (readState()?.phase === "active") {
			const confirmed = await foundry.applications.api.DialogV2.confirm({
				window: { title: t("LITM.Ui.camping_cancel_title") },
				content: `<p>${t("LITM.Ui.camping_cancel_confirm")}</p>`,
				modal: true,
			});
			if (!confirmed) return;
		}
		await LitmCampingScene.#runLifecycle("cancel");
	}

	/**
	 * Run a camp lifecycle action (Begin Camp, Pack Up, Cancel). These write
	 * the scene flag and story tags, so they must go through the same queue as
	 * every other edit: the active GM runs them. A second GM relays the action
	 * over the socket naming the camp's scene, and the active GM runs it on
	 * receipt. Confirmation stays with whoever clicked.
	 */
	static async #runLifecycle(action) {
		const scene = campScene();
		if (!ownsApplyQueue()) {
			Sockets.dispatch("campingLifecycle", { action, sceneId: scene?.id });
			return;
		}
		return LitmCampingScene.#performLifecycle(action, scene);
	}

	/** Resolves `false` when the action did not apply to the session's phase. */
	static #performLifecycle(action, scene) {
		switch (action) {
			case "begin-camp":
				return LitmCampingScene.#beginCamp(scene);
			case "pack-up":
				return LitmCampingScene.#packUp(scene);
			case "cancel":
				return LitmCampingScene.#cancelCamp(scene);
		}
	}

	static async #cancelCamp(scene) {
		// GM cancel = discard this session for the whole table. Read the state
		// first (closing releases the scene binding), then close (nulls the
		// singleton so the updateScene re-render hook short-circuits), then
		// clear the flag.
		const state = readState(scene);
		await LitmCampingScene.close();
		try {
			// Roll back any campsite effects created at Begin Camp. Some may
			// have been deleted since; only the live ones can be deleted.
			const createdIds = await liveStoryTagIds(
				state?.placeOfStay?.createdCampsiteEffectIds,
			);
			if (createdIds.length) {
				await ContentSources.deleteStoryTags(createdIds);
				getStoryTagSidebar()?.render?.();
				Sockets.dispatch("storyTagsRender", {});
			}
		} finally {
			// Whatever happens to the rollback, the session must not outlive
			// Cancel: a stuck flag reopens the same camp on every client. Via
			// the queue so an in-flight edit cannot recreate the flag after it,
			// and so a period still being applied is finished before its Rest
			// is put back from the stored state.
			await enqueueApply(async () => {
				try {
					const live = readState(scene);
					const skipped = await undoRest(
						live?.restUndo,
						readHiddenUndo(live?.campId),
					);
					clearHiddenUndo(live?.campId);
					if (skipped.length) {
						ui.notifications?.warn(
							game.i18n.format("LITM.Ui.camping_cancel_kept", {
								names: skipped.join(", "),
							}),
						);
					}
				} catch (err) {
					error(`Undoing camp Rest failed: ${err?.stack ?? err}`);
				} finally {
					await scene?.unsetFlag(FLAG_SCOPE, FLAG_PATH);
				}
			});
		}
	}

	static async #onPackUp() {
		if (!game.user.isGM) return;
		const confirmed = await foundry.applications.api.DialogV2.confirm({
			window: { title: t("LITM.Ui.camping_pack_up") },
			content: `${unreadyNotice(readState())}<p>${t("LITM.Ui.camping_pack_up_confirm")}</p>`,
			modal: true,
		});
		if (!confirmed) return;
		await LitmCampingScene.#runLifecycle("pack-up");
	}

	static async #packUp(scene) {
		// Claim the session. Running inside the apply queue means every edit
		// the players queued before clicking Pack Up has landed, so the state
		// we build from below is complete. Check-and-set is one step, so a
		// double click (or a second GM) cannot both get past it.
		//
		// Why the guard: applying is not idempotent. A retry after a partial
		// apply would rebuild operations from already-changed documents and
		// mark every Improve track and reduce every status a second time.
		const claim = await enqueueApply(async () => {
			const current = readState(scene);
			if (!current) return { status: "missing" };
			if (current.packingUp) return { status: "busy" };
			current.packingUp = true;
			await scene.setFlag(FLAG_SCOPE, FLAG_PATH, current);
			return { status: "claimed", state: current };
		});
		if (claim.status === "missing") {
			LitmCampingScene.close();
			return;
		}
		if (claim.status === "busy") {
			ui.notifications?.warn(t("LITM.Ui.camping_pack_up_in_progress"));
			return;
		}
		const { state } = claim;

		// Once `applyOperations` starts, the session can never be re-run: it is
		// closed and cleared whether the apply succeeds or not. A failure before
		// that point changed no hero or theme, so there the guard is released
		// and the GM can simply try again.
		let applying = false;
		try {
			// Sweep every scene effect this camp session introduced. Includes
			// both Begin Camp-time campsite tags and any tags/statuses added via
			// the sidebar during the active phase, all stamped with state.campId.
			if (state.campId) {
				const stale = (await ContentSources.getStoryTags()).filter(
					(e) => e.getFlag?.(FLAG_SCOPE, "campId") === state.campId,
				);
				if (stale.length) {
					await ContentSources.deleteStoryTags(stale.map((e) => e.id));
				}
			}

			const heroes = getCampingHeroes();
			const fellowshipActor = heroes
				.map((h) => h.system?.fellowshipActor)
				.find(Boolean);
			// As the camp view does: with the Threats section off, a threat
			// picked before the table turned it off stays out of the recap.
			const threatItems = LitmSettings.showCampingThreats
				? buildThreatsContext(state)
				: [];

			const { operations, recap } = buildOperations(state, {
				heroes,
				fellowshipActor,
				threatItems,
			});

			applying = true;
			await applyOperations(operations);

			const content = await foundry.applications.handlebars.renderTemplate(
				"systems/litmv2/templates/apps/camping/camping-recap.html",
				recap,
			);
			const speakerAlias = fellowshipActor
				? game.i18n.format("LITM.Ui.camping_speaker_fellowship", {
						name: fellowshipActor.name,
					})
				: t("LITM.Ui.camping_speaker_default");
			await foundry.documents.ChatMessage.create({
				content,
				speaker: { alias: speakerAlias },
			});
		} catch (err) {
			error(`Camp Pack Up failed: ${err?.stack ?? err}`);
			ui.notifications?.error(
				t(
					applying
						? "LITM.Ui.camping_pack_up_failed_partial"
						: "LITM.Ui.camping_pack_up_failed",
				),
			);
		} finally {
			if (applying) {
				// Close before unsetFlag — the latter fires updateScene, whose
				// handler re-renders #instance if still set. Closing first nulls
				// #instance. The unset goes through the queue so an in-flight
				// edit cannot recreate the flag behind it.
				await LitmCampingScene.close();
				clearHiddenUndo(state.campId);
				await enqueueApply(() => scene.unsetFlag(FLAG_SCOPE, FLAG_PATH));
			} else {
				await enqueueApply(async () => {
					const current = readState(scene);
					if (!current) return;
					current.packingUp = false;
					await scene.setFlag(FLAG_SCOPE, FLAG_PATH, current);
				});
			}
		}
	}

	static async #onBeginCamp() {
		if (!game.user.isGM) return;
		const result = await LitmCampingScene.#runLifecycle("begin-camp");
		if (result === false) {
			ui.notifications?.warn(t("LITM.Ui.camping_begin_already"));
		}
	}

	/**
	 * Flip the camping session from "setup" to "active":
	 *   1. Expire any scene tags the GM flagged in setup (Core Book p.179:
	 *      old camp tags don't survive into a new one unless you keep them).
	 *   2. Materialize the GM's campsite-tags string into real scene
	 *      effects so heroes can invoke them in camp action rolls.
	 *   3. Record the created effect ids on state so Cancel can roll them
	 *      back; the expired ids are *not* tracked for rollback — the GM
	 *      decided to drop them, and any new campsite tag could share a
	 *      name we'd then have to deduplicate.
	 *   4. Clear sceneTagsToExpire (the work is done) and flip phase.
	 *   5. Broadcast open so peers render the active phase.
	 */
	static async #beginCamp(scene) {
		// The whole step runs in the apply queue. Every setup edit queued before
		// it has landed, and a second Begin Camp (a double click, or a second
		// GM) waits behind the first and finds the camp already active, so the
		// campsite tags are created once. Returns `false` for that case.
		const began = await enqueueApply(async () => {
			const state = readState(scene);
			if (!state) return null;
			if (state.phase !== "setup") return false;

			// A tag the GM ticked may have been deleted since; only live ids can
			// be deleted, and a stale one must not block Begin Camp.
			const toExpire = await liveStoryTagIds(
				state.placeOfStay?.sceneTagsToExpire,
			);
			if (toExpire.length) {
				await ContentSources.deleteStoryTags(toExpire);
			}

			const campId = state.campId || foundry.utils.randomID();
			const entries = parseCampsiteEntries(state.placeOfStay?.campsiteTags);
			const stamp = { flags: { [FLAG_SCOPE]: { campId } } };
			const creationData = entries.map((entry) => {
				if (entry.type === "status_tag") {
					return {
						...statusTagEffect({
							name: entry.name,
							tiers: entry.system?.tiers,
						}),
						...stamp,
					};
				}
				return {
					...storyTagEffect({
						name: entry.name,
						isSingleUse: !!entry.system?.isSingleUse,
					}),
					...stamp,
				};
			});
			const created = creationData.length
				? ((await ContentSources.createStoryTags(creationData)) ?? [])
				: [];

			state.phase = "active";
			state.campId = campId;
			state.placeOfStay.createdCampsiteEffectIds = created
				.map((e) => e.id)
				.filter(Boolean);
			state.placeOfStay.sceneTagsToExpire = [];
			await scene.setFlag(FLAG_SCOPE, FLAG_PATH, state);
			return true;
		});
		if (began === null) return;
		if (!began) return false;
		// Peers bind to this scene, wherever they happen to be looking.
		Sockets.dispatch("campingOpen", { sceneId: scene.id });
		// Sidebar refresh so the new campsite tags appear immediately on
		// every client (Pack Up does the same; do it on Begin Camp too).
		getStoryTagSidebar()?.render?.();
		Sockets.dispatch("storyTagsRender", {});
	}

	/**
	 * Jump to a specific step via a timeline click. GM-only — players see
	 * the timeline as read-only markers. Free nav: every step is reachable
	 * regardless of completion state. Emits `litm.campingStepChanged` after
	 * the write so modules can react to the navigation.
	 */
	static async #onSetActiveStep(_event, target) {
		if (!game.user.isGM) return;
		const next = target.dataset.step;
		const state = readState();
		const from = state?.activeStep ?? null;
		if (!next || next === from) return;
		const order = stepOrder(state);
		const forward = order.indexOf(next) > order.indexOf(from);
		if (forward && !(await confirmUnready(state))) return;
		if (forward && !(await confirmSkippedRests(state, next))) return;
		if (forward && !(await confirmUnfinishedRests(state, next))) return;
		await enqueueOp("active-step", { value: next });
		Hooks.callAll("litm.campingStepChanged", { from, to: next });
	}

	/**
	 * Advance to the next step. Period 3's presence in the order depends
	 * on at least one hero opting in (see `stepOrder`), so this naturally
	 * skips over it when nobody has.
	 */
	static async #onNextStep() {
		if (!game.user.isGM) return;
		const state = readState();
		if (!state) return;
		const from = state.activeStep;
		const to = adjacentStep(state, "next");
		if (to === from) return;
		if (!(await confirmUnready(state))) return;
		if (!(await confirmUnfinishedRests(state, to))) return;
		await enqueueOp("active-step", { value: to });
		Hooks.callAll("litm.campingStepChanged", { from, to });
	}

	/** Step backwards; symmetric to #onNextStep. */
	static async #onPrevStep() {
		if (!game.user.isGM) return;
		const state = readState();
		if (!state) return;
		const from = state.activeStep;
		const to = adjacentStep(state, "prev");
		if (to === from) return;
		await enqueueOp("active-step", { value: to });
		Hooks.callAll("litm.campingStepChanged", { from, to });
	}

	static async #onToggleReady(_event, target) {
		const heroId = target.dataset.heroId;
		const state = readState();
		const ready = state?.heroStates?.[heroId]?.ready ?? false;
		await enqueueOp("ready", { heroId, on: !ready, step: state?.activeStep });
	}

	static async #onBackpackKeepAll(_event, target) {
		const { heroId, effectIds, kept } = target.dataset;
		await enqueueOp("backpack-kept-all", {
			heroId,
			effectIds: effectIds.split(","),
			kept: kept === "true",
		});
	}

	static async #onToggleThirdPeriod(_event, target) {
		const heroId = target.dataset.heroId;
		const state = readState();
		const current = state?.heroStates?.[heroId]?.thirdPeriodActive ?? false;
		await enqueueOp("third-period", { heroId, on: !current });
	}

	/**
	 * Create a fresh vignette item in the world-level Camping folder, open
	 * its sheet so the GM can fill in threat + consequences, and register
	 * it on the camping state. Only the GM authors threats.
	 */
	static async #onAddThreat() {
		if (!game.user.isGM) return;
		const folder = await getOrCreateCampingFolder();
		const created = await foundry.documents.Item.implementation.createDocuments(
			[
				{
					name: t("LITM.Ui.camping_threats_new"),
					type: "vignette",
					folder: folder?.id ?? null,
				},
			],
		);
		const vignette = created?.[0];
		if (!vignette?.id) return;
		await enqueueOp("threat-add", { itemId: vignette.id });
		vignette.sheet?.render(true);
	}

	static #onEditThreat(_event, target) {
		const itemId = target.dataset.itemId;
		const item = game.items?.get(itemId);
		item?.sheet?.render(true);
	}

	static #onOpenSheet(_event, target) {
		const heroId = target.dataset.heroId;
		const actor = game.actors?.get(heroId);
		actor?.sheet?.render(true);
	}

	static async #onRemoveThreat(_event, target) {
		if (!game.user.isGM) return;
		const itemId = target.dataset.itemId;
		if (!itemId) return;
		await enqueueOp("threat-remove", { itemId });
	}

	static async #onRestTierDelta(_event, target) {
		const heroId = target.dataset.heroId;
		const period = Number(target.dataset.period);
		const statusId = target.dataset.statusId;
		const maxTier = Number(target.dataset.maxTier);
		const delta = Number(target.dataset.delta);
		if (!heroId || !statusId || !Number.isFinite(period)) return;
		await enqueueOp("rest-tier-delta", {
			heroId,
			period,
			statusId,
			maxTier,
			delta,
		});
	}

	static #onLaunchCampRoll(_event, target) {
		const heroId = target.dataset.heroId;
		const period = Number(target.dataset.period);
		const actor = game.actors.get(heroId);
		if (!actor) return;
		const state = readState();
		if (state?.heroStates?.[heroId]?.activities?.[period]?.campActionDone)
			return;
		// One request at a time: the Hero has one roll window, and approving
		// one request resets it, whichever period the other was for.
		if (awaitingNarrator(heroId, "campAction")) {
			ui.notifications?.info(t("LITM.Ui.camping_launch_roll_pending"));
			return;
		}
		const sheet = actor.sheet;
		// rollDialogInstance lazily creates — don't early-return on missing dialog.
		const dialog = sheet?.rollDialogInstance;
		if (!dialog) return;
		const bonus = state ? sojournPowerBonus(state) : 0;
		dialog.setCampAction({ sojournBonus: bonus, period });
		if (typeof sheet.renderRollDialog === "function") sheet.renderRollDialog();
		else if (!dialog.rendered) dialog.render(true);
	}

	/**
	 * Wire socket-receive hooks to render/refresh/close in response to other clients.
	 * Called once from system bootup.
	 */
	static registerSocketHooks() {
		// Stamp every story/status tag created in the scene story-tag pack
		// during an active camp session with the session's campId, so Pack
		// Up can later sweep them in one shot. Local hook only — the GM is
		// the canonical creator (sidebar adds + sockets both route here),
		// so a single stamp suffices for the table.
		Hooks.on("preCreateActiveEffect", (effect, _data, _options, _userId) => {
			if (!game.user.isGM) return;
			if (effect.pack !== "world.litmv2-story-tags") return;
			const state = readState();
			if (state?.phase !== "active" || !state.campId) return;
			if (effect.getFlag?.(FLAG_SCOPE, "campId")) return;
			effect.updateSource({
				[`flags.${FLAG_SCOPE}.campId`]: state.campId,
			});
		});

		// A backpack tag made during the camp (a camp action's crafted potion,
		// say) goes into the next adventure: Pack Up keeps it unless the player
		// unticks it ("To keep the benefits of expired story tags going forward,
		// you must recreate them, either during your camping or sojourn, or
		// later"). One client writes it, the queue's owner,
		// as the Narrator, so a hero who pressed Ready still gets it.
		Hooks.on("createActiveEffect", (effect) => {
			if (!ownsApplyQueue() || effect.type !== "story_tag") return;
			const backpack = effect.parent;
			const hero = backpack?.parent;
			if (backpack?.type !== "backpack" || !hero) return;
			const state = readState();
			if (state?.phase !== "active" || state.packingUp) return;
			if (!getCampingHeroes().some((h) => h.id === hero.id)) return;
			enqueueOp("backpack-kept", {
				heroId: hero.id,
				effectId: effect.id,
				kept: true,
			});
		});

		// A copied or imported scene must not bring a running camp along: it
		// would be a second session with the same campId, whose Pack Up sweeps
		// the original's campsite tags.
		Hooks.on("preCreateScene", (scene) => {
			if (!scene.flags?.[FLAG_SCOPE]?.[FLAG_PATH]) return;
			scene.updateSource({ [`flags.${FLAG_SCOPE}.${FLAG_PATH}`]: _del });
		});

		// The roller's client: a camp action that landed is done.
		Hooks.on("litm.roll", (roll) => {
			const { type, actorId, campPeriod } = roll?.litm ?? {};
			if (type !== "campAction") return;
			// Done first: the log only takes a slot that is done (`addCampUndo`).
			markCampActionDone(actorId, campPeriod);
			recordCampUndo(actorId, campRollUndo(roll.litm), campPeriod);
		});
		Hooks.on("litm.camping.open", ({ sceneId } = {}) => {
			LitmCampingScene.open({ sceneId });
		});
		Hooks.on(
			"litm.camping.saveOp",
			async ({ key, payload, sceneId, senderId }) => {
				// Exactly one GM applies the op, matching scratchEffect /
				// storyTagsUpdate. With every GM applying it, `rest-tier-delta`
				// (which computes from the persisted value) double-applies.
				if (game.user !== game.users.activeGM) return;
				// The op names the scene its sender's camp lives on, which need not
				// be the one this GM is viewing. A sender that predates the scene id
				// gets the old behaviour; a scene that is gone drops the op.
				// (`null`, not `undefined`: a default parameter would swap it for
				// the viewed scene.)
				const scene = sceneId
					? (game.scenes?.get(sceneId) ?? null)
					: campScene();
				const sender = game.users.get(senderId) ?? null;
				await applyOpOnGM(key, payload, scene, !!sender?.isGM, sender);
			},
		);
		Hooks.on("litm.camping.lifecycle", async ({ action, sceneId } = {}) => {
			// A second GM relays Begin Camp / Pack Up / Cancel here so they run
			// in the active GM's queue, never beside it. Same single-applier
			// rule as saveOp; the action names the camp's scene because this
			// client may be looking at another, or have no camp window open.
			if (game.user !== game.users.activeGM) return;
			const scene = sceneId ? game.scenes?.get(sceneId) : null;
			if (!scene) return;
			try {
				const result = await LitmCampingScene.#performLifecycle(action, scene);
				// No warning here: the GM who clicked is on another client.
				if (result === false) warn(`Camp ${action} ignored: already begun.`);
			} catch (err) {
				error(`Camp ${action} failed: ${err?.stack ?? err}`);
			}
		});
		Hooks.on("litm.camping.end", () => {
			LitmCampingScene.close({ fromSocket: true });
		});
		// Re-render when our scene flag changes, regardless of who wrote it.
		Hooks.on("updateScene", (scene, changes) => {
			if (scene.id !== campScene()?.id) return;
			if (
				!foundry.utils.hasProperty(changes, `flags.${FLAG_SCOPE}.${FLAG_PATH}`)
			)
				return;
			LitmCampingScene.#instance?.render();
		});
		// Re-render when a vignette referenced by Threats is edited — the
		// state stores ids, so name/threat/consequences edits don't trigger
		// the scene-flag hook above. Cheap-guard: bail out if camp isn't open.
		Hooks.on("updateItem", (item) => {
			if (!LitmCampingScene.#instance) return;
			if (item.type !== "vignette") return;
			const ids = readState()?.placeOfStay?.threats ?? [];
			if (!ids.includes(item.id)) return;
			LitmCampingScene.#instance.render();
		});
		// Re-render when a hero's or the Fellowship's tags, statuses or themes
		// change mid-camp (scratched, recovered, renamed elsewhere) — the camp
		// reads them live but nothing else tells it to redraw. Debounced: one
		// roll or Rest touches many effects at once.
		const refresh = foundry.utils.debounce(
			() => LitmCampingScene.#instance?.render(),
			100,
		);
		// Only the actors on the camp page: the camping heroes and the
		// Fellowship. Every redraw drops text still being typed into a camp
		// field, so a change on an unrelated hero must not trigger one.
		const campActor = (doc) => {
			const actor = doc?.documentName === "Actor" ? doc : doc?.parent;
			if (actor?.documentName === "Item") return campActor(actor);
			if (!actor) return false;
			if (actor.type === ACTOR_TYPES.fellowship) return true;
			return getCampingHeroes().some((h) => h.id === actor.id);
		};
		for (const event of ["create", "update", "delete"]) {
			Hooks.on(`${event}ActiveEffect`, (effect) => {
				if (LitmCampingScene.#instance && campActor(effect.parent)) refresh();
			});
			Hooks.on(`${event}Item`, (item) => {
				if (LitmCampingScene.#instance && campActor(item.parent)) refresh();
			});
		}
	}
}
