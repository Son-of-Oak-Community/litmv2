/**
 * Cross-module flag keys under the `litmv2` scope. A typo'd `getFlag` key
 * fails silently, so keys read/written in more than one file go through this
 * map. (Single-file keys — chat-card bookkeeping, legacy stashes — stay
 * local literals.)
 */
export const FLAGS = Object.freeze({
	rollDialogOwner: "rollDialogOwner",
	actionUuid: "actionUuid",
	sceneTags: "sceneTags",
	pendingSacrifice: "pendingSacrifice",
	secretGrace: "secretGrace",
	fellowshipIndex: "fellowshipIndex",
});

/** All theme-bound tag effect types (power, weakness, fellowship). */
export const THEME_TAG_TYPES = new Set([
	"power_tag",
	"weakness_tag",
	"fellowship_tag",
]);

/** Power-side theme tag types only (excludes weakness). */
export const POWER_TAG_TYPES = new Set(["power_tag", "fellowship_tag"]);

/** Effect types that live directly on actors (not on theme items). */
export const ACTOR_TAG_TYPES = new Set(["story_tag", "status_tag"]);

/**
 * Tag types whose invocation in a roll marks Improve on the owning theme
 * (weakness on its own theme, relationship on the fellowship theme).
 */
export const IMPROVE_MARKING_TAG_TYPES = new Set([
	"weakness_tag",
	"relationship_tag",
]);

/** Effect types that support the ScratchableMixin. */
export const SCRATCHABLE_TAG_TYPES = new Set([
	"power_tag",
	"fellowship_tag",
	"story_tag",
	"relationship_tag",
]);

/** Every tag-effect type — character tags + statuses. */
export const ALL_TAG_TYPES = new Set([
	"power_tag",
	"weakness_tag",
	"fellowship_tag",
	"relationship_tag",
	"story_tag",
	"status_tag",
]);

/**
 * Tag types valid as targets of an Action's power-tag-reference drop.
 * Excludes relationship_tag (per-pair, not generally useful as a
 * suggestion) and status_tag (statuses aren't named tags).
 */
export const POWER_REF_TAG_TYPES = new Set([
	"power_tag",
	"weakness_tag",
	"fellowship_tag",
	"story_tag",
]);

/** All effect type string identifiers. */
export const EFFECT_TYPES = Object.freeze({
	power_tag: "power_tag",
	weakness_tag: "weakness_tag",
	fellowship_tag: "fellowship_tag",
	relationship_tag: "relationship_tag",
	story_tag: "story_tag",
	status_tag: "status_tag",
});

/**
 * Maps effect type to its default localization key for group display.
 * `null` means the label is context-dependent (e.g., story_tag uses backpack name).
 */
export const EFFECT_GROUP_LABELS = Object.freeze({
	power_tag: "LITM.Terms.power_tags",
	weakness_tag: "LITM.Terms.weakness_tags",
	fellowship_tag: "LITM.Terms.fellowship_tags",
	relationship_tag: "LITM.Terms.relationship",
	story_tag: null,
	status_tag: "LITM.Terms.statuses",
});

/** Canonical ordering of effect types for display sorting. */
export const EFFECT_TAG_ORDER = Object.freeze({
	power_tag: 1,
	fellowship_tag: 2,
	weakness_tag: 3,
	relationship_tag: 4,
	story_tag: 5,
	status_tag: 6,
});

/** All actor document types in this system. */
export const ACTOR_TYPES = {
	hero: "hero",
	challenge: "challenge",
	journey: "journey",
	fellowship: "fellowship",
	story_theme: "story_theme",
};

/** All item document types in this system. */
export const ITEM_TYPES = {
	theme: "theme",
	themebook: "themebook",
	action: "action",
	trope: "trope",
	backpack: "backpack",
	story_theme: "story_theme",
	vignette: "vignette",
	addon: "addon",
};

