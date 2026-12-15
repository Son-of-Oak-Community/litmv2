import { resolveEffect } from "../../active-effects/effect-queries.js";
import { scratchOnce } from "../../active-effects/scratchable-mixin.js";
import { gainImprovement } from "../../actor/hero/hero-data.js";
import { warn } from "../../logger.js";
import { FLAGS, IMPROVE_MARKING_TAG_TYPES } from "../../system/config.js";
import { ContentSources } from "../../system/content-sources.js";
import { LitmSettings } from "../../system/settings.js";
import { Sockets } from "../../system/sockets.js";
import { localize as t } from "../../utils.js";
import { LitmRoll } from "./roll.js";
import { canInitiateRoll } from "./roll-authority.js";
import { pendingSacrifice, recordPendingSacrifice } from "./sacrifice-price.js";

/**
 * Roll execution + post-roll bookkeeping, lifted out of the dialog so the
 * roll pipeline is reusable (e.g. GM-approved rolls dispatched via socket)
 * and the dialog itself stays focused on UI state.
 */

/**
 * Build a preview shape from a raw tags payload — filtered tag buckets,
 * total power, and the tooltip data used by both the chat-card render and
 * the GM moderation card. Single source of truth: any new surface that
 * needs to display "what the roll would be" should call this rather than
 * re-invoking `filterTags` + `calculatePower` itself.
 *
 * @param {object} args
 * @param {object} args.tags         Selection payload from the roll dialog
 * @param {number} [args.modifier=0]
 * @param {number} [args.might=0]
 * @returns {{ tags: object, totalPower: number, tooltipData: object, hasTooltipData: boolean }}
 */
export function buildRollPreview({ tags, modifier = 0, might = 0 }) {
	const filtered = LitmRoll.filterTags(tags);
	const { totalPower } = LitmRoll.calculatePower({
		...filtered,
		modifier,
		might,
	});
	return {
		tags: filtered,
		totalPower,
		tooltipData: { ...filtered, modifier, might },
		hasTooltipData:
			filtered.scratchedTags.length > 0 ||
			filtered.powerTags.length > 0 ||
			filtered.weaknessTags.length > 0 ||
			filtered.positiveStatuses.length > 0 ||
			filtered.negativeStatuses.length > 0 ||
			!!modifier,
	};
}

/**
 * Resolve the formula for a given roll request, honouring any
 * `CONFIG.litmv2.roll.formula` override.
 */
export function resolveRollFormula(args) {
	const { type } = args;
	// Sacrifice rolls add no Power — only the number the Narrator may tell
	// the roller to add (p.159).
	const defaultFormula =
		type === "sacrifice"
			? "2d6 + @sacrificeBonus"
			: "2d6 + (@scratchedValue + @powerValue + @positiveStatusValue - @weaknessValue - @negativeStatusValue + @modifier + @mightOffset + @tradePower)";

	return typeof CONFIG.litmv2.roll.formula === "function"
		? CONFIG.litmv2.roll.formula(args)
		: CONFIG.litmv2.roll.formula || defaultFormula;
}

/**
 * Execute a Legend in the Mist roll. Posts a chat message and runs
 * post-roll side effects (scratch used tags, gain improvements, broadcast
 * sockets). Returns the chat message document.
 *
 * @param {object} args
 * @returns {Promise<ChatMessage|undefined>}
 */
