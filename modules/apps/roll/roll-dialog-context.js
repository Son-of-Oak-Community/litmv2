/**
 * Pure context builders used by `LitmRollDialog._prepareContext`. Lifted out
 * of the dialog so the view-model construction is testable independently of
 * the rendered application.
 */

import {
	byThemeCardOrder,
	effectToPlain,
	isEffectVisible,
	resolveTagActorId,
} from "../../active-effects/effect-queries.js";
import { StatusTagData } from "../../active-effects/status-tag-data.js";
import {
	ACTOR_TAG_TYPES,
	BURN_POWER,
	EFFECT_GROUP_LABELS,
} from "../../system/config.js";
import { levelIcon, localize as t } from "../../utils.js";
import { StoryTagsStore } from "../story-tags/story-tags-store.js";

/**
 * Stable sort: tag-type bucket first (per `EFFECT_TAG_ORDER`), then name
 * case-insensitive. Shared by every context builder that emits a grouped
 * tag list.
 */
export const sortByTypeThenName = (tags, typeOrder) =>
	[...tags].sort((a, b) => {
		const typeA = typeOrder[a.type] ?? 99;
		const typeB = typeOrder[b.type] ?? 99;
		if (typeA !== typeB) return typeA - typeB;
		return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
	});

/**
 * The Cards footer's chips: every chosen tag with what it adds, what adds
 * Power first, as the roll card lists them. Whether a chip counts is the
 * roll's own rule (`LitmRoll.powerBySource`: one burn, only the strongest
 * status of each sign, never a tag that cannot burn), passed in so the chips
 * add up to the tags' share of the total.
 * @param {{key: string, name: string, type: string, state: string,
 *   tier?: number, narrator?: boolean}[]} rows
 * @param {(key: string) => boolean} isCounted
 * @returns {{key: string, label: string, value: number, counted: boolean,
 *   narrator: boolean}[]}
 */
export function summarizeChips(rows, isCounted) {
	const unique = [...new Map(rows.map((r) => [r.key, r])).values()];
	const value = (r) => {
		if (r.type === "status_tag")
			return r.state === "negative" ? -(r.tier ?? 0) : (r.tier ?? 0);
		if (r.state === "scratched") return BURN_POWER;
		return r.state === "negative" ? -1 : 1;
	};
	const chips = unique.map((r) => ({
		key: r.key,
		label: r.name,
		value: value(r),
		counted: isCounted(r.key),
		narrator: !!r.narrator,
	}));
	// Stable: within each sign the chips keep the window's order.
	return chips.sort((a, b) => (b.value > 0) - (a.value > 0));
}

/**
 * The book's name for a Might: Favored or Imperiled from ±3, Extremely
 * from ±6 (and past it, as a group's Might adds up, Core Book "Groups");
 * "" for Equal and the small steps.
 * @param {number} might
 * @returns {string}
 */
export function mightName(might) {
	const size = Math.abs(might);
	if (size < 3) return "";
	const extreme = size >= 6 ? "extremely_" : "";
	return t(
		`LITM.Ui.might_${extreme}${might > 0 ? "favored" : "imperiled"}_short`,
	);
}

/**
 * The Classic scale's segments for a Might, which may run past its ±6 (a
 * group's Might, or columns combined in the Cards picker, p.177): the segment
 * that lights, and what each end segment reads. Past an end, that end lights
 * and shows the real value, so the scale agrees with the number beside it.
 * Past an end its radio stays unchecked (`checked` is null), so clicking it
 * still fires `change` and caps the Might there.
 * @param {number} might
 * @returns {{ radio: number, checked: number|null, low: string, high: string }}
 */
export function classicMightScale(might) {
	const sign = (n) => (n > 0 ? `+${n}` : `${n}`);
	return {
		radio: Math.max(-6, Math.min(6, might)),
		checked: Math.abs(might) <= 6 ? might : null,
		low: sign(Math.min(might, -6)),
		high: sign(Math.max(might, 6)),
	};
}

/**
 * The Might the Cards picker's table adds up: the Might column is the
 * Heroes' own Might, and Area, Size and Group are what they face, summed as
 * the book sums "an army (5) of dragons (5)" into Might 10. The Action's
 * Might is the one less the other.
 * @param {{might?: number|null, area?: number|null, size?: number|null, group?: number|null}} picks
 * @returns {number}
 */
export function mightFromPicks(picks) {
	const against = ["area", "size", "group"].reduce(
		(total, column) => total + (picks[column] ?? 0),
		0,
	);
	return (picks.might ?? 0) - against || 0;
}

/** The rows of the book's Might table, 0–6, with their tier and accent. */
export function mightScaleRows() {
	// [level, rowspan, the Might a click on the tier picks]
	const tiers = {
		0: ["origin", 2, 0],
		2: ["adventure", 3, 3],
		5: ["greatness", 2, 6],
	};
	const accents = { 0: "origin", 3: "adventure", 6: "greatness" };
	return Array.from({ length: 7 }, (_, value) => ({
		value,
		accent: accents[value] ?? null,
		tier: tiers[value]
			? {
					level: tiers[value][0],
					label: t(`LITM.Terms.${tiers[value][0]}`),
					rowspan: tiers[value][1],
					might: tiers[value][2],
					first: value,
					last: value + tiers[value][1] - 1,
				}
			: null,
		area: t(`LITM.Ui.might_scale_area_${value}`),
		size: t(`LITM.Ui.might_scale_size_${value}`),
		group: t(`LITM.Ui.might_scale_group_${value}`),
	}));
}

