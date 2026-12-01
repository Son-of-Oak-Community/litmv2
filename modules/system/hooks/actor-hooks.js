import { createLegacyActorEffects } from "../../actor/litm-actor.js";
import {
	narratorSeats,
	plausibleFellowshipSeat,
	readRollSeat,
} from "../../apps/roll/roll-pipeline.js";
import {
	addToTagString,
	removeFromTagString,
	renameInTagString,
	retierInTagString,
} from "../../item/action/tag-string.js";
import { error } from "../../logger.js";
import {
	findFellowshipTheme,
	getStoryTagSidebar,
	localize as t,
} from "../../utils.js";
import {
	ACTOR_TAG_TYPES,
	ACTOR_TYPES,
	FLAGS,
	THEME_TAG_TYPES,
} from "../config.js";
import { Sockets } from "../sockets.js";

export function registerActorHooks() {
	_prepareCharacterOnCreate();
	_migrateLegacyActorOnCreate();
	_validateFellowshipThemes();
	_enforceHeroItemLimits();
	_validateEffectType();
	_syncUiOnEffectChange();
	_recalcLimitsOnStatusChange();
	mirrorTagEffectsIntoString();
	// First of the presence-flag hooks: the HUD strip and the seat-taken hook
	// both read the Narrator's seat memory it keeps current.
	guardFellowshipSeat();
	_syncRollDialogHudOnUpdate();
	_flashSacrificeBannerOnUpdate();
	demoteRollDialogOnSeatTaken();
	_syncStoryThemeActorToItem();
	_enforceStoryThemeActorLimits();
}

function _prepareCharacterOnCreate() {
	Hooks.on("preCreateActor", (actor, data, _options, _userId) => {
		const tokenDefaults = {
			hero: {
				sight: { enabled: true },
				actorLink: true,
				disposition: foundry.CONST.TOKEN_DISPOSITIONS.FRIENDLY,
				displayBars: foundry.CONST.TOKEN_DISPLAY_MODES.OWNER_HOVER,
				bar1: { attribute: "limit" },
				texture: { src: actor.prototypeToken?.texture?.src || actor.img },
			},
			fellowship: {
				actorLink: true,
				disposition: foundry.CONST.TOKEN_DISPOSITIONS.FRIENDLY,
			},
			challenge: {
				disposition: foundry.CONST.TOKEN_DISPOSITIONS.NEUTRAL,
			},
			journey: {
				disposition: foundry.CONST.TOKEN_DISPOSITIONS.NEUTRAL,
			},
			story_theme: {
				actorLink: true,
				disposition: foundry.CONST.TOKEN_DISPOSITIONS.FRIENDLY,
				texture: { src: actor.prototypeToken?.texture?.src || actor.img },
			},
		};
		const prototypeToken = tokenDefaults[data.type] ?? null;
		if (prototypeToken) actor.updateSource({ prototypeToken });

		// A duplicated or imported Hero must not bring an owed Sacrifice along:
		// the debt names the original's card, which the copy can never pay.
		if (actor.flags?.litmv2?.[FLAGS.pendingSacrifice])
			actor.updateSource({
				[`flags.litmv2.${FLAGS.pendingSacrifice}`]:
					new foundry.data.operators.ForcedDeletion(),
			});

		// Fellowship actors default to OWNER permission for all players
		if (data.type === "fellowship") {
			actor.updateSource({
				ownership: { default: foundry.CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER },
			});
			if (actor.img === CONFIG.litmv2.assets.icons.defaultActor) {
				actor.updateSource({
					img: "systems/litmv2/assets/media/icons/fellowship.svg",
				});
			}
		}
	});

	const ACTOR_SETUP = {
		async story_theme(actor) {
			const hasTheme = actor.items.some((i) => i.type === "story_theme");
			if (!hasTheme) {
				await actor.createEmbeddedDocuments("Item", [
					{ name: actor.name, type: "story_theme" },
				]);
			}
		},
		async hero(actor, options) {
			if (options?.litm?.skipAutoSetup) return;
			const themeLimit = CONFIG.litmv2?.themeLimit ?? 4;
			const themes = actor.items.filter((it) => it.type === "theme");
			const missingThemes = Math.max(themeLimit - themes.length, 0);
			if (missingThemes > 0) {
				// Explicit sort: left at 0, the sheet would show them in DB order.
				const lastSort = Math.max(0, ...themes.map((it) => it.sort ?? 0));
				const themeItems = Array(missingThemes)
					.fill()
					.map((_, i) => ({
						name: `${t("TYPES.Item.theme")} ${i + 1}`,
						type: "theme",
						sort: lastSort + (i + 1) * CONST.SORT_INTEGER_DENSITY,
					}));
				await actor.createEmbeddedDocuments("Item", themeItems);
			}
			const backpack = actor.items.find((it) => it.type === "backpack");
			if (!backpack) {
				await actor.createEmbeddedDocuments("Item", [
					{ name: t("TYPES.Item.backpack"), type: "backpack" },
				]);
			}
		},
		async journey(actor) {
			if (!actor.system.generalConsequences) {
				const [vignette] = await actor.createEmbeddedDocuments("Item", [
					{
						name: t("LITM.Terms.general_consequences"),
						type: "vignette",
						"system.isConsequenceOnly": true,
					},
				]);
				await actor.update({
					"system.generalConsequences": vignette?.id || "",
				});
			}
		},
	};

	Hooks.on("createActor", (actor, options) => {
		(async () => {
			// createActor fires on every client; with two GMs online, scaffolding
			// on each would create every default item twice.
			if (game.user !== game.users.activeGM) return;
			// Compendium documents are templates, not playable copies — never
			// auto-scaffold them (the write also fails on locked packs). A world
			// copy made from the pack re-fires this hook and gets scaffolded then.
			if (actor.pack) return;
			await ACTOR_SETUP[actor.type]?.(actor, options);
			if (options?.renderSheet && actor.isOwner) {
				actor.sheet.render(true, { mode: 1 });
			}
		})().catch((err) => error("Failed to setup actor", err));
	});
}