/**
 * Actor types that store limits in flags rather than system.limits. The
 * Fellowship has none: the Core Book gives Limits to Heroes, Challenges and
 * progress Limits only (p.169) — a group-wide clock is a story limit.
 */
export const FLAG_LIMIT_TYPES = new Set(["hero", "journey"]);

export const BURN_POWER = 3;

export const ITEM_DEFAULT_ICONS = {
	addon: "systems/litmv2/assets/media/icons/rating.svg",
	vignette: "systems/litmv2/assets/media/icons/consequences.svg",
	backpack: "systems/litmv2/assets/media/icons/backpack.svg",
	trope: "icons/svg/target.svg",
	action: "icons/svg/book.svg",
};

/** Localization keys for might level options (shared by challenge + addon sheets). */
export const MIGHT_OPTIONS = {
	adventure: "LITM.Terms.adventure",
	greatness: "LITM.Terms.greatness",
};

/** Maps effect type → CSS variable name for the accent color. */
export const EFFECT_TYPE_COLORS = {
	power_tag: "--color-litm-tag",
	weakness_tag: "--color-litm-weakness",
	fellowship_tag: "--color-litm-tag",
	relationship_tag: "--color-litm-tag",
	story_tag: "--color-litm-tag",
	status_tag: "--color-litm-status",
};

/** All valid theme level keys, derived from the mutable LitmConfig.theme_levels. */
export function getThemeLevels() {
	return Object.keys(LitmConfig.theme_levels);
}

/** The default (first) theme level key. */
export function getDefaultThemeLevel() {
	return Object.keys(LitmConfig.theme_levels)[0];
}

export const ROLL_TYPES = {
	quick: {
		flavor: () => "LITM.Ui.roll_quick",
		effect: () => null,
		hasPower: false,
		outcome: null,
	},
	tracked: {
		flavor: () => "LITM.Ui.roll_tracked",
		effect: () => null,
		hasPower: true,
		outcome: null,
	},
	// A camp action is a Detailed roll (p.181): its Power is spent afterwards.
	campAction: {
		flavor: () => "LITM.Ui.roll_campAction",
		effect: () => null,
		hasPower: true,
		outcome: null,
	},
	mitigate: {
		flavor: () => "LITM.Ui.roll_mitigate",
		effect: () => ({
			action: "LITM.Effects.mitigate.action",
			description: "LITM.Effects.mitigate.description",
			cost: "LITM.Effects.mitigate.cost",
		}),
		hasPower: true,
		outcome: null,
	},
	sacrifice: {
		flavor: (roll) => {
			const levelKey = roll.litm.sacrificeLevel || "painful";
			return `LITM.Ui.sacrifice_${levelKey} LITM.Ui.roll_sacrifice`;
		},
		effect: () => null,
		hasPower: false,
		outcome: (roll) => {
			// Natural 2 / 12 override Power for all action rolls (p.151).
			const diceTotal = roll.dice.reduce((sum, die) => sum + die.total, 0);
			if (diceTotal === 2) {
				return {
					label: "consequences",
					description: "LITM.Ui.roll_sacrifice_failure",
				};
			}
			if (diceTotal === 12 || roll.total >= 10) {
				return {
					label: "success",
					description: "LITM.Ui.roll_sacrifice_success",
				};
			}
			if (roll.total >= 7) {
				return { label: "snc", description: "LITM.Ui.roll_sacrifice_mixed" };
			}
			return {
				label: "consequences",
				description: "LITM.Ui.roll_sacrifice_failure",
			};
		},
	},
};

const TAG_STRING_RE_SOURCE = String.raw`(?!\b|\s)\[([^^\d[\]{}!]+?)(!)?(?:([-:])(\d+)?)?\]`;
const TAG_STRING_RE_FLAGS = "gi";

/** Create a fresh tag-string regex (g flag requires new instance per use). */
export function makeTagStringRe() {
	return new RegExp(TAG_STRING_RE_SOURCE, TAG_STRING_RE_FLAGS);
}

