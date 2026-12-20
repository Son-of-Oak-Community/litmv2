import { resolveTagActorId } from "../../active-effects/effect-queries.js";
import { maxStatusTier } from "../../active-effects/status-tag-data.js";
import { graceBonusLabel } from "../../actor/hero/secret-grace.js";
import {
	BURN_POWER,
	IMPROVE_MARKING_TAG_TYPES,
	ROLL_TYPES,
} from "../../system/config.js";
import { LitmSettings } from "../../system/settings.js";
import { localize as t } from "../../utils.js";
import { rollOffersReaction } from "../mitigation.js";
import { StoryTagsStore } from "../story-tags/story-tags-store.js";
import { isTagConcealed, maskConcealedTags } from "./concealment.js";
import { sacrificeThemeView } from "./sacrifice-price.js";

export class LitmRoll extends foundry.dice.Roll {
	static CHAT_TEMPLATE = "systems/litmv2/templates/chat/message.html";
	static TOOLTIP_TEMPLATE =
		"systems/litmv2/templates/chat/message-tooltip.html";

	get litm() {
		return this.options || {};
	}

	get actor() {
		return game.actors.get(this.litm.actorId);
	}

	get speaker() {
		const actor = this.actor;
		return { alias: actor?.name || t("LITM.Ui.unknown_hero") };
	}

	get flavor() {
		const cfg = ROLL_TYPES[this.litm.type] ?? ROLL_TYPES.quick;
		const key = cfg.flavor(this);
		return key.includes(" ")
			? key
					.split(" ")
					.map((k) => t(k))
					.join(" ")
			: t(key);
	}

	get effect() {
		const cfg = ROLL_TYPES[this.litm.type] ?? ROLL_TYPES.quick;
		return cfg.effect(this);
	}

	get power() {
		const { label: outcome } = this.outcome;
		const cfg = ROLL_TYPES[this.litm.type] ?? ROLL_TYPES.quick;

		if (!cfg.hasPower) return null;

		if (outcome === "consequences") return 0;

		let totalPower = Math.max(this.litm.totalPower, 1);

		const tradePower = this.litm.tradePower || 0;
		if (tradePower) {
			totalPower = Math.max(totalPower - tradePower, 1);
		}

		if (this.litm.type === "mitigate" && outcome === "success") {
			totalPower += 1;
		}

		if (this.litm.pushed) {
			totalPower += 1;
		}

		return totalPower;
	}

	get outcome() {
		const { resolver } = CONFIG.litmv2.roll;
		if (typeof resolver === "function") return resolver(this);

		const cfg = ROLL_TYPES[this.litm.type] ?? ROLL_TYPES.quick;
		if (cfg.outcome) return cfg.outcome(this);

		const diceTotal = this.dice.reduce((sum, die) => sum + die.total, 0);

		if (diceTotal === 2) {
			return { label: "consequences", description: "LITM.Ui.roll_failure" };
		}

		if (diceTotal === 12 || this.total > 9) {
			if (this.litm.pushed) {
				const great = this.litm.type === "quick";
				return {
					label: "snc",
					description: great
						? "LITM.Ui.roll_great_success_consequence"
						: "LITM.Ui.roll_consequence",
					pushed: true,
					great,
				};
			}
			return { label: "success", description: "LITM.Ui.roll_success" };
		}

		if (this.total >= 7) {
			return { label: "snc", description: "LITM.Ui.roll_consequence" };
		}

		return { label: "consequences", description: "LITM.Ui.roll_failure" };
	}