/**
 * Validate and enforce fellowship theme limits (max 1 per hero)
 */
function _validateFellowshipThemes() {
	// Enforce fellowship theme limits on fellowship actors (max 1)
	Hooks.on("preUpdateItem", (item, data, _options, _userId) => {
		const expanded = foundry.utils.expandObject(data);
		if (item.type !== "theme" || !expanded.system?.isFellowship) return;
		if (item.system.isFellowship) return;

		const actor = item.actor;
		if (actor?.type !== "fellowship") return;

		const existingFellowship = actor.items.find(
			(i) => i.type === "theme" && i.system.isFellowship && i.id !== item.id,
		);

		if (existingFellowship) {
			ui.notifications.warn(
				game.i18n.localize("LITM.Ui.warn_fellowship_limit"),
			);
			return false;
		}
	});

	Hooks.on("preCreateItem", (item, data, _options, _userId) => {
		if (item.type !== "theme" || !data.system?.isFellowship) return;

		const actor = item.parent;
		if (actor?.type !== "fellowship") return;

		const existingFellowship = findFellowshipTheme(actor);

		if (existingFellowship) {
			ui.notifications.warn(
				game.i18n.localize("LITM.Ui.warn_fellowship_limit"),
			);
			return false;
		}
	});
}

/**
 * Prevent incompatible effect types from being created on wrong parent documents.
 * Theme-bound tag effects belong on theme/story_theme items only.
 */
function _validateEffectType() {
	Hooks.on("preCreateActiveEffect", (effect) => {
		if (!THEME_TAG_TYPES.has(effect.type)) return;
		const parent = effect.parent;
		if (!parent) return; // Allow creation in compendiums
		if (
			parent.documentName === "Item" &&
			["theme", "story_theme"].includes(parent.type)
		)
			return;
		ui.notifications.warn("LITM.Ui.warn_invalid_effect_target", {
			localize: true,
		});
		return false;
	});
}

/**
 * Re-render all tag-aware UI (sidebar, roll dialogs, hero sheets) when effects change.
 * Centralized here so the HUD, sidebar, macros, etc. don't each need their own hooks.
 */