export function executeRoll({
	actorId,
	tags,
	title,
	type,
	speaker,
	modifier = 0,
	might = 0,
	tradePower = 0,
	sacrificeLevel,
	sacrificeThemeId,
	sacrificeStatusName,
	sacrificeBonus = 0,
	actionUuid = null,
	mitigation = null,
	participantIds = [],
	syncSession = null,
	campPeriod = null,
	spendHalf = false,
}) {
	if (type === "sacrifice") {
		// One price at a time (p.159). The dialog refuses this too, but an
		// approved roll arrives here without it and would overwrite the debt.
		const hero = game.actors.get(actorId);
		if (pendingSacrifice(hero)) {
			ui.notifications?.warn(
				game.i18n.format("LITM.Ui.sacrifice_unpaid_new", { name: hero.name }),
			);
			return;
		}
		// A Sacrifice adds no Power: nothing is invoked, burned or used up,
		// and the card must not list a Might the dice never got.
		tags = [];
		modifier = might = tradePower = 0;
	}
	tags = LitmRoll.captureConcealment(tags);
	const {
		scratchedTags,
		powerTags,
		weaknessTags,
		positiveStatuses,
		negativeStatuses,
	} = LitmRoll.filterTags(tags);

	const {
		scratchedValue,
		powerValue,
		weaknessValue,
		positiveStatusValue,
		negativeStatusValue,
		totalPower,
		mightOffset,
	} = LitmRoll.calculatePower({
		scratchedTags,
		powerTags,
		weaknessTags,
		positiveStatuses,
		negativeStatuses,
		modifier: Number(modifier) || 0,
		might,
	});

	// An approved camp action spent at half Power instead of rolled: no dice,
	// no card; the spend opens on the roller's client.
	if (spendHalf)
		return spendHalfPower({ actorId, totalPower, campPeriod, syncSession });

	sacrificeBonus =
		type === "sacrifice" ? Math.trunc(Number(sacrificeBonus)) || 0 : 0;
	const formula = resolveRollFormula({
		type,
		sacrificeBonus,
		scratchedTags,
		powerTags,
		weaknessTags,
		positiveStatuses,
		negativeStatuses,
		scratchedValue,
		powerValue,
		weaknessValue,
		positiveStatusValue,
		negativeStatusValue,
		totalPower,
		actorId,
		title,
		modifier,
		might,
		mightOffset,
	});

	const actor = game.actors.get(actorId);
	if (
		Hooks.call("litm.preRoll", {
			tags,
			formula,
			modifier,
			power: totalPower,
			actor,
		}) === false
	) {
		return;
	}

	const roll = new game.litmv2.LitmRoll(
		formula,
		{
			scratchedValue,
			powerValue,
			positiveStatusValue,
			weaknessValue,
			negativeStatusValue,
			modifier: Number(modifier) || 0,
			mightOffset,
			tradePower: Number(tradePower) || 0,
			sacrificeBonus,
		},
		{
			actorId,
			title,
			type,
			scratchedTags,
			powerTags,
			weaknessTags,
			positiveStatuses,
			negativeStatuses,
			speaker,
			totalPower,
			modifier,
			might,
			mightOffset,
			tradePower: Number(tradePower) || 0,
			sacrificeLevel,
			sacrificeThemeId,
			sacrificeStatusName,
			sacrificeBonus,
			mitigation,
			// Acting Together (p.157): the outcome affects the entire group, so
			// the card remembers who was in it. The GM apply flow reads this to
			// pre-select the participants as targets.
			participantIds,
			// The camp slot this camp action fills; the camp marks it done.
			campPeriod,
		},
	);

	return roll
		.toMessage({
			speaker,
			flavor: title || roll.flavor,
			flags: actionUuid ? { litmv2: { actionUuid } } : undefined,
		})
		.then(async (res) => {
			Hooks.callAll("litm.roll", roll, res);
			const actor = game.actors.get(actorId);
			// The price is owed from the moment the dice land (p.159), on the Hero
			// rather than the card, so clearing chat does not cancel it.
			if (type === "sacrifice")
				await recordPendingSacrifice(actor, roll, res)?.catch(console.error);
			// The card is already posted. A bookkeeping failure (a scratch the
			// roller can't write, say) must not skip the reset below, or the dialog
			// stays open and armed and Roll posts a second card for the same roll.
			await processPostRollEffects({
				actor,
				roll,
				res,
				scratchedTags,
				powerTags,
				weaknessTags,
			}).catch(console.error);
			resetAfterRoll(res.rolls[0]?.actor?.sheet, actorId, syncSession);
			return res;
		});
}

/** Clear the roll window that made this roll, here and at the table. */
function resetAfterRoll(sheet, actorId, syncSession) {
	// An approval may finish after the actor has started another roll.
	// Its bookkeeping belongs to this result, not that newer draft.
	if (
		!syncSession ||
		(sheet?.hasRollDialog &&
			sheet.rollDialogInstance.syncSession === syncSession)
	)
		sheet?.resetRollDialog();
	Sockets.dispatch("resetRollDialog", { actorId, syncSession });
}

/**
 * Spend half a camp action's Power, rounded up, instead of rolling (p.181).
 * Marks the camp slot done and clears the roll window, as a roll would.
 */
async function spendHalfPower({
	actorId,
	totalPower,
	campPeriod,
	syncSession,
}) {
	const actor = game.actors.get(actorId);
	if (!actor) return;
	if (totalPower < 1) {
		ui.notifications?.warn(t("LITM.Ui.camping_spend_half_no_power"));
		return;
	}
	const { markCampActionDone } = await import("../camping/camping-scene.js");
	markCampActionDone(actorId, campPeriod);
	resetAfterRoll(actor.sheet, actorId, syncSession);
	const { SpendPowerApp } = await import("../spend-power.js");
	new SpendPowerApp({
		actorId,
		power: Math.ceil(totalPower / 2),
		campAction: true,
		campPeriod,
	}).render(true);
}