/**
 * The class the Cards look is scoped under, from the player's
 * `look` setting. Classic gets none, so it cannot change.
 * @param {string} look
 * @returns {string|null}
 */
export function rollLookClass(look) {
	return look === "cards" ? "litm--roll-cards" : null;
}

/**
 * Build the row decorator every tag list shares: selection state, lock
 * rules, the super-checkbox state cycle, and action-suggestion highlights.
 *
 * @param {object} opts
 * @param {boolean} opts.isOwner   Whether the viewer owns the rolling actor
 * @param {Set<string>} [opts.positiveSuggestedIds]  Tag ids the linked action suggests as helpful
 * @param {Set<string>} [opts.negativeSuggestedIds]  Tag ids the linked action suggests as hindering
 * @param {Set<string>} [opts.usedInActionIds]  Tag uuids the action invoked; a Reaction marks them (p.162)
 * @returns {(tag: object) => object}
 */
export function makeTagDecorator({
	isOwner,
	positiveSuggestedIds = new Set(),
	negativeSuggestedIds = new Set(),
	usedInActionIds = new Set(),
	actableActorIds = null,
}) {
	const currentUserId = game.user.id;
	const isGM = game.user.isGM;
	// Only the Narrator sees hidden rows, so only they need telling which.
	const hiddenActorIds = isGM ? StoryTagsStore.hiddenActorIds : new Set();
	return (tag) => {
		const contributorId = tag.contributorId || null;
		// A tag the Narrator invoked when they called for this roll (Core Book
		// p.272 — "invoke tags from the target of the action, the opposition,
		// or the environment"). It is theirs to change, not the roller's, so
		// it stays locked for everyone but a GM even after the dialog is
		// handed to the player who owns the hero.
		const isNarrator = tag.narrator === true;
		const isOpposition =
			tag.actorType === "challenge" || tag.actorType === "journey";
		// Already-scratched (unavailable) tags cannot be invoked or re-burned;
		// lock the row so the super-checkbox has no valid transitions.
		const isUnavailable = tag.system?.isScratched === true;
		// Narrator-only inversion (Core Book p.76): power/weakness tags
		// expose a wider cycle for the GM. Players see the natural-polarity
		// cycle only — `playerAllowedStates` falls back to `allowedStates`
		// for tag types that aren't restricted.
		const baseStates =
			!isGM && tag.system?.playerAllowedStates
				? tag.system.playerAllowedStates
				: (tag.system?.allowedStates ?? tag.states ?? ",positive,negative");
		const cycle = isUnavailable
			? ""
			: isOpposition
				? ",negative,positive"
				: baseStates;
		// The Narrator's inversion (p.76) is outside a player's cycle; without
		// it the checkbox can't show the state and the row looks unselected.
		const states =
			tag.state && !cycle.split(",").includes(tag.state)
				? `${cycle},${tag.state}`
				: cycle;
		const tagId = tag.id ?? tag._id;
		// Acting Together: a participant may move their own Hero's tags and
		// nobody else's. Without this an unclaimed tag on another Hero would be
		// anyone's to cycle, because contributor-based locking only bites once
		// someone has already claimed it.
		const outOfReach = actableActorIds
			? !actableActorIds.has(tag.tagActorId ?? resolveTagActorId(tag.uuid))
			: false;
		// A relationship names the Hero it is with, like the Hero sheet does.
		const target =
			tag.type === "relationship_tag"
				? game.actors?.get(tag.system?.targetId)
				: null;
		return {
			...tag,
			targetName: target?.name ?? tag.targetName,
			targetImg: target?.img ?? null,
			_id: tag._id ?? tag.id,
			id: tagId,
			key: tag.uuid ?? tag.id ?? tag._id,
			contributorId,
			displayName: tag.displayName || tag.name,
			// The Narrator is the judge: nothing is locked for them but a tag
			// that is already scratched and so has nowhere to cycle.
			locked:
				isUnavailable ||
				(!isGM &&
					(isNarrator ||
						outOfReach ||
						(!isOwner && contributorId && contributorId !== currentUserId))),
			isUnavailable,
			isNarrator,
			// Marked with the ✱ every other tag surface uses.
			isSingleUse: !!(tag.isSingleUse ?? tag.system?.isSingleUse),
			states,
			value:
				tag.type === "status_tag"
					? (tag.system?.currentTier ?? tag.value ?? 0)
					: undefined,
			isPositiveSuggestion: positiveSuggestedIds.has(tagId),
			isNegativeSuggestion: negativeSuggestedIds.has(tagId),
			// Not locked: the roller may still pick it, after a confirm.
			isUsedInAction: usedInActionIds.has(tag.uuid ?? tagId),
			// Hidden by itself, or with its actor's sidebar column.
			hiddenFromPlayers:
				isGM &&
				(!!tag.system?.isHidden ||
					hiddenActorIds.has(tag.tagActorId ?? resolveTagActorId(tag.uuid))),
		};
	};
}

/**
 * Scene statuses from the story-tag pack — the environment's own tiers, not
 * attached to any actor. Shared by the roll dialog and the Narrator's Call so
 * both read the scene from one place.
 *
 * @param {(uuid: string) => {state?: string, contributorId?: string, narrator?: boolean}} getSelection
 * @returns {object[]}
 */