function _syncUiOnEffectChange() {
	const sync = (effect) => {
		if (!ACTOR_TAG_TYPES.has(effect.type)) return;
		// Sidebar
		const sidebar = getStoryTagSidebar();
		if (sidebar) {
			sidebar.invalidateCache();
			sidebar.render();
			sidebar.refreshRollDialogs();
		}
		// Actor sheet — find the owning actor and re-render
		const actor =
			effect.parent?.documentName === "Actor"
				? effect.parent
				: effect.parent?.parent;
		if (actor?.sheet?.rendered) actor.sheet.render();
	};
	Hooks.on("createActiveEffect", sync);
	Hooks.on("updateActiveEffect", sync);
	Hooks.on("deleteActiveEffect", sync);
}

/**
 * Keep each limit's stored `value` in step with the statuses linked to it, and
 * through `recalculateLimitValues` announce `litm.limitReached` when one crosses
 * its max. Every status write goes through an ActiveEffect create, update or
 * delete — `addStatus`, Spend Power Inflict, chat actions, the token HUD,
 * sheets — so this one choke point covers them all, where only the story-tag
 * sidebar used to recalc.
 *
 * Runs on the client of the user who made the change: it announces once, and
 * that user owns the actor. A status with no limit moves no limit, so only
 * linked statuses (or a change to the link itself) recalc. A recalc rewrites
 * every limit's value as its statuses plus the offset Advance and Set Back left
 * on it (`advanced`), so progress added directly survives it.
 */
function _recalcLimitsOnStatusChange() {
	const recalc = (effect) => {
		const actor =
			effect.parent?.documentName === "Actor"
				? effect.parent
				: effect.parent?.parent;
		if (!actor || actor.pack) return;
		actor.system?.recalculateLimitValues?.()?.catch(console.error);
	};

	Hooks.on("createActiveEffect", (effect, _options, userId) => {
		if (userId !== game.userId) return;
		if (effect.type === "status_tag" && effect.system?.limitId) recalc(effect);
	});
	Hooks.on("updateActiveEffect", (effect, changes, _options, userId) => {
		if (userId !== game.userId) return;
		if (effect.type !== "status_tag") return;
		const system = changes?.system;
		if (!system) return;
		const relinked = "limitId" in system;
		// Hiding or revealing a status changes whether it counts.
		const counted = "tiers" in system || "isHidden" in system;
		if (!relinked && !counted) return;
		if (relinked || effect.system?.limitId) recalc(effect);
	});
	Hooks.on("deleteActiveEffect", (effect, _options, userId) => {
		if (userId !== game.userId) return;
		if (effect.type === "status_tag" && effect.system?.limitId) recalc(effect);
	});
	// Whether a hidden status counts depends on a player owning the actor
	// (countsTowardLimit), so an ownership change can move its limits.
	Hooks.on("updateActor", (actor, changes, _options, userId) => {
		if (userId !== game.userId || actor.pack) return;
		if (!("ownership" in (changes ?? {}))) return;
		actor.system?.recalculateLimitValues?.()?.catch(console.error);
	});
}

/** The tag-string markup kind each actor tag effect is written as. */
const TAG_KIND_BY_EFFECT_TYPE = { story_tag: "story", status_tag: "status" };

/**
 * Tag-string rewrites queued per actor. A batch of effects fires one hook
 * each; run one at a time, each reads the string the one before it wrote.
 * @type {WeakMap<Actor, Promise>}
 */
const tagStringQueues = new WeakMap();

/**
 * A Challenge or a Journey keeps its tags twice: as ActiveEffects, which play
 * changes, and as the `system.tags` string, which edit mode saves and play
 * views render. Write every change to an own tag effect back into the string:
 * a new one is appended, a status takes its tier now, a renamed one takes its
 * new name, a deleted one is taken out.
 *
 * This used to live on the open sheet, so a change made from the sidebar, the
 * token HUD or a chat card while the sheet was closed never reached the
 * string: the sheet then showed the tags as written, and leaving edit mode
 * undid the change. Each rewrite is a no-op when the string already says so,
 * which is what keeps the sheet's own string -> effects sync from looping.
 *
 * Runs once, on the client of the user who made the change. An addon's
 * effects belong to the addon's string, not the actor's (see
 * `ChallengeData#playTags`).
 */
