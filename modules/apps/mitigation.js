/**
 * Pure helpers for the Reaction (mitigate) flow. A "mitigation context"
 * describes the consequence a player is reacting to:
 *   { effects: {kind:"status"|"story", name, tier?}[], sourceLabel, targetActorId }
 * It rides on the consequence chat card (flags.litmv2.consequence), is carried
 * into the roll dialog, and persists on the reaction roll (roll.litm.mitigation)
 * so the post-reaction Spend Power menu can pre-target the inflicted effects.
 */

/** "wounded-2 · tangled" — statuses show their tier, story tags don't. */
export function formatMitigationEffects(effects = []) {
	return effects
		.map((e) =>
			e.kind === "status" && e.tier ? `${e.name}-${e.tier}` : e.name,
		)
		.join(" · ");
}

/** Localized banner line for the mitigate dialog. "" when no context. */
export function mitigationBannerText(mitigation) {
	if (!mitigation) return "";
	const hasEffects = !!mitigation.effects?.length;
	// A Reaction to narrated Consequences names nothing.
	if (!hasEffects && !mitigation.sourceLabel) return "";
	const base = hasEffects
		? game.i18n.format("LITM.Actions.reacting_to", {
				effects: formatMitigationEffects(mitigation.effects),
			})
		: game.i18n.localize("LITM.Actions.reacting_to_consequences");
	if (!mitigation.sourceLabel) return base;
	return `${base} ${game.i18n.format("LITM.Actions.reacting_from", {
		source: mitigation.sourceLabel,
	})}`;
}

/**
 * What to pre-select in the post-reaction Spend Power menu.
 * Both effect kinds carry the owner (the actor the consequence landed on):
 * `reduce_status` and `scratch_tag` are multi-owner pickers, so the preselect
 * matches rows by name + owner even when reacting on behalf of a
 * story-theme/fellowship.
 */
export function mitigationPreselect(mitigation, _rollingActorId) {
	if (!mitigation) return null;
	const effects = mitigation.effects ?? [];
	return {
		statuses: effects
			.filter((e) => e.kind === "status")
			.map((e) => ({ name: e.name, tier: e.tier ?? null })),
		statusOwnerId: mitigation.targetActorId ?? null,
		tags: effects.filter((e) => e.kind === "story").map((e) => e.name),
		tagOwnerId: mitigation.targetActorId ?? null,
	};
}

/**
 * Uuids of every tag and status the action invoked (Core Book p.162): they
 * already played their part in the Consequences, so the Reaction that
 * immediately follows can't invoke them again ("no double dip").
 * @param {object|null|undefined} litm  The action roll's `roll.litm`
 * @returns {string[]}
 */
export function actionTagUuids(litm) {
	if (!litm) return [];
	const lists = [
		litm.scratchedTags,
		litm.powerTags,
		litm.weaknessTags,
		litm.positiveStatuses,
		litm.negativeStatuses,
	];
	return [
		...new Set(
			lists
				.flatMap((l) => l ?? [])
				.map((t) => t.uuid)
				.filter(Boolean),
		),
	];
}

/**
 * The Reaction to a roll card itself, for Consequences the Narrator only
 * narrated: nothing recorded to lessen, but the action's tags still can't
 * be invoked again.
 * @param {object|null|undefined} litm  The action roll's `roll.litm`
 */
export function reactionContextFromRoll(litm) {
	if (!litm) return null;
	return {
		effects: [],
		sourceLabel: "",
		targetActorId: litm.actorId ?? null,
		usedTagIds: actionTagUuids(litm),
	};
}

/** Roll types whose Consequences a Reaction answers, and the results that carry them. */
const REACTABLE_TYPES = new Set(["quick", "tracked"]);
const CONSEQUENCE_OUTCOMES = new Set(["consequences", "snc"]);

/**
 * Whether a roll's card offers a Reaction: a single-Hero Quick or Detailed
 * roll whose result carries Consequences.
 * @param {object|undefined} litm  The roll's `roll.litm`
 * @param {string|undefined} outcomeLabel
 */
export function rollOffersReaction(litm, outcomeLabel) {
	return (
		!!litm &&
		REACTABLE_TYPES.has(litm.type) &&
		!litm.participantIds?.length &&
		game.actors?.get(litm.actorId)?.type !== "fellowship" &&
		// 7-9, 6-, or a pushed 10+.
		CONSEQUENCE_OUTCOMES.has(outcomeLabel)
	);
}