export function buildSceneStatusItems(getSelection) {
	return (StoryTagsStore.tags ?? [])
		.filter((tag) => tag.values?.some((v) => !!v))
		.map((tag) => {
			const sel = getSelection(tag.uuid) ?? {};
			return {
				...tag,
				type: "status_tag",
				value: StatusTagData.tierOf(tag.values),
				actorName: null,
				actorImg: null,
				state: sel.state || "",
				contributorId: sel.contributorId || null,
				narrator: sel.narrator,
				states: ",negative,positive",
			};
		});
}

/**
 * Scene story tags from the story-tag pack — tier-less environment tags.
 * Counterpart to {@link buildSceneStatusItems}.
 *
 * @param {(uuid: string) => {state?: string, contributorId?: string, narrator?: boolean}} getSelection
 * @returns {object[]}
 */
export function buildSceneStoryTagItems(getSelection) {
	return (
		(StoryTagsStore.tags ?? [])
			// A scratched scene tag is out of play: not listed, in either look.
			// One picked before it was scratched still counts, so its row stays
			// to account for the Power.
			.filter(
				(tag) =>
					tag.values.every((v) => !v) &&
					(!tag.isScratched || !!getSelection(tag.uuid)?.state),
			)
			.map((tag) => {
				const sel = getSelection(tag.uuid) ?? {};
				return {
					...tag,
					type: "story_tag",
					actorName: null,
					actorImg: null,
					state: sel.state || "",
					contributorId: sel.contributorId || null,
					narrator: sel.narrator,
					states: tag.isSingleUse
						? ",positive,negative"
						: ",positive,negative,scratched",
				};
			})
	);
}

/**
 * Which group an actor's tag is listed under. Theme tags group by their
 * theme. Tags on the actor itself, and story tags and statuses wherever they
 * live, group by type: keyed by parent, they would form a catch-all group
 * named after the actor, repeating the actor heading above it.
 * @param {object} rawTag  From `effectToPlain`.
 * @param {Actor} actor  The actor the tag belongs to.
 * @param {string|null} parentImg  Image of the tag's parent item.
 * @returns {{key: string, label: string, img: string|null}}
 */
function effectGroup(rawTag, actor, parentImg) {
	if (rawTag.themeId !== actor.id && !ACTOR_TAG_TYPES.has(rawTag.type)) {
		return {
			key: rawTag.themeId ?? `__${rawTag.type}`,
			label: rawTag.themeName ?? rawTag.type,
			img: parentImg,
		};
	}
	const labelKey = EFFECT_GROUP_LABELS[rawTag.type];
	const isStoryTag = rawTag.type === "story_tag";
	const backpackImg = isStoryTag ? actor.system.backpackItem?.img : null;
	return {
		// The same icons the roller's own tabs use (`buildOwnerContext`).
		icon: backpackImg ? null : GROUP_ICONS[rawTag.type],
		key: `__${rawTag.type}`,
		label: labelKey
			? t(labelKey)
			: isStoryTag
				? actor.type === "hero"
					? (actor.system.backpackItem?.name ?? t("LITM.Terms.backpack"))
					: t("LITM.Terms.story_tags")
				: rawTag.type,
		img: backpackImg ?? null,
	};
}

/**
 * A theme card's banner, as on the Cards sheet: the Fellowship theme is gold,
 * any other theme takes its Might level's colour. Groups without either get
 * the kit banner.
 * @param {Item} theme
 * @returns {{banner?: "fellowship", level?: string}}
 */
function themeBanner(theme) {
	if (theme.system?.isFellowship) return { banner: "fellowship" };
	const level = theme.system?.level;
	return level ? { level } : {};
}

/**
 * A theme card's banner icon, as on the Cards sheet: a story theme's image is
 * its portrait (or the default bag), so its banner shows its level instead.
 * Classic keeps the image.
 * @param {Item} theme
 * @param {boolean} cards  Whether the window has the Cards look.
 */
const themeIcon = (theme, cards) =>
	cards && theme.type === "story_theme"
		? levelIcon(theme.system?.level)
		: theme.img;

/**
 * A Cards theme card shows its enabled tags, scratched ones too, which the
 * decorator locks; a disabled tag is out of play, scratched or not. Classic
 * lists only what is in play.
 * @param {ActiveEffect} e
 * @param {boolean} cards  Whether the window has the Cards look.
 */
const isOnThemeCard = (e, cards) =>
	e.active || (cards && !e.disabled && e.system?.isScratched === true);

const THEME_ITEM_TYPES = new Set(["theme", "story_theme"]);

/**
 * An actor's tags as the roll lists them: what is in play, and in the Cards
 * look a theme's scratched tags. `appliedEffects` alone holds only the first.
 * @param {Actor} actor
 * @param {boolean} cards  Whether the window has the Cards look.
 * @returns {ActiveEffect[]}
 */
const rollEffects = (actor, cards) =>
	cards
		? [...actor.allApplicableEffects()].filter((e) =>
				THEME_ITEM_TYPES.has(e.parent?.type)
					? isOnThemeCard(e, true)
					: e.active,
			)
		: // Classic lists only what is in play: Foundry's cached list.
			actor.appliedEffects;

/** The scene's own tags, headed as on the roller's Story tab. */
const SCENE_STORY_GROUP = () => ({
	themeName: t("LITM.Tags.story"),
	icon: "fa-solid fa-tags",
});

const GROUP_ICONS = {
	story_tag: "fa-solid fa-tags",
	status_tag: "fa-solid fa-droplet",
	relationship_tag: "fa-solid fa-handshake",
};