export function mirrorTagEffectsIntoString() {
	const mirror = (effect, userId, rewrite) => {
		if (userId !== game.userId) return;
		const actor = effect.parent;
		if (actor?.documentName !== "Actor" || actor.pack || !actor.isOwner) return;
		if (typeof actor.system?.syncEffectsFromTagString !== "function") return;
		const kind = TAG_KIND_BY_EFFECT_TYPE[effect.type];
		if (!kind || effect.getFlag("litmv2", "addonId")) return;
		const turn = (tagStringQueues.get(actor) ?? Promise.resolve()).then(() => {
			const current = actor.system.tags || "";
			const next = rewrite(current, kind);
			if (next !== current) return actor.update({ "system.tags": next });
		});
		tagStringQueues.set(actor, turn.catch(console.error));
	};

	Hooks.on("createActiveEffect", (effect, _options, userId) =>
		mirror(effect, userId, (text, kind) =>
			addToTagString(
				text,
				kind,
				effect.name,
				effect.system.toTagString(effect.name),
			),
		),
	);
	// The update hook has only the new name; remember the old one for it.
	// One update can carry many effects and they share one `options`, so the
	// old names are kept per effect id.
	Hooks.on("preUpdateActiveEffect", (effect, changes, options) => {
		if (!("name" in (changes ?? {})) || changes.name === effect.name) return;
		if (!TAG_KIND_BY_EFFECT_TYPE[effect.type]) return;
		options.litmv2PreviousNames ??= {};
		options.litmv2PreviousNames[effect.id] = effect.name;
	});
	Hooks.on("updateActiveEffect", (effect, _changes, options, userId) =>
		mirror(effect, userId, (text, kind) => {
			const previousName = options?.litmv2PreviousNames?.[effect.id];
			const renamed = previousName
				? renameInTagString(text, kind, previousName, effect.name)
				: text;
			return kind === "status"
				? retierInTagString(
						renamed,
						effect.name,
						effect.system?.currentTier ?? 0,
					)
				: renamed;
		}),
	);
	Hooks.on("deleteActiveEffect", (effect, _options, userId) =>
		mirror(effect, userId, (text, kind) =>
			removeFromTagString(text, kind, effect.name),
		),
	);
}

const HERO_ITEM_LIMITS = {
	theme: {
		max: () => CONFIG.litmv2?.themeLimit ?? 4,
		warnKey: "LITM.Ui.warn_theme_limit",
		filter: (i) => i.type === "theme" && !i.system.isFellowship,
	},
	backpack: {
		max: () => 1,
		warnKey: "LITM.Ui.warn_backpack_limit",
		filter: (i) => i.type === "backpack",
	},
};

function _enforceHeroItemLimits() {
	Hooks.on("preCreateItem", (item, _data, _options, _userId) => {
		const actor = item.parent;
		if (actor?.type !== "hero") return;

		const limit = HERO_ITEM_LIMITS[item.type];
		if (!limit) return;
		if (item.type === "theme" && item.system?.isFellowship) return;

		if (actor.items.filter(limit.filter).length >= limit.max()) {
			ui.notifications.warn(game.i18n.localize(limit.warnKey));
			return false;
		}
	});
}

/**
 * Prevent incompatible items on story_theme actors and limit to 1 story_theme item.
 */
function _enforceStoryThemeActorLimits() {
	Hooks.on("preCreateItem", (item) => {
		const actor = item.parent;
		if (actor?.type !== "story_theme") return;

		if (item.type !== "story_theme") {
			ui.notifications.warn(t("LITM.Ui.warn_story_theme_actor_item_type"));
			return false;
		}

		const existing = actor.items.filter((i) => i.type === "story_theme");
		if (existing.length >= 1) {
			ui.notifications.warn(t("LITM.Ui.warn_story_theme_actor_limit"));
			return false;
		}
	});
}

/**
 * Sync story_theme actor name/image to its embedded item when the actor changes.
 * Gated to the user who made the change, who owns the embedded item through the
 * actor — see `_syncTitleTagOnRename` in item-hooks.
 */