/**
 * Ask the active GM to scratch a tag this client can't write. With no GM
 * online the request would reach nobody, so say so instead of dropping it.
 * @param {object} tag
 * @param {string} event  The GM relay socket event
 * @param {object} data
 */
function relayScratch(tag, event, data) {
	if (game.users.activeGM) return Sockets.dispatch(event, data);
	// A tag the Narrator invoked from a concealed source, or hid, stays unnamed.
	const hidden =
		tag.concealedAtRoll ||
		tag.effectHiddenAtRoll ||
		foundry.utils.fromUuidSync(tag.uuid ?? "", { strict: false })?.system
			?.isHidden;
	const name = hidden ? t("LITM.Ui.roll_concealed_tag") : tag.name;
	ui.notifications.warn(
		game.i18n.format("LITM.Ui.scratch_needs_narrator", { tag: name }),
	);
}

/**
 * The tags a roll scratches once it lands: the burned one (only the first,
 * the burn cap of p.158; the dialog also blocks a second) and every
 * single-use tag it invoked. Camp actions log the same list for Cancel.
 */
export function tagsToScratch({
	scratchedTags = [],
	powerTags = [],
	weaknessTags = [],
}) {
	return [
		...scratchedTags.slice(0, 1),
		...[...powerTags, ...weaknessTags].filter(
			(tag) => tag.system?.isSingleUse ?? tag.isSingleUse,
		),
	];
}

/**
 * Apply post-roll side effects: scratch used tags, gain improvements,
 * update roll JSON. Pure of UI concerns.
 */
export async function processPostRollEffects({
	actor,
	roll,
	res,
	scratchedTags,
	powerTags,
	weaknessTags,
}) {
	const scratchTag = async (tag) => {
		if (actor) {
			const effect = resolveEffect(tag.id, actor, { fellowship: true });
			if (effect) {
				await scratchOnce(effect);
				return;
			}
		}
		// Scene tags live in the world story-tag pack. Players can't write
		// to the pack, so they route through the GM-mediated sidebar socket.
		if (tag.uuid?.startsWith("Compendium.")) {
			const update = [{ _id: tag._id, "system.isScratched": true }];
			if (game.user.isGM) await ContentSources.updateStoryTags(update);
			else
				relayScratch(tag, "storyTagsUpdate", {
					operation: "updateTags",
					data: update,
				});
			return;
		}
		// Ally tags — owner-picked from the Allies tab or helper-contributed —
		// live on another hero. Scratch directly when this client owns the
		// parent document; otherwise ask the active GM via socket.
		const effect = tag.uuid ? foundry.utils.fromUuidSync(tag.uuid) : null;
		if (effect) {
			if (effect.isOwner) await scratchOnce(effect);
			else relayScratch(tag, "scratchEffect", { uuid: tag.uuid });
			return;
		}
		// Diagnostic: a tag came back from the dialog but neither the rolling
		// actor/fellowship lookup nor the uuid path could locate the live
		// document — this is the path the fellowship-title-tag bug report
		// hits. Logging the shape lets a repro session show whether the tag
		// is missing an id/uuid, the fellowship lookup is short-circuiting,
		// or allApplicableEffects just isn't yielding it.
		warn("post-roll scratchTag: effect not resolved", {
			tagId: tag.id,
			tagUuid: tag.uuid,
			tagType: tag.type,
			tagName: tag.name,
			actorId: actor?.id ?? null,
			fellowshipId: actor?.system?.fellowshipActor?.id ?? null,
		});
	};

	if (!actor?.system) return;

	for (const tag of tagsToScratch({ scratchedTags, powerTags, weaknessTags }))
		await scratchTag(tag);
	roll.options.isScratched = true;

	// World setting: tables that house-rule when Improve is marked can turn
	// off the automatic marking for invoked weakness/relationship tags. The
	// chat card then offers a manual "Mark Improve" button instead — see
	// `canMarkImprove` in LitmRoll#render and `_handleMarkImprove`.
	const realWeaknessTags = LitmSettings.autoMarkImprove
		? weaknessTags.filter((t) => IMPROVE_MARKING_TAG_TYPES.has(t.type))
		: [];
	for (const tag of realWeaknessTags) {
		await gainImprovement(actor, tag);
	}
	roll.options.gainedExp = LitmSettings.autoMarkImprove;

	if (scratchedTags.length > 0 || realWeaknessTags.length > 0) {
		await res.update({ rolls: [roll.toJSON()] });
	}
}