/**
 * Insert a decorated tag into a theme-group map, grouped by
 * {@link effectGroup} — the shape shared by the contributed panel and the
 * GM viewer tabs.
 */
function pushThemeGroup(themeMap, rawTag, actor, parentImg, tag, cards) {
	const { key, label, img, icon } = effectGroup(rawTag, actor, parentImg);
	if (!themeMap.has(key)) {
		const item = actor.items?.get(key);
		// Off a Hero, story tags are the actor's own and lead; on one, they
		// are the backpack, which follows the statuses.
		const order =
			key === "__story_tag" && actor.type !== "hero"
				? GROUP_ORDER.__actor_story
				: (GROUP_ORDER[key] ?? GROUP_ORDER[item?.type] ?? 3);
		themeMap.set(key, {
			themeName: label,
			themeImg: item?.type === "story_theme" ? themeIcon(item, cards) : img,
			icon,
			...(THEME_ITEM_TYPES.has(item?.type) ? themeBanner(item) : {}),
			order,
			sort: item?.sort ?? 0,
			tags: [],
		});
	}
	themeMap.get(key).tags.push(tag);
}

/** A relationship with a Hero no longer in the world: the Hero sheet hides it. */
const isLostRelationship = (e) =>
	e.type === "relationship_tag" && !e.system?.targetHero;

/**
 * Where a tag group sits in a tab: story tags, statuses, backpack, themes,
 * story themes, relationships. Keyed by group key, or by the parent item's
 * type; anything else is a theme (3).
 */
const GROUP_ORDER = {
	__actor_story: 0,
	__status_tag: 1,
	__story_tag: 2,
	story_theme: 4,
	__relationship_tag: 5,
};

/**
 * A theme-group map's groups by category, themes in sheet order, each group's
 * tags as the sheet lists them: title tag, power tags, weaknesses
 * (`byThemeCardOrder`, as `HeroData#themes`).
 */
const groupsByCategory = (themeMap) =>
	[...themeMap.values()]
		.sort(
			(a, b) =>
				(a.order ?? 0) - (b.order ?? 0) ||
				(a.sort ?? 0) - (b.sort ?? 0) ||
				// Same tiebreak as `HeroData#themes`, for themes all at sort 0.
				(a.themeName ?? "").localeCompare(b.themeName ?? "", undefined, {
					numeric: true,
				}),
		)
		.map((g) => ({
			...g,
			tags: g.tags.toSorted(byThemeCardOrder),
		}));

/**
 * Build contributed tag groups from other characters' selections.
 * Owners see every helper's claimed tags grouped per contributor/theme;
 * non-owner players see their own character's tags so they can contribute.
 *
 * @param {LitmRollDialog} dialog
 * @param {object} shared  Shared context utilities from _prepareContext
 * @returns {object[]} contributedTagGroups array
 */
export function buildContributedTagGroups(dialog, { decorateTag, isOwner }) {
	const contributedActorMap = new Map();
	const ensureActorEntry = (key, name, img) => {
		if (!contributedActorMap.has(key)) {
			contributedActorMap.set(key, {
				actorName: name,
				actorImg: img,
				themeMap: new Map(),
			});
		}
		return contributedActorMap.get(key).themeMap;
	};

	if (isOwner) {
		for (const [effectId, sel] of dialog.selections) {
			if (!sel.contributorActorId || !sel.state) continue;
			const actor = game.actors.get(sel.contributorActorId);
			if (!actor) continue;
			const allTags = (actor.system.allRollTags ?? []).map(effectToPlain);
			const rawTag = allTags.find((t) => t.uuid === effectId);
			// Left out here, a hidden contribution becomes a masked row.
			if (!rawTag || !isEffectVisible(rawTag)) continue;
			const tag = decorateTag({
				...rawTag,
				state: sel.state,
				contributorId: sel.contributorId,
				narrator: sel.narrator,
			});
			const themeMap = ensureActorEntry(
				sel.contributorActorId,
				sel.contributorActorName ?? actor.name,
				sel.contributorActorImg ?? actor.img,
			);
			const themeImg = rawTag.themeId
				? (actor.items.get(rawTag.themeId)?.img ?? null)
				: null;
			pushThemeGroup(
				themeMap,
				rawTag,
				actor,
				themeImg,
				tag,
				dialog.isCardsLook,
			);
		}
	}

	// Non-owners see their own character's tags for contribution
	if (!isOwner && !game.user.isGM) {
		const ownCharacter = game.user.character;
		if (ownCharacter && ownCharacter.id !== dialog.actorId) {
			const themeMap = ensureActorEntry(
				ownCharacter.id,
				ownCharacter.name,
				ownCharacter.prototypeToken?.texture?.src || ownCharacter.img,
			);
			for (const e of rollEffects(ownCharacter, dialog.isCardsLook)) {
				// Helping is one of the Hero's tags, never a status (p.157).
				if (e.type === "status_tag" || !isEffectVisible(e)) continue;
				if (isLostRelationship(e)) continue;
				const rawTag = effectToPlain(e);
				const sel = dialog.getSelection(rawTag.uuid);
				const tag = decorateTag({
					...rawTag,
					state: sel.state,
					contributorId: sel.contributorId,
					narrator: sel.narrator,
				});
				// A helper's tag can't be burned (`refusesHelperTag`), so the
				// cycle doesn't offer it.
				tag.states = tag.states
					.split(",")
					.filter((s) => s !== "scratched")
					.join(",");
				pushThemeGroup(
					themeMap,
					rawTag,
					ownCharacter,
					e.parent?.img ?? null,
					tag,
					dialog.isCardsLook,
				);
			}
		}
	}

	return [...contributedActorMap.values()].map((entry) => ({
		actorName: entry.actorName,
		actorImg: entry.actorImg,
		themeGroups: groupsByCategory(entry.themeMap),
	}));
}