	#getSacrificeTheme() {
		const themeId = this.litm.sacrificeThemeId;
		if (!themeId) return null;
		const theme = this.actor?.items?.get(themeId);
		return theme?.name ? sacrificeThemeView(theme) : null;
	}

	get modifier() {
		return this.options.modifier || 0;
	}

	async render({
		template = this.constructor.CHAT_TEMPLATE,
		isPrivate = false,
	} = {}) {
		if (!this._evaluated) await this.evaluate();

		const chatData = {
			actor: this.actor,
			formula: isPrivate ? "???" : this.formula.replace(/\s\+0/, ""),
			flavor: isPrivate ? null : this.flavor,
			outcome: isPrivate ? "???" : this.outcome,
			power: isPrivate ? "???" : this.power,
			result: isPrivate ? "???" : this.result,
			title: this.litm.title || this.flavor,
			tooltip: isPrivate ? "" : await this.getTooltip(),
			total: isPrivate ? "" : Math.round(this.total * 100) / 100,
			type: this.litm.type,
			effect: this.effect,
			modifier: isPrivate ? "???" : this.modifier,
			tradePower: this.litm.tradePower || 0,
			sacrificeLevel: this.litm.sacrificeLevel || null,
			// The Narrator's Secret Grace on a Sacrifice (p.159), signed; empty at 0.
			sacrificeBonus: this.litm.sacrificeBonus
				? `${this.litm.sacrificeBonus > 0 ? "+" : ""}${this.litm.sacrificeBonus}`
				: "",
			// Rendered per viewer: the Narrator's Secret Grace is a bonus to players.
			sacrificeBonusLabel: graceBonusLabel(),
			sacrificeTheme: this.#getSacrificeTheme(),
			// Grave's price is "a status at the tier that kills you", which
			// tracks the world's track depth rather than a fixed 6.
			maxStatusTier: maxStatusTier(),
			user: game.user.id,
			isOwner: game.user.isGM || this.actor?.isOwner,
			canSpendPower:
				["tracked", "mitigate", "campAction"].includes(this.litm.type) &&
				(this.outcome.label === "success" || this.outcome.label === "snc") &&
				this.power > 0,
			// With automatic Improve marking disabled, offer the manual button
			// for rolls that invoked a weakness/relationship tag. `gainedExp`
			// doubles as the already-marked latch: the auto path persists it
			// as true, and the button's click handler sets it on use.
			canMarkImprove:
				!LitmSettings.autoMarkImprove &&
				!this.litm.gainedExp &&
				(this.litm.weaknessTags ?? []).some((tag) =>
					IMPROVE_MARKING_TAG_TYPES.has(tag.type),
				),
			// React (p.162) to the Consequences of a failed or mixed action, for a
			// Narrator who narrates them rather than applying them. Not on Acting
			// Together: its Consequences reach each Hero through Apply
			// Consequences, whose card offers React with the action's tags marked.
			// A blind roll's button would give its hidden result away.
			canReact: !isPrivate && rollOffersReaction(this.litm, this.outcome.label),
			reactActorId: this.litm.actorId,
			// The render hook drops the button unless the card is the open debt.
			canCompleteSacrifice: this.litm.type === "sacrifice",
		};

		return foundry.applications.handlebars.renderTemplate(template, chatData);
	}

	async getTooltip() {
		const parts = this.dice.map((d) => d.getTooltipData());
		const data = this.getTooltipData();
		return foundry.applications.handlebars.renderTemplate(
			LitmRoll.TOOLTIP_TEMPLATE,
			{ data, parts },
		);
	}

	/** A status's tier as it counts for Power; one rule for the total and the tabs. */
	static statusTier(t) {
		return t.system?.currentTier ?? (Number.parseInt(t.value, 10) || 0);
	}

	static calculatePower(tags) {
		const scratchedTags = tags.scratchedTags ?? [];
		// Only one tag may be burned per roll (Core Book p.158).
		const scratchedValue = scratchedTags.length > 0 ? BURN_POWER : 0;

		const powerValue = tags.powerTags.length;

		const weaknessValue = tags.weaknessTags.length;

		const statusValue = LitmRoll.statusTier;
		const positiveStatusValue = tags.positiveStatuses.reduce(
			(max, t) => Math.max(max, statusValue(t)),
			0,
		);

		const negativeStatusValue = tags.negativeStatuses.reduce(
			(max, t) => Math.max(max, statusValue(t)),
			0,
		);

		const modifier = Number(tags.modifier) || 0;

		const mightOffset = Number(tags.might) || 0;

		const totalPower =
			scratchedValue +
			powerValue +
			positiveStatusValue -
			weaknessValue -
			negativeStatusValue +
			modifier +
			mightOffset;

		return {
			scratchedValue,
			scratchedTags,
			powerValue,
			weaknessValue,
			positiveStatusValue,
			negativeStatusValue,
			totalPower,
			modifier,
			mightOffset,
		};
	}

	/**
	 * Split the tags' share of {@link calculatePower} by where each tag came
	 * from, so a roller can see what each source adds without hunting for it.
	 * Same rules: one burn, and only the strongest positive and negative status
	 * count — a weaker status contributes nothing to its source.
	 * @param {object[]} tags Roll tags with `state`, as for {@link filterTags}.
	 * @param {(tag: object) => string|null|undefined} sourceOf Source key, or none.
	 * @returns {Record<string, number>} Power per source key that has a counted tag.
	 */
	static powerBySource(tags, sourceOf) {
		const filtered = LitmRoll.filterTags(tags);
		const tier = LitmRoll.statusTier;
		const strongest = (list) =>
			list.reduce(
				(best, t) => (tier(t) > (best ? tier(best) : 0) ? t : best),
				null,
			);
		const parts = [
			...filtered.scratchedTags.slice(0, 1).map((t) => [t, BURN_POWER]),
			...filtered.powerTags.map((t) => [t, 1]),
			...filtered.weaknessTags.map((t) => [t, -1]),
		];
		const positive = strongest(filtered.positiveStatuses);
		if (positive) parts.push([positive, tier(positive)]);
		const negative = strongest(filtered.negativeStatuses);
		if (negative) parts.push([negative, -tier(negative)]);
		const bySource = {};
		for (const [tag, power] of parts) {
			const source = sourceOf(tag);
			if (source == null) continue;
			bySource[source] = (bySource[source] ?? 0) + power;
		}
		return bySource;
	}

	static filterTags(tags) {
		// Defence-in-depth: a tag whose data model declares canBurn === false
		// must never count as a burn even if its state is "scratched". Prevents
		// out-of-spec content (e.g. legacy power_tag titles on fellowship
		// themes) from yielding the burn bonus.
		const scratchedTags = tags.filter(
			(t) =>
				t.state === "scratched" && (t.system?.canBurn ?? t.canBurn) !== false,
		);
		const isStatus = (t) => t.type === "status_tag";
		const powerTags = tags.filter(
			(t) => !isStatus(t) && t.state === "positive",
		);
		const weaknessTags = tags.filter(
			(t) => !isStatus(t) && t.state === "negative",
		);
		const positiveStatuses = tags.filter(
			(t) => isStatus(t) && t.state === "positive",
		);
		const negativeStatuses = tags.filter(
			(t) => isStatus(t) && t.state === "negative",
		);

		return {
			scratchedTags,
			powerTags,
			weaknessTags,
			positiveStatuses,
			negativeStatuses,
		};
	}

	/** Persist policy, not redacted data: execution and GM views keep real names. */
	static captureConcealment(tags = []) {
		const concealedActorIds = StoryTagsStore.hiddenActorIds;
		return tags.map((tag) => ({
			...tag,
			tagActorId: tag.tagActorId ?? this.resolveConcealmentActorId(tag),
			concealedAtRoll: isTagConcealed(tag, {
				concealedActorIds,
				resolveActorId: (entry) => this.resolveConcealmentActorId(entry),
			}),
			effectHiddenAtRoll: !!this.isConcealmentEffectHidden(tag),
		}));
	}

	/** The tag's own `isHidden`, or undefined once its effect is gone. */
	static isConcealmentEffectHidden(tag) {
		if (!tag.uuid) return undefined;
		const effect = foundry.utils.fromUuidSync(tag.uuid, { strict: false });
		// An unloaded compendium index entry has no system data: unknown, so
		// the policy recorded at roll time decides rather than revealing.
		if (!effect?.system) return undefined;
		return !!effect.system.isHidden;
	}

	/** Effects may be consumed after a roll while their owning actor lives on. */
	static resolveConcealmentActorId(tag) {
		const id = resolveTagActorId(tag.uuid);
		if (id) return id;
		const ownerUuid = /^(Actor\.[^.]+|Scene\.[^.]+\.Token\.[^.]+)\./.exec(
			tag.uuid ?? "",
		)?.[1];
		const doc = ownerUuid
			? foundry.utils.fromUuidSync(ownerUuid, { strict: false })
			: null;
		return (
			(doc?.documentName === "Token" ? doc.actor?.id : doc?.id) ??
			game.actors.get(tag.tagActorId)?.id ??
			null
		);
	}

	/** Presentation-only projection shared by finished rolls and moderation. */
	static maskTooltipData(data, { isGM = game.user.isGM } = {}) {
		const result = { ...data };
		for (const key of [
			"scratchedTags",
			"powerTags",
			"weaknessTags",
			"positiveStatuses",
			"negativeStatuses",
		]) {
			result[key] = maskConcealedTags(data[key], {
				isGM,
				concealedActorIds: StoryTagsStore.hiddenActorIds,
				resolveActorId: (tag) => this.resolveConcealmentActorId(tag),
				isEffectHidden: (tag) => this.isConcealmentEffectHidden(tag),
				maskName: t("LITM.Ui.roll_concealed_tag"),
			});
		}
		return result;
	}

	/**
	 * Hide the identity of tags belonging to actors this viewer may not see,
	 * the way the roll dialog does. The tooltip is rendered per client, so the
	 * mask is per viewer: the Narrator still reads the real names.
	 *
	 * Without this the dialog's "Something unseen-4" is undone one click later
	 * by the card it produced — concealment that lasts until someone hovers is
	 * not concealment.
	 */
	getTooltipData() {
		const { label: outcome } = this.outcome;
		return this.constructor.maskTooltipData({
			mitigate: this.litm.type === "mitigate" && outcome === "success",
			scratchedTags: this.litm.scratchedTags,
			powerTags: this.litm.powerTags,
			weaknessTags: this.litm.weaknessTags,
			positiveStatuses: this.litm.positiveStatuses,
			negativeStatuses: this.litm.negativeStatuses,
			modifier: this.modifier,
			mightOffset: this.litm.mightOffset || 0,
			might: this.litm.might ?? 0,
		});
	}
}
