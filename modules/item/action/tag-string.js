/**
 * Tag-string parsing utilities — the single semantic layer for bracket tag
 * markup. The tag-string format is what users type into a description box
 * (or what an addon item declares in `system.tags`) to produce a tag at
 * runtime. Used by:
 *   - the text enricher in modules/system/enrichers.js
 *   - the addon-effect sync in modules/system/hooks/item-hooks.js
 *   - the chip drag handlers (ui-hooks, StoryTagSidebar)
 *   - the renderer-utils chip pipeline
 *   - the Challenge/Journey tag-string sync mixin
 *
 * The format:
 *   [name]            → story tag
 *   [name!]           → single-use story tag
 *   [name-tier]       → status with that tier marked ([name-] = variable tier)
 *   [name:N]          → limit with max N ([name:] = unbounded)
 *   [-name]           → weakness
 *
 * Names cannot contain digits — the digit exclusion is what lets the regex
 * split `[wounded-3]` into name + tier, so `[level 2]` is not valid markup
 * and renders as plain text.
 *
 * The regex producing the match lives at CONFIG.litmv2.tagStringRe.
 *
 * Weakness and limit markup renders styled chips and carries drag payloads,
 * but produces no ActiveEffect here — there is no "limit" effect type
 * (limits live as fields on actor data models), and weakness effects are
 * created only by the theme/story_theme sheet drop handler.
 * `parseTagStringMatch` returns `null` for both.
 */

import {
	reconcileTagEffects,
	statusTagEffect,
	storyTagEffect,
} from "../../active-effects/effect-factories.js";
import {
	maxStatusTier,
	padTiers,
	StatusTagData,
} from "../../active-effects/status-tag-data.js";
import { ACTOR_TAG_TYPES, makeTagStringRe } from "../../system/config.js";

/** The tag-string markup kind each actor tag effect is written as. */
const TAG_KIND_BY_EFFECT_TYPE = { story_tag: "story", status_tag: "status" };

/** The world-configurable tag regex, falling back to the built-in source. */
function tagStringRe() {
	return globalThis.CONFIG?.litmv2?.tagStringRe ?? makeTagStringRe();
}

/**
 * Classify a tag-string regex match into the canonical semantic shape. This
 * is the ONLY place that destructures the match — hand-rolling the
 * `[full, name, exclamation, separator, value]` capture order is bug-prone
 * (the `exclamation` group is easy to forget, which shifts separator/value
 * by one and silently downgrades `[name-tier]` statuses to plain story tags).
 *
 * @param {RegExpMatchArray} match  A match from CONFIG.litmv2.tagStringRe
 * @returns {{
 *   kind: "story" | "status" | "limit" | "weakness",
 *   name: string,
 *   tier: number,
 *   value: string|undefined,
 *   isSingleUse: boolean,
 * }} `name` is cleaned (weakness dash stripped); `tier` is status-only
 *   (1 to the world's track depth, 0 = variable or out-of-range); `value` is
 *   the raw numeric string
 *   (status tier / limit max); `isSingleUse` is story-only (`[name!]`).
 */
export function classifyTagStringMatch(match) {
	const [, rawName, exclamation, separator, value] = match;
	if (rawName.startsWith("-")) {
		return {
			kind: "weakness",
			name: rawName.replace(/^-/, ""),
			tier: 0,
			value: undefined,
			isSingleUse: false,
		};
	}
	if (separator === ":") {
		return { kind: "limit", name: rawName, tier: 0, value, isSingleUse: false };
	}
	if (separator === "-") {
		const raw = Number.parseInt(value, 10) || 0;
		const tier = raw >= 1 && raw <= maxStatusTier() ? raw : 0;
		return { kind: "status", name: rawName, tier, value, isSingleUse: false };
	}
	return {
		kind: "story",
		name: rawName,
		tier: 0,
		value: undefined,
		isSingleUse: exclamation === "!",
	};
}

/**
 * Lookup key for a classified tag-string match (`classifyTagStringMatch`).
 * @param {{kind: string, name: string}} c
 * @returns {string}
 */
export function tagKey(c) {
	return `${c.kind}:${c.name.toLowerCase()}`;
}