/**
 * Build the compact display context for a linked Action document. Returns
 * `null` when the document isn't an Action item.
 *
 * The roll dialog only needs identity for the action header strip — the
 * description, examples, success entries, and consequences live in the
 * action sheet (one click away via the strip's view button) and the
 * post-roll chat panel. Tag suggestions decorate the existing tag picker
 * directly in `LitmRollDialog#buildTagGroups`, not via this context.
 *
 * @param {object} args
 * @param {Item|null|undefined} args.action  The linked action document.
 * @returns {object|null}
 */
export function buildActionContext({ action }) {
	if (action?.type !== "action") return null;
	const sys = action.system;
	return {
		uuid: action.uuid,
		name: action.name,
		img: action.img,
		isRote: sys.isRote,
		practitioners: sys.practitioners,
	};
}

/**
 * Build character and fellowship tag groups for the dialog owner — i.e. the
 * player whose actor is rolling. Theme tags, backpack story tags, hero
 * statuses, fellowship themes/tags, and relationship tags each become their
 * own group entry. Selection state on each tag is read via
 * `dialog.getSelection(uuid)`.
 *
 * @param {LitmRollDialog} dialog
 * @param {object} shared
 * @param {Function} shared.decorateTag
 * @returns {{ characterTagGroups: object[], fellowshipTagGroups: object[] }}
 */
export function buildOwnerContext(dialog, { decorateTag }) {
	const characterTagGroups = [];
	const fellowshipTagGroups = [];
	const sys = dialog.actor?.system;
	if (!sys) return { characterTagGroups, fellowshipTagGroups };

	const withSelection = (effect) => {
		const sel = dialog.getSelection(effect.uuid);
		return decorateTag({
			_id: effect._id,
			id: effect.id ?? effect._id,
			uuid: effect.uuid,
			name: effect.name,
			type: effect.type,
			system: effect.system,
			parent: effect.parent,
			state: sel.state,
			contributorId: sel.contributorId,
			narrator: sel.narrator,
		});
	};

	const isVisibleTag = (e) => e.active && isEffectVisible(e);
	const cards = dialog.isCardsLook;

	// Hero statuses
	const heroStatuses = sys.statusEffects
		.filter(isVisibleTag)
		.map(withSelection);
	if (heroStatuses.length) {
		characterTagGroups.push({
			themeName: t("LITM.Terms.statuses"),
			icon: "fa-solid fa-droplet",
			tags: heroStatuses,
		});
	}

	// Backpack / story tags — use storyTags (allApplicableEffects) to catch
	// story_tag effects regardless of whether they live on the backpack item
	// or directly on the actor.
	const backpackTags = (sys.storyTags ?? sys.backpack ?? [])
		.filter(isVisibleTag)
		.map(withSelection);
	if (backpackTags.length) {
		const backpackItem = dialog.actor.system.backpackItem;
		characterTagGroups.push({
			themeName: backpackItem?.name ?? t("LITM.Terms.backpack"),
			themeImg: backpackItem?.img ?? null,
			tags: backpackTags,
		});
	}

	// Hero themes and story-themes both expose theme-tag groups to the dialog.
	const themeContainers = [...(sys.themes ?? []), ...(sys.storyThemes ?? [])];
	for (const { theme, tags } of themeContainers) {
		const activeTags = tags
			.filter((e) => isOnThemeCard(e, cards))
			.map(withSelection);
		if (activeTags.length) {
			characterTagGroups.push({
				themeName: theme.name,
				themeImg: themeIcon(theme, cards),
				...themeBanner(theme),
				tags: activeTags,
			});
		}
	}

	// Fellowship
	const fellowship = sys.fellowship;
	const fellowshipNonTheme = fellowship.tags.filter(isVisibleTag);
	const fellowshipStoryTags = fellowshipNonTheme
		.filter((e) => e.type === "story_tag")
		.map(withSelection);
	if (fellowshipStoryTags.length) {
		fellowshipTagGroups.push({
			themeName: t("LITM.Terms.story_tags"),
			icon: "fa-solid fa-tags",
			tags: fellowshipStoryTags,
		});
	}
	const fellowshipStatuses = fellowshipNonTheme
		.filter((e) => e.type === "status_tag")
		.map(withSelection);
	if (fellowshipStatuses.length) {
		fellowshipTagGroups.push({
			themeName: t("LITM.Terms.statuses"),
			icon: "fa-solid fa-droplet",
			tags: fellowshipStatuses,
		});
	}

	for (const { theme, tags } of fellowship.themes) {
		const activeTags = tags
			.filter((e) => isOnThemeCard(e, cards))
			.map(withSelection);
		if (activeTags.length) {
			fellowshipTagGroups.push({
				themeName: theme.name,
				themeImg: themeIcon(theme, cards),
				...themeBanner(theme),
				tags: activeTags,
			});
		}
	}
	// Relationship tags. Single bucket; the target Hero's portrait and name
	// (from `makeTagDecorator`) sit outside the tag chip (roll-tag.html) so
	// the chip chrome stays clean.
	const relTags = sys.relationships.filter((e) => e.name);
	if (relTags.length) {
		fellowshipTagGroups.push({
			themeName: t("LITM.Terms.relationship"),
			icon: "fa-solid fa-handshake",
			tags: relTags.map(withSelection),
		});
	}

	return { characterTagGroups, fellowshipTagGroups };
}