function _syncStoryThemeActorToItem() {
	Hooks.on("updateActor", (actor, data, _options, userId) => {
		if (userId !== game.userId) return;
		if (actor.type !== "story_theme") return;
		const theme = actor.system.storyTheme;
		if (!theme) return;

		const updates = {};
		if ("name" in data && theme.name !== data.name) updates.name = data.name;
		if ("img" in data && theme.img !== data.img) updates.img = data.img;
		if (Object.keys(updates).length) theme.update(updates).catch(console.error);
	});
}

/**
 * When an actor is created (embedded items don't fire createItem), create
 * proper AEs from any stashed legacy flag data. Sidebar "Import Data" skips
 * this hook; `LitmActor#importFromJSON` covers it.
 *
 * createActor fires on every connected client; the follow-up writes
 * (ensureTitleTag, relationship effects) must run on exactly one of them.
 * Without this guard a player creating a hero and the GM both run
 * ensureTitleTag, producing a duplicate title tag (hidden on the sheet but
 * doubled in the roll dialog). Gate to the triggering user, who owns the
 * new actor and can mutate it.
 */
function _migrateLegacyActorOnCreate() {
	Hooks.on("createActor", async (actor, _options, userId) => {
		if (userId !== game.userId) return;
		// Foundry doesn't await hook callbacks; log a failure instead of
		// leaving it as an unhandled rejection.
		try {
			await createLegacyActorEffects(actor);
		} catch (err) {
			error(`Setting up actor ${actor.name} failed`, err);
		}
	});
}

/**
 * Re-render the roll dialog HUD when an actor that can host a roll dialog is
 * updated (e.g. flag changes indicating dialog open/close).
 *
 * The Fellowship belongs here as much as a Hero does: Acting Together rides
 * that actor. Gated on the hero type alone, the strip for a group roll never
 * refreshed — it kept showing a call that had already moved on, and never
 * cleared when the roll ended.
 */
const ROLL_DIALOG_HOST_TYPES = new Set([
	ACTOR_TYPES.hero,
	ACTOR_TYPES.fellowship,
]);

function _syncRollDialogHudOnUpdate() {
	Hooks.on("updateActor", (actor) => {
		if (!ROLL_DIALOG_HOST_TYPES.has(actor.type)) return;
		game.litmv2.rollDialogHud?.render?.();
	});
}

/**
 * A player may take the seat of a roll the GM opened from their Hero's sheet
 * (`resolveRollDialogOwnership`). The presence flag then names the player,
 * but the GM's dialog still believed it owned the roll, so both could press
 * Roll. Step down to viewer and follow the new owner's draft.
 *
 * The GM is not the only one who has to hear it. Every other client holding a
 * dialog for the roll still named the old owner, and a dialog only accepts
 * snapshots from the owner it knows, so a third viewer went deaf to the new
 * one. Each of them follows the seat and asks for the draft again.
 */
export function demoteRollDialogOnSeatTaken() {
	Hooks.on("updateActor", (actor, changes) => {
		const flagPath = `flags.litmv2.${FLAGS.rollDialogOwner}`;
		if (!foundry.utils.hasProperty(changes, flagPath)) return;
		// A live Fellowship call's seat is the Narrator's, whatever a player
		// just wrote (see readRollSeat): it is never followed to them.
		const flag = readRollSeat(actor);
		const sheet = actor.sheet;
		if (!flag?.ownerId || !sheet?.hasRollDialog) return;
		const dialog = sheet.rollDialogInstance;
		// The new owner's own client claims the seat itself, in `renderRollDialog`.
		if (flag.ownerId === game.user.id) return;
		if (!dialog.followSeat(flag.ownerId)) return;
		Sockets.dispatch("requestRollDialogSync", { actorId: actor.id });
		if (dialog.rendered) dialog.render();
	});
}

/**
 * Every player owns the Fellowship, so any of them can write its roll
 * presence flag, and a Narrator-called roll there (Acting Together) is the
 * Narrator's to hold. Each client remembers the flag as a Narrator last wrote
 * it (`narratorSeats`; the server attests every write's author), and readers
 * take a live call's seat from there (`readRollSeat`), so no window follows a
 * player's rewrite, whatever it says. When a player changes a called
 * Fellowship flag, or writes a call, the active Narrator's client puts back
 * what a Narrator wrote, in one replacing write. An ordinary Fellowship roll
 * stays anyone's. Registered before the seat-taken hook, so it reads a
 * current memory.
 */