/**
 * Keys (`tagKey`) of the tag-string markup on `actor` that players can't see:
 * each story tag or status the Narrator hid, unless a visible effect carries
 * the same name, and each limit in `limits` not revealed (`hidden !== false`).
 * With `text`, also each story tag or status written there that no visible
 * effect carries: one removed in play or never brought into it, which a
 * player does not get either (see `playerVisibleTagString`).
 * @param {Actor|null} actor
 * @param {{limits?: object[], text?: string}} [options]
 * @returns {Set<string>}
 */
export function hiddenTagKeys(actor, { limits = [], text = "" } = {}) {
	const kindOf = TAG_KIND_BY_EFFECT_TYPE;
	const hidden = new Set();
	const shown = new Set();
	for (const e of actor?.allApplicableEffects?.() ?? []) {
		const kind = kindOf[e.type];
		if (!kind) continue;
		const key = tagKey({ kind, name: e.name });
		(e.system?.isHidden ? hidden : shown).add(key);
	}
	for (const shownKey of shown) hidden.delete(shownKey);
	for (const limit of limits) {
		if (limit?.hidden === false || !limit?.label) continue;
		hidden.add(tagKey({ kind: "limit", name: limit.label }));
	}
	if (text) {
		rewriteTagString(text, (token, c) => {
			const backed = c.kind === "story" || c.kind === "status";
			if (backed && !shown.has(tagKey(c))) hidden.add(tagKey(c));
			return token;
		});
	}
	return hidden;
}

/**
 * A tag string as a player may see it. Tag strings (a Challenge's or a
 * Journey's `tags`) are a second copy of what the effects hold, so every
 * story tag or status the Narrator hid on `actor` would otherwise show there
 * by name. For a non-GM a story tag or status is kept only when a visible
 * effect on `actor` carries its name: a hidden one is dropped, and so is one
 * with no effect behind it, which was removed in play or never brought into
 * it, and either way nothing says a player may read it. Each limit in
 * `limits` not revealed to players (`hidden !== false`, the same rule as the
 * limited view) is dropped too. Weakness markup has no effect behind it and
 * is kept.
 * @param {string} text
 * @param {Actor|null} actor  Whose effects decide what is hidden
 * @param {{limits?: object[]}} [options]
 * @returns {string}
 */