/**
 * Each Fellowship's roll presence flag as a Narrator last wrote it, by actor
 * id: the server attests every write's author, and `guardFellowshipSeat`
 * keeps this current. Whether a Fellowship roll is a Narrator's call is read
 * from here, never from the flag a player may just have rewritten.
 * @type {Map<string, object|null>}
 */
export const narratorSeats = new Map();

/** A flag that can stand as a Fellowship's Narrator-written one. */
export function plausibleFellowshipSeat(flag) {
	if (!flag) return null;
	// A called Fellowship roll is always a Narrator's to hold.
	if (flag.narrator && !game.users?.get(flag.ownerId)?.isGM) return null;
	return flag;
}

/**
 * An actor's roll presence flag (`rollDialogOwner`), if it is one to trust.
 * Read it through here, never with `getFlag` directly.
 *
 * Every player owns the Fellowship, so any of them can write its flag. A
 * Narrator-called roll on the Fellowship (Acting Together) is always held by
 * a Narrator — `openSharedRoll` resolves no player owners for it, and nothing
 * moves that seat to a player. So while a Narrator's call is live
 * (`narratorSeats`), its seat is the one they wrote, whatever the flag says
 * now — even a flag a player rewrote as an ordinary roll — and the active
 * Narrator puts the flag back (`guardFellowshipSeat`). A called seat naming a
 * player is never trusted. A Hero's flag can only be written by its own
 * player and the Narrator, who may hold its seat anyway.
 *
 * @param {Actor} actor
 * @returns {object|null}
 */
export function readRollSeat(actor) {
	const flag = actor?.getFlag?.("litmv2", FLAGS.rollDialogOwner) ?? null;
	if (actor?.type !== "fellowship") return flag;
	const call = narratorSeats.get(actor.id);
	if (call?.narrator) return call;
	return plausibleFellowshipSeat(flag);
}

/**
 * Determine ownership state for the roll dialog. Pure logic — used by both
 * the dialog itself and the hero sheet to decide whether the open-dialog
 * action should claim ownership or render in viewer mode.
 *
 * @param {Actor} actor - The hero actor
 * @param {string} userId - The current user's ID
 * @returns {{ isOwner: boolean, gmAsViewer: boolean, activeOwnerId: string|null }}
 */
export function resolveRollDialogOwnership(actor, userId) {
	const activeOwnerId = readRollSeat(actor)?.ownerId || null;
	const activeOwner = activeOwnerId ? game.users.get(activeOwnerId) : null;
	const hasActorPermission =
		game.user.isGM || actor.testUserPermission(game.user, "OWNER");
	const hasPlayerOwner = game.users.some(
		(u) => !u.isGM && actor.testUserPermission(u, "OWNER"),
	);
	const gmAsViewer =
		game.user.isGM &&
		hasPlayerOwner &&
		!!activeOwnerId &&
		!activeOwner?.isGM &&
		!!activeOwner?.active;
	const isOwner =
		!gmAsViewer &&
		(activeOwnerId === userId ||
			(!activeOwnerId && hasActorPermission) ||
			(!activeOwner?.active && hasActorPermission) ||
			(activeOwner?.isGM && hasActorPermission));
	// `!!`: with no seat taken the last clause is undefined, not false.
	return { isOwner: !!isOwner, gmAsViewer, activeOwnerId };
}

/**
 * Whether this client may start a roll of its own accord.
 *
 * The `player_initiated_rolls` world setting lets a table put the Narrator in
 * charge of when dice come out (Core Book p.269). This gate covers the
 * *instigating* entry points only — the hero sheet's Roll button, clicking a
 * tag on a sheet to start a roll, rolling an Action from the browser, and the
 * roll keybinding. Joining someone else's open roll, taking a Narrator's
 * Call, reacting to a Consequence, camp actions, and Sacrifice all stay open:
 * none of them decide that a roll happens.
 *
 * @param {User} [user]
 * @returns {boolean}
 */
export function canUserInitiateRoll(user = game.user) {
	return canInitiateRoll({
		isGM: user?.isGM ?? false,
		playerInitiatedRolls: LitmSettings.playerInitiatedRolls,
	});
}

/**
 * Gate an instigating entry point, warning the user when the table routes
 * rolls through the Narrator. Returns true when the caller should stop.
 * @returns {boolean}
 */
export function blockPlayerInitiatedRoll() {
	if (canUserInitiateRoll()) return false;
	ui.notifications?.info(t("LITM.Ui.narrator_call_player_rolls_disabled"));
	return true;
}