/** Sidebar actor types whose tags belong to the Story/Scene surface. */
const STORY_ACTOR_TYPES = new Set(["challenge", "journey", "story_theme"]);
const HERO_ACTOR_TYPES = new Set(["hero"]);

/**
 * Build per-actor tag groups from the story-tag sidebar for the given actor
 * types. The shared core behind {@link buildAllyTagGroups} (fellowship
 * heroes → Allies tab) and {@link buildSceneActorTagGroups}
 * (challenges/journeys/story themes → Scene tab).
 *
 * Visibility piggybacks on the sidebar's own filtering: hidden actors and
 * hidden effects are already excluded for non-GM users by the sidebar's
 * `actors` getter (concealed challenges arrive pre-masked the same way).
 * Tags whose selection entry carries `contributorActorId` are skipped here —
 * those render in the contributed-tags section instead, attributed to the
 * helping player. Non-owner viewers only see selected tags, and never their
 * own character's (their contribution panel already lists those).
 *
 * `actorType` rides along on each tag so `decorateTag` can apply the
 * opposition cycle (negative-first, no burn) to challenge/journey tags.
 *
 * @param {LitmRollDialog} dialog
 * @param {object} shared
 * @param {Function} shared.decorateTag
 * @param {object}   shared.tagTypeOrder
 * @param {boolean}  shared.isOwner
 * @param {Set<string>} types  Sidebar actor types to include
 * @returns {object[]} array of { actorName, actorImg, tags }
 */
function buildSidebarActorTagGroups(
	dialog,
	{ decorateTag, tagTypeOrder, isOwner },
	types,
) {
	const groups = [];
	const sidebarActors = StoryTagsStore.actors ?? [];
	const ownCharacterUuid = !isOwner ? game.user.character?.uuid : null;
	for (const sidebarActor of sidebarActors) {
		if (!types.has(sidebarActor.type)) continue;
		if (sidebarActor.id === dialog.actor?.uuid) continue;
		if (ownCharacterUuid && sidebarActor.id === ownCharacterUuid) continue;
		const tags = (sidebarActor.tags ?? [])
			.map((tag) => {
				const sel = dialog.getSelection(tag.uuid);
				if (sel.contributorActorId) return null;
				if (!isOwner && !sel.state) return null;
				return decorateTag({
					...tag,
					actorType: sidebarActor.type,
					state: sel.state,
					contributorId: sel.contributorId,
					narrator: sel.narrator,
				});
			})
			.filter(Boolean);
		if (!tags.length) continue;
		groups.push({
			actorName: sidebarActor.name,
			actorImg: sidebarActor.img,
			tags: sortByTypeThenName(tags, tagTypeOrder),
		});
	}
	return groups;
}

/**
 * Per-hero tag groups for the other fellowship heroes — the ally backpack
 * story tags and statuses visible in the story-tag sidebar. Lets the
 * rolling player invoke an ally's tag directly (e.g. burn a friend's
 * signal arrow, or lean on their status) without waiting for that player
 * to contribute it themselves.
 */
export function buildAllyTagGroups(dialog, shared) {
	return buildSidebarActorTagGroups(dialog, shared, HERO_ACTOR_TYPES);
}

/**
 * Per-actor tag groups for the scene opposition — sidebar-visible
 * challenges, journeys, and story themes — so players can pull a
 * challenge's tags/statuses into their roll from the Scene tab.
 */
export function buildSceneActorTagGroups(dialog, shared) {
	return buildSidebarActorTagGroups(dialog, shared, STORY_ACTOR_TYPES);
}

/**
 * Group one actor's applied effects into the labelled sections a tab renders.
 *
 * Shared by the GM viewer's per-actor tabs and the Acting Together tabs — the
 * two surfaces answer the same question ("what can be invoked off this actor")
 * and should never drift apart in how they group or label the answer.
 *
 * `tagActorId` rides along on every tag so the decorator and the one-tag-per-
 * Hero cap can tell whose tag it is.
 *
 * @param {LitmRollDialog} dialog
 * @param {Actor} actor
 * @param {object} shared
 * @returns {object[]} groups of `{ themeName, themeImg, tags }`
 */
function buildActorEffectGroups(
	dialog,
	actor,
	{ decorateTag, tagTypeOrder, allStoryItems = [], isOwner },
) {
	const themeMap = new Map();
	// Tags in play, and a theme's scratched ones. For actor-level effects (status_tag,
	// story_tag, relationship_tag), group by type rather than parent name to
	// avoid a catch-all actor group.
	//
	// This used to feed the GM viewer alone, where showing GM-hidden effects is
	// the point. It now also feeds the Acting Together picker that players see,
	// so non-GMs get the same visibility filter `buildOwnerContext` applies.
	const isGM = game.user.isGM;
	for (const e of rollEffects(actor, dialog.isCardsLook)) {
		if ((!isGM && !isEffectVisible(e)) || isLostRelationship(e)) continue;
		const sel = dialog.getSelection(e.uuid);
		const rawTag = effectToPlain(e);
		const tag = decorateTag({
			...rawTag,
			tagActorId: actor.id,
			state: sel.state,
			contributorId: sel.contributorId,
			narrator: sel.narrator,
		});
		pushThemeGroup(
			themeMap,
			rawTag,
			actor,
			e.parent?.img ?? null,
			tag,
			dialog.isCardsLook,
		);
	}
	// Add actor story items to this tab
	const actorStory = allStoryItems
		.filter((tag) => tag.actorName === actor.name)
		.filter((tag) => isOwner || game.user.isGM || !!tag.state);
	if (actorStory.length) {
		themeMap.set("__actor_story", {
			themeName: t("LITM.Tags.story"),
			icon: GROUP_ICONS.story_tag,
			order: GROUP_ORDER.__actor_story,
			tags: sortByTypeThenName(actorStory, tagTypeOrder),
		});
	}
	return groupsByCategory(themeMap);
}