export function playerVisibleTagString(text, actor, { limits = [] } = {}) {
	if (!text || globalThis.game?.user?.isGM) return text ?? "";
	const hidden = hiddenTagKeys(actor, { limits, text });
	let removed = false;
	const rewritten = rewriteTagString(text, (token, c) => {
		if (!hidden.has(tagKey(c))) return token;
		removed = true;
		return "";
	});

	// A name the markup cannot hold (a digit: "room 2") is in the string as
	// bracketed text, not as a token, so the pass above never sees it. The
	// same rule: kept only when a visible effect carries that name.
	const visibleNames = new Set();
	for (const e of actor?.allApplicableEffects?.() ?? []) {
		if (TAG_KIND_BY_EFFECT_TYPE[e.type] && !e.system?.isHidden)
			visibleNames.add(e.name.trim().toLowerCase());
	}
	const tokenRe = tagStringRe();
	const whole = new RegExp(
		`^(?:${tokenRe.source})$`,
		tokenRe.flags.replace("g", ""),
	);
	const filtered = rewritten.replace(
		/\[([^[\]]+)\]/g,
		(bracketed, inner, offset, source) => {
			if (whole.test(bracketed)) return bracketed;
			// Not a tag at all: a content link or enricher (`@UUID[...]`,
			// `@action[...]`) or an inline roll (`[[/r 2d6]]`).
			const before = source[offset - 1] ?? "";
			const after = source[offset + bracketed.length] ?? "";
			if (/[\w[]/.test(before) || after === "]") return bracketed;
			const name = inner
				.replace(/(?:!|-\d*)$/, "")
				.trim()
				.toLowerCase();
			if (visibleNames.has(name)) return bracketed;
			removed = true;
			return "";
		},
	);
	return removed ? tidyTagString(filtered) : filtered;
}

/**
 * Add a story tag or a status to a tag string, unless the string already
 * names it. Other markup of the same name (a limit, a weakness, the other
 * kind) does not count as naming it.
 * @param {string} text
 * @param {"story"|"status"} kind
 * @param {string} name   Matched case-insensitively
 * @param {string} token  The markup to append, as `toTagString` writes it
 * @returns {string} The string with the token appended, or `text` itself
 *   when it is already there
 */
export function addToTagString(text, kind, name, token) {
	const current = text ?? "";
	const key = tagKey({ kind, name });
	let present = false;
	rewriteTagString(current, (found, c) => {
		if (tagKey(c) === key) present = true;
		return found;
	});
	// A name the markup cannot hold is only ever there as its literal text.
	if (present || current.includes(token)) return current;
	return current.length ? `${current}, ${token}` : token;
}

/**
 * A tag string as play has left it, for a string nothing rewrites as play
 * goes on (an addon's): each story tag or status is read off `effects`, the
 * ones that string was synced into. One with no effect left was removed and
 * is dropped, and a status shows the tier marked now. Limit and weakness
 * markup has no effect behind it and is kept.
 *
 * Only for a string whose every tag is known to have been synced. A token
 * that was typed and not yet synced has no effect either, and would be
 * dropped as if removed.
 * @param {string} text
 * @param {Iterable<ActiveEffect>} effects
 * @returns {string}
 */
export function liveTagString(text, effects) {
	if (!text) return text ?? "";
	const live = new Map();
	for (const e of effects ?? []) {
		const kind = TAG_KIND_BY_EFFECT_TYPE[e.type];
		if (!kind) continue;
		const key = tagKey({ kind, name: e.name });
		if (!live.has(key)) live.set(key, e);
	}

	let removed = false;
	const rewritten = rewriteTagString(text, (token, c) => {
		if (!(c.kind === "story" || c.kind === "status")) return token;
		const effect = live.get(tagKey(c));
		if (!effect) {
			removed = true;
			return "";
		}
		const tier = effect.system?.currentTier;
		if (c.kind === "status" && Number.isFinite(tier) && tier !== c.tier)
			return `[${c.name}-${tier > 0 ? tier : ""}]`;
		return token;
	});
	return removed ? tidyTagString(rewritten) : rewritten;
}

/**
 * Run every tag token in `text` through `replace`, which gets the token as
 * typed and its classification and returns what to put in its place.
 * @param {string} text
 * @param {(token: string, c: ReturnType<typeof classifyTagStringMatch>) => string} replace
 * @returns {string}
 */
function rewriteTagString(text, replace) {
	const base = tagStringRe();
	const flags = base.flags.includes("g") ? base.flags : `${base.flags}g`;
	return text.replace(new RegExp(base.source, flags), (...args) =>
		replace(args[0], classifyTagStringMatch(args.slice(0, 5))),
	);
}

/** Close the gaps a removed token leaves: doubled separators and spaces. */
function tidyTagString(text) {
	return text
		.replace(/,(?:\s*,)+/g, ",")
		.replace(/^\s*,|,\s*$/g, "")
		.replace(/ {2,}/g, " ")
		.trim();
}

/**
 * The text an effect is written into a tag string as when its name is one
 * the markup cannot hold (a digit, say): not a token, so only its literal
 * form finds it again.
 */
function literalTagRe(kind, name) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const suffix = kind === "status" ? "-\\d*" : "!?";
	return new RegExp(`\\[${escaped}${suffix}\\]`, "gi");
}

/**
 * Rewrite a status's tier in a tag string: the first `[name-N]` or `[name-]`
 * with that name becomes `[name-tier]`, or `[name-]` when no tier is marked.
 * A limit or a story tag of the same name is not a status and is left alone.
 * @param {string} text
 * @param {string} name  The status's name; matched case-insensitively
 * @param {number} tier  The tier now marked, 0 for none
 * @returns {string} The rewritten string, or `text` itself when the status
 *   is not in it
 */
export function retierInTagString(text, name, tier) {
	if (!text) return text ?? "";
	const key = tagKey({ kind: "status", name });
	let done = false;
	return rewriteTagString(text, (token, c) => {
		if (done || tagKey(c) !== key) return token;
		done = true;
		return `[${c.name}-${tier > 0 ? tier : ""}]`;
	});
}