/**
 * Instance-based config stored as CONFIG.litmv2.
 * Contains mutable, world-customizable values.
 */
export const LitmConfig = {
	/** Default hero Limit value. Mirrored from the world setting at ready. */
	heroLimit: 5,

	/** @see {@link LitmConfig.maxStatusTier} */
	_maxStatusTierOverride: null,

	/**
	 * How many boxes a status track has — the highest tier any status can
	 * reach, and therefore the tier at which a status becomes permanent
	 * (death or transformation).
	 *
	 * Derived rather than configured: the Core Book ties the two together
	 * ("lowering the default Limit for Heroes to 4 (5 is permanent)", p.169),
	 * so a Hero Limit of 5 gives the RAW six-box track and a homebrew Limit
	 * of 7 deepens every track in the world to 8. The floor keeps gritty
	 * worlds at six boxes — challenges, progress clocks and RAW's own tier-6
	 * statuses must not shrink because heroes got fragile.
	 *
	 * Settable, so a module can decouple it from the Hero Limit.
	 * @type {number}
	 */
	get maxStatusTier() {
		return this._maxStatusTierOverride ?? Math.max(6, this.heroLimit + 1);
	},

	set maxStatusTier(value) {
		this._maxStatusTierOverride = value;
	},

	/** Maximum non-fellowship themes a hero can have. Mirrored from the world setting at ready. */
	themeLimit: 4,

	/**
	 * Typical Challenge Roles (Core Book p.110). Keys are stored in
	 * `ChallengeData#category` and labelled by `LITM.ChallengeRoles.<key>`;
	 * any other text in that field is a custom role, shown as typed.
	 */
	challengeRoles: [
		"aggressor",
		"charge",
		"countdown",
		"influence",
		"mystery",
		"obstacle",
		"pursuer",
		"quarry",
		"sapper",
		"support",
		"watcher",
	],

	/**
	 * Improve marks needed before a theme can choose an advancement.
	 * Mirrored from the world setting at registration time (init) — the
	 * ThemeData schema reads it for the track's `max` before `ready`.
	 */
	improveThreshold: 3,

	challenge_types: [
		"attacker",
		"barrier-hazard",
		"charge",
		"countdown",
		"mystery",
		"pursuer",
		"quarry",
		"temptation",
		"watcher",
	],

	vignette_types: ["block", "harm", "stress", "complication", "setback"],

	/**
	 * You can use this to completely override the default roll formula/resolver.
	 * @link modules/apps/roll/roll-dialog.js
	 * @link modules/apps/roll/roll.js
	 */
	roll: { formula: null, resolver: null },

	theme_levels: {
		origin: [
			"circumstance",
			"past",
			"devotion",
			"mystery",
			"people",
			"possessions",
			"personality",
			"trade-or-skill",
			"trait",
			"hedge-magic",
		],
		adventure: [
			"prodigious-skill",
			"duty",
			"relic",
			"uncanny-being",
			"thaumaturgy",
		],
		greatness: [
			"rulership",
			"destiny",
			"mastery",
			"monstrosity",
			"grand-thaumaturgy",
		],
	},

	get tagStringRe() {
		return makeTagStringRe();
	},

	sceneLinkRe: /@ActivateScene\[([^\]]+)\](?:\{([^}]+)\})?/gi,

	assets: {
		logo: "systems/litmv2/assets/media/logo.svg",
		splash: "systems/litmv2/assets/media/litm_splash.webp",
		marshal_crest: "systems/litmv2/assets/media/marshal-crest.webp",
		icons: {
			base: "systems/litmv2/assets/media/icons/",
			backpack: "backpack.svg",
			fellowship: "fellowship.svg",
			trope: "book.svg",
			vignette: "consequences.svg",
			addon: "rating.svg",
			default: "icons/svg/item-bag.svg",
			defaultActor: "icons/svg/mystery-man.svg",
		},
		preloads: [],
	},
};