/** Drop every unselected tag from a set of groups, then drop empty groups.
 *  What a viewer may not touch, they only need to *read*. */
function keepSelectedOnly(groups) {
	return groups
		.map((g) => ({ ...g, tags: g.tags.filter((tag) => tag.state) }))
		.filter((g) => g.tags.length);
}

/**
 * Build per-actor tabs for GM viewers from the story tag sidebar actors.
 *
 * @param {LitmRollDialog} dialog  The roll dialog instance.
 * @param {object} shared          Shared context utilities from _prepareContext.
 * @param {Function} shared.decorateTag
 * @param {object}   shared.tagTypeOrder
 * @param {object[]} shared.allStoryItems
 * @param {object[]} shared.sceneStoryItems
 * @param {boolean}  shared.isOwner
 * @returns {object[]} gmViewerTabs array
 */
export function buildGmViewerContext(dialog, shared) {
	const { sceneStoryItems } = shared;
	const gmViewerTabs = [];
	const storyGroups = [];
	const sidebarActors = StoryTagsStore.actors ?? [];
	const sidebarActorIds = sidebarActors.map((a) => a.id);
	// Always include the rolling actor so the GM can see their tags
	const rollingUuid = dialog.actor.uuid;
	const storyTagActorIds = sidebarActorIds.includes(rollingUuid)
		? sidebarActorIds
		: [rollingUuid, ...sidebarActorIds];
	for (const actorId of storyTagActorIds) {
		const actor = foundry.utils.fromUuidSync(actorId);
		if (!actor) continue;
		const actorImg = actor.prototypeToken?.texture?.src || actor.img;
		const groups = buildActorEffectGroups(dialog, actor, shared);
		if (!groups.length) continue;
		if (STORY_ACTOR_TYPES.has(actor.type) && actor.id !== dialog.actorId) {
			for (const group of groups) {
				storyGroups.push({
					...group,
					themeName: group.themeName
						? `${actor.name} — ${group.themeName}`
						: actor.name,
					themeImg: group.themeImg ?? actorImg,
				});
			}
		} else {
			gmViewerTabs.push({
				id: actor.id,
				label: actor.name,
				actorImg,
				groups,
			});
		}
	}
	// Merged Story tab: scene-level story tags + challenge/journey/story_theme actors
	const mergedStoryTab =
		sceneStoryItems.length || storyGroups.length
			? {
					id: "__story",
					label: t("LITM.Tags.story"),
					icon: "fa-solid fa-tags",
					groups: [
						...(sceneStoryItems.length
							? [{ ...SCENE_STORY_GROUP(), tags: sceneStoryItems }]
							: []),
						...storyGroups,
					],
				}
			: null;
	// Sort: rolling actor first, then Story, then Fellowship, then other heroes
	const fellowshipId = game.litmv2?.fellowship?.id;
	const rollingActorTab = gmViewerTabs.find((t) => t.id === dialog.actorId);
	const fellowshipTab = fellowshipId
		? gmViewerTabs.find((t) => t.id === fellowshipId)
		: null;
	const otherTabs = gmViewerTabs.filter(
		(t) => t.id !== dialog.actorId && t.id !== fellowshipId,
	);
	// Relationship tags sit with the Fellowship, as on the roller's own view.
	if (rollingActorTab && fellowshipTab) {
		const isRel = (g) => g.order === GROUP_ORDER.__relationship_tag;
		fellowshipTab.groups.push(...rollingActorTab.groups.filter(isRel));
		rollingActorTab.groups = rollingActorTab.groups.filter((g) => !isRel(g));
	}
	gmViewerTabs.length = 0;
	if (rollingActorTab) gmViewerTabs.push(rollingActorTab);
	if (mergedStoryTab) gmViewerTabs.push(mergedStoryTab);
	if (fellowshipTab) gmViewerTabs.push(fellowshipTab);
	gmViewerTabs.push(...otherTabs);
	seedTabGroup(dialog, gmViewerTabs);
	return gmViewerTabs;
}

/**
 * Point the native tab group at a tab that actually exists, and mark it active.
 *
 * `??=` alone is not enough: the tab set is rebuilt from the story-tag sidebar
 * and, for a group roll, from the participant list, so a remembered id can name
 * a tab that is gone. Nothing then gets `.active`, and
 * `.tab[data-tab]:not(.active) { display: none }` hides every pane — a tag
 * picker that renders empty while it has tags.
 *
 * @param {LitmRollDialog} dialog
 * @param {object[]} tabs
 */