/**
 * Rename a story tag or a status in a tag string, every copy of it, keeping
 * each token's tier or single-use mark. A name the markup cannot hold (a
 * digit) is written the way such a name is appended: as its literal text.
 * @param {string} text
 * @param {"story"|"status"} kind
 * @param {string} name     The name it had; matched case-insensitively
 * @param {string} newName  The name it has now
 * @returns {string} The rewritten string, or `text` itself when the tag is
 *   not in it
 */
export function renameInTagString(text, kind, name, newName) {
	if (!text) return text ?? "";
	const key = tagKey({ kind, name });
	return rewriteTagString(text, (token, c) => {
		if (tagKey(c) !== key) return token;
		return kind === "status"
			? `[${newName}-${c.value ?? ""}]`
			: `[${newName}${c.isSingleUse ? "!" : ""}]`;
	});
}

/**
 * Remove a story tag or a status from a tag string, every copy of it, and
 * tidy the separators it leaves. Other markup of the same name (a limit, a
 * weakness, the other kind) is kept.
 * @param {string} text
 * @param {"story"|"status"} kind
 * @param {string} name  Matched case-insensitively
 * @returns {string} The rewritten string, or `text` itself when the tag is
 *   not in it
 */
export function removeFromTagString(text, kind, name) {
	if (!text) return text ?? "";
	const key = tagKey({ kind, name });
	let removed = false;
	const rewritten = rewriteTagString(text, (token, c) => {
		if (tagKey(c) !== key) return token;
		removed = true;
		return "";
	});
	if (removed) return tidyTagString(rewritten);
	// Nothing the parser reads as that tag. A name the markup cannot hold
	// was still appended as text when its effect was created.
	const literal = literalTagRe(kind, name);
	return literal.test(text) ? tidyTagString(text.replace(literal, "")) : text;
}

/**
 * Convert a tag-string regex match into ActiveEffect creation data.
 * Weakness and limit markup has no effect representation and returns `null`.
 * @param {RegExpMatchArray} match  A match from CONFIG.litmv2.tagStringRe
 * @returns {{ name: string, type: string, system: object }|null}
 */
export function parseTagStringMatch(match) {
	const c = classifyTagStringMatch(match);
	switch (c.kind) {
		case "status":
			return {
				name: c.name,
				type: "status_tag",
				system: { tiers: StatusTagData.oneHot(c.tier) },
			};
		case "story":
			return {
				name: c.name,
				type: "story_tag",
				system: { isScratched: false, isSingleUse: c.isSingleUse },
			};
		default:
			return null;
	}
}

/**
 * Classify every tag token in a free-text string.
 * @param {string} text
 * @returns {ReturnType<typeof classifyTagStringMatch>[]}
 */
export function classifyTagString(text) {
	if (!text) return [];
	return Array.from(text.matchAll(tagStringRe()), classifyTagStringMatch);
}

/**
 * Parse every tag token in a free-text string into ActiveEffect creation
 * data. Weakness/limit tokens are filtered out.
 * @param {string} text
 * @returns {Array<{ name: string, type: string, system: object }>}
 */
export function parseTagString(text) {
	if (!text) return [];
	return Array.from(text.matchAll(tagStringRe()), parseTagStringMatch).filter(
		Boolean,
	);
}

/**
 * Converge a document's story/status effects onto the bracket markup in
 * `tagsString`. Addon-managed effects (flagged with `litmv2.addonId`) are
 * never touched. Canonical sync for the Challenge/Journey dual
 * representation (`system.tags` string ↔ ActiveEffects).
 * @param {Document} doc      The actor (or item) owning the effects
 * @param {string} tagsString Bracket tag markup
 * @param {object} [options]
 * @param {boolean} [options.hidden=false]  Create new effects hidden from players
 *        (existing effects keep their visibility; reconcile never updates it)
 * @returns {Promise<void>}
 */
export async function syncTagStringEffects(
	doc,
	tagsString,
	{ hidden = false } = {},
) {
	const desired = parseTagString(tagsString).map((d) =>
		hidden ? { ...d, system: { ...d.system, isHidden: true } } : d,
	);
	return reconcileTagEffects(doc, desired, {
		filter: (e) =>
			ACTOR_TAG_TYPES.has(e.type) && !e.getFlag("litmv2", "addonId"),
	});
}