export function guardFellowshipSeat() {
	const key = FLAGS.rollDialogOwner;
	const path = `flags.litmv2.${key}`;
	const restore = async (actor, call) => {
		const { ForcedReplacement, ForcedDeletion } = foundry.data.operators;
		try {
			await actor.update({
				[path]: call ? ForcedReplacement.create(call) : ForcedDeletion.create(),
			});
		} catch (err) {
			error("Could not restore the Fellowship's roll seat:", err);
		}
	};
	// Seeded from the world setting, which only a Narrator writes: a flag a
	// player rewrote while no Narrator was connected is not believed by a
	// client that loads afterwards. A Fellowship never written under this
	// record (an older world) falls back to a plausible flag.
	Hooks.once("ready", () => {
		const saved = game.settings.get("litmv2", "fellowshipSeats") ?? {};
		for (const actor of game.actors.filter((a) => a.type === "fellowship")) {
			const flag = actor.getFlag("litmv2", key) ?? null;
			const call =
				actor.id in saved ? saved[actor.id] : plausibleFellowshipSeat(flag);
			narratorSeats.set(actor.id, call);
			// The Narrator coming back puts right what a player wrote meanwhile:
			// a call they rewrote, or one they forged where none was recorded.
			if (
				(call?.narrator || (actor.id in saved && flag?.narrator)) &&
				game.users.activeGM?.id === game.user.id &&
				JSON.stringify(flag) !== JSON.stringify(call)
			)
				restore(actor, call);
		}
	});
	Hooks.on("updateActor", async (actor, changes, _options, userId) => {
		if (actor.type !== "fellowship") return;
		const touched =
			foundry.utils.hasProperty(changes, path) ||
			foundry.utils.hasProperty(changes, `flags.litmv2.-=${key}`);
		if (!touched) return;
		const now = actor.getFlag("litmv2", key) ?? null;
		if (game.users.get(userId)?.isGM) {
			narratorSeats.set(actor.id, now);
			// The writing Narrator's client records it where players can't.
			if (userId === game.user.id) {
				const saved = game.settings.get("litmv2", "fellowshipSeats") ?? {};
				game.settings
					.set("litmv2", "fellowshipSeats", { ...saved, [actor.id]: now })
					?.catch?.(console.error);
			}
			return;
		}
		const before = narratorSeats.get(actor.id) ?? null;
		if (!before?.narrator && !now?.narrator) return;
		if (game.users.activeGM?.id !== game.user.id) return;
		await restore(actor, before);
	});
}

/**
 * Flash the sacrifice banner on peer clients when a hero's roll dialog
 * transitions into sacrifice mode. The flag's `openedAt` is preserved
 * across type changes, so we track which (actorId, openedAt) we've already
 * announced — banner fires exactly once per arming, even though the flag
 * may be rewritten several times in a session.
 */
function _flashSacrificeBannerOnUpdate() {
	const announced = new Map(); // actorId → openedAt last announced
	Hooks.on("updateActor", (actor, changes) => {
		if (actor.type !== "hero") return;
		const flagPath = `flags.litmv2.${FLAGS.rollDialogOwner}`;
		if (!foundry.utils.hasProperty(changes, flagPath)) return;
		const flag = actor.getFlag("litmv2", FLAGS.rollDialogOwner);
		if (!flag) {
			announced.delete(actor.id);
			return;
		}
		if (flag.type !== "sacrifice") return;
		if (flag.ownerId === game.user.id) return;
		if (announced.get(actor.id) === flag.openedAt) return;
		announced.set(actor.id, flag.openedAt);
		// Modules can return false from `litm.sacrificePrepared` to suppress
		// the default banner (e.g. to replace it with their own treatment).
		if (Hooks.call("litm.sacrificePrepared", { actor }) === false) return;
		game.litmv2.showSacrificeBanner?.(actor.name);
	});
}