function seedTabGroup(dialog, tabs) {
	const remembered = dialog.tabGroups["gm-viewer"];
	if (!remembered || !tabs.some((tab) => tab.id === remembered))
		dialog.tabGroups["gm-viewer"] = tabs[0]?.id;
	for (const tab of tabs) {
		tab.cssClass = dialog.tabGroups["gm-viewer"] === tab.id ? "active" : "";
	}
}

/**
 * Build the tabs for an Acting Together roll (Core Book p.157).
 *
 * One tab per participating Hero, one for the Fellowship whose theme power tags
 * "any or all" of may be invoked, and the shared Story tab. Deliberately *not*
 * the sidebar's actor list: a group roll is about the Heroes the Narrator put
 * in it, whether or not they are tracked in the scene.
 *
 * A participant who does not own the roll sees their own Hero's tags in full —
 * that is their one contribution to make — and everyone else's as selected-only
 * rows. `actableActorIds` in the decorator is what stops them reaching into
 * another Hero's tab.
 *
 * @param {LitmRollDialog} dialog
 * @param {object} shared
 * @returns {object[]} tabs
 */
export function buildGroupRollTabs(dialog, shared) {
	const { sceneStoryItems, isOwner } = shared;
	const tabs = [];
	const actable = isOwner ? null : actableActorIds(dialog);

	const pushActor = (actor) => {
		if (!actor) return;
		let groups = buildActorEffectGroups(dialog, actor, shared);
		if (actable && !actable.has(actor.id)) groups = keepSelectedOnly(groups);
		if (!groups.length) return;
		tabs.push({
			id: actor.id,
			label: actor.name,
			actorImg: actor.prototypeToken?.texture?.src || actor.img,
			groups,
		});
	};

	// Story tab: the scene, plus the opposition tracked in the sidebar. Read-only
	// for players — invoking the opposition is the Narrator's move (p.272).
	const storyGroups = [];
	for (const sidebarActor of StoryTagsStore.actors ?? []) {
		if (!STORY_ACTOR_TYPES.has(sidebarActor.type)) continue;
		const actor = foundry.utils.fromUuidSync(sidebarActor.id);
		if (!actor) continue;
		let groups = buildActorEffectGroups(dialog, actor, shared);
		if (actable) groups = keepSelectedOnly(groups);
		// Masked like the sidebar's own groups: a concealed Challenge keeps its alias.
		const label = actor.system?.maskedName ?? actor.name;
		for (const group of groups) {
			storyGroups.push({
				...group,
				themeName: group.themeName ? `${label} — ${group.themeName}` : label,
				themeImg:
					group.themeImg ?? (actor.prototypeToken?.texture?.src || actor.img),
			});
		}
	}
	const sceneItems = actable
		? sceneStoryItems.filter((tag) => tag.state)
		: sceneStoryItems;

	// The Fellowship rolls, so it leads; the Story the whole group faces comes
	// next. Then the viewer's own Hero, then everyone else's, in roster order.
	pushActor(dialog.actor);
	if (sceneItems.length || storyGroups.length) {
		tabs.push({
			id: "__story",
			label: t("LITM.Tags.story"),
			icon: "fa-solid fa-tags",
			groups: [
				...(sceneItems.length
					? [{ ...SCENE_STORY_GROUP(), tags: sceneItems }]
					: []),
				...storyGroups,
			],
		});
	}
	const heroIds = dialog.participantIds.filter((id) => id !== dialog.actorId);
	const isMine = (id) => !!actable?.has(id);
	for (const id of [
		...heroIds.filter(isMine),
		...heroIds.filter((id) => !isMine(id)),
	])
		pushActor(game.actors.get(id));

	seedTabGroup(dialog, tabs);
	return tabs;
}

/**
 * The actors this client may act for in an Acting Together roll: its own
 * participating Heroes, plus the Fellowship the roll rides on.
 *
 * The Fellowship earns its place from the rules, not from ownership — Core
 * Book p.157: "Any or all of the Fellowship theme power tags may be invoked as
 * well, if they are relevant." The theme belongs to the whole group, so every
 * Hero in the roll can reach it. It is the one actor here nobody has to own.
 *
 * Being exempt from the one-tag-per-Hero cap and being reachable are two
 * different things, and collapsing them is what hid the Fellowship: the cap
 * skips it because it is not a participant (`findHeroTagConflict`), and the
 * same participant list used to decide reach, which hid the tab outright.
 *
 * A client with no Hero in the roll is not in the roll, so it gets nothing —
 * the Fellowship included.
 *
 * Gates three surfaces that must agree: whether a tab renders in full
 * ({@link buildGroupRollTabs}), whether a row is locked
 * ({@link makeTagDecorator}), and whether a change is accepted
 * (`LitmRollDialog#canModifyTag`). The owner also asks it for the user who
 * sent an edit, since the sender's own checks are not the boundary.
 *
 * @param {LitmRollDialog} dialog
 * @param {User} [user]  Whose reach; this client's user by default.
 * @returns {Set<string>}
 */
export function actableActorIds(dialog, user = game.user) {
	const ids = new Set();
	// Helping Each Other: a helper offers one of their own Hero's tags, not
	// the scene's or anyone else's.
	if (!dialog.isGroupRoll) {
		const own = user?.character;
		if (own && own.id !== dialog.actorId) ids.add(own.id);
		return ids;
	}
	for (const id of dialog.participantIds) {
		const hero = game.actors.get(id);
		if (user && hero?.testUserPermission(user, "OWNER")) ids.add(id);
	}
	if (ids.size) ids.add(dialog.actorId);
	return ids;
}