/** Drag-payload `type` per classification kind. */
const DRAG_TYPES = {
	story: "story_tag",
	status: "status_tag",
	limit: "limit",
	weakness: "weakness_tag",
};

/**
 * Whether a legacy tag descriptor (the drag-payload / scene-tag shape built
 * by {@link tagDragData}) represents a status. The single place the
 * values-heuristic lives: a declared status type wins; otherwise any marked
 * tier value makes it a status. Accepts the pre-normalization short forms
 * (`status`) alongside the canonical AE type.
 * @param {object} tag  Descriptor `{ name, type, values, … }`
 * @returns {boolean}
 */
export function isStatusDescriptor(tag) {
	if (tag.type === "status_tag" || tag.type === "status") return true;
	return (
		Array.isArray(tag.values) &&
		tag.values.some((v) => v !== null && v !== false && v !== "")
	);
}

/**
 * Convert a legacy tag descriptor to ActiveEffect creation data, delegating
 * to the canonical effect factories. Counterpart of {@link tagDragData} —
 * the only descriptor→effect conversion in the system.
 * @param {object} tag  Descriptor `{ id, name, type, values, isScratched, isSingleUse, hidden, limitId }`
 * @returns {object} ActiveEffect creation data
 */
export function descriptorToEffectData(tag) {
	const base = isStatusDescriptor(tag)
		? statusTagEffect({
				name: tag.name,
				tiers: (tag.values ?? []).map((v) =>
					typeof v === "boolean" ? v : v != null,
				),
				isHidden: tag.hidden ?? false,
				limitId: tag.limitId ?? null,
			})
		: storyTagEffect({
				name: tag.name,
				isScratched: tag.isScratched ?? false,
				isSingleUse: tag.isSingleUse ?? false,
				isHidden: tag.hidden ?? false,
				limitId: tag.limitId ?? null,
			});
	return {
		...base,
		img: "systems/litmv2/assets/media/icons/consequences.svg",
		disabled: false,
	};
}

/**
 * The state of an existing tag effect that a drag payload carries, so a move
 * rebuilds the tag as it was instead of from its label (which names the
 * highest tier and none of the flags). Spread it over {@link tagDragData}'s
 * `extras`. Nothing is returned for a missing effect, so a chip dragged out of
 * prose, which has no effect behind it, keeps the defaults.
 *
 * `limitId` is left out on purpose: a limit belongs to the column the tag
 * leaves, so the destination has no limit with that id. A drop onto a limit
 * header supplies its own.
 * @param {ActiveEffect|null|undefined} effect  A story_tag or status_tag
 * @returns {{ hidden?: boolean, isScratched?: boolean, isSingleUse?: boolean, values?: (string|null)[] }}
 */
export function effectDragState(effect) {
	const system = effect?.system;
	if (!system) return {};
	const state = { hidden: system.isHidden ?? false };
	if (effect.type === "status_tag") {
		// Tier strings with null between, the shape the label payload and the
		// sidebar form already use. Raw booleans would read back as an empty
		// track once every box is marked (see `toTiers`).
		state.values = padTiers(system.tiers).map((marked, i) =>
			marked ? String(i + 1) : null,
		);
	} else {
		state.isScratched = system.isScratched ?? false;
		state.isSingleUse = system.isSingleUse ?? false;
	}
	return state;
}

/**
 * Build the canonical chip drag payload from a classification. Shared by the
 * global chip dragstart handler (ui-hooks) and the StoryTagSidebar so every
 * dragged tag carries the same shape.
 * @param {ReturnType<typeof classifyTagStringMatch>} c
 * @param {object} [extras]  Caller-specific fields (sourceActorId, sourceId, …)
 * @returns {object}
 */
export function tagDragData(c, extras = {}) {
	return {
		id: foundry.utils.randomID(),
		name: c.name,
		type: DRAG_TYPES[c.kind] ?? "story_tag",
		values: Array(maxStatusTier())
			.fill(null)
			.map((_, i) => (Number.parseInt(c.value, 10) === i + 1 ? c.value : null)),
		isScratched: false,
		isSingleUse: !!c.isSingleUse,
		value: c.value,
		...extras,
	};
}
