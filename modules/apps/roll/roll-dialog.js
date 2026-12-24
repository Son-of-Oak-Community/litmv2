import {
	effectToPlain,
	resolveTagActorId,
} from "../../active-effects/effect-queries.js";
import { maxStatusTier } from "../../active-effects/status-tag-data.js";
import {
	graceBonusLabel,
	secretGraceTier,
} from "../../actor/hero/secret-grace.js";
import { ALL_TAG_TYPES, EFFECT_TAG_ORDER, FLAGS } from "../../system/config.js";
import { renderAction } from "../../system/renderers/action-renderer.js";
import { LitmSettings } from "../../system/settings.js";
import { Sockets } from "../../system/sockets.js";
import {
	getStoryTagSidebar,
	levelIcon,
	localize as t,
	viewLinkedRefAction,
} from "../../utils.js";
import { LitmEmbedPopout } from "../embed-popout.js";
import { mitigationBannerText } from "../mitigation.js";
import { StoryTagsStore } from "../story-tags/story-tags-store.js";
import { findBurnedSelection, nextStateAfterScratched } from "./burn-cap.js";
import { findHeroTagConflict, refusesHelperTag } from "./group-roll.js";
import { LitmRoll } from "./roll.js";
import {
	canEditNarratorFields,
	canEditTradePower,
	canToggleSacrifice,
	isNarratorControlled,
	requiresRollApproval,
	showsRollSettings,
} from "./roll-authority.js";
import {
	actableActorIds,
	buildActionContext,
	buildAllyTagGroups,
	buildContributedTagGroups,
	buildGmViewerContext,
	buildGroupRollTabs,
	buildOwnerContext,
	buildSceneActorTagGroups,
	buildSceneStatusItems,
	buildSceneStoryTagItems,
	classicMightScale,
	makeTagDecorator,
	mightFromPicks,
	mightName,
	mightScaleRows,
	rollLookClass,
	sortByTypeThenName,
	summarizeChips,
} from "./roll-dialog-context.js";
import {
	buildRollPreview,
	executeRoll,
	resolveRollDialogOwnership,
} from "./roll-pipeline.js";
import { refuseUnpaidSacrifice } from "./roll-request.js";
import { RollSync } from "./roll-sync.js";
import {
	hasPainfulSacrificeTarget,
	isThemeSpent,
	storyThemeMaySacrifice,
} from "./sacrifice-rules.js";

export { resolveRollDialogOwnership };

/** Dialogs with a submit in flight; see `LitmRollDialog._onSubmit`. */
const submitting = new WeakSet();

/** How long a reloaded owner waits for a viewer's answer to its reseat request. */
const RESEAT_WINDOW_MS = 5000;

/**
 * The fields the owner takes from the Narrator's edits: their half of the roll
 * (move, Might, Secret Grace) and the Action they called with its title. The
 * roller's own fields (modifier, Trade Power, the Sacrifice's terms) and the
 * call itself (stamp, seat, participants) are never taken from another client.
 */
const NARRATOR_EDIT_FIELDS = [
	"type",
	"might",
	"sacrificeBonus",
	"actionUuid",
	"title",
];

export class LitmRollDialog extends foundry.applications.api.HandlebarsApplicationMixin(
	foundry.applications.api.ApplicationV2,
) {
	static DEFAULT_OPTIONS = {
		id: "litm-roll-dialog",
		classes: ["litm", "litm--roll"],
		tag: "form",
		window: {
			title: "LITM.Ui.roll_title",
			resizable: true,
		},
		position: {
			width: 600,
			height: 720,
		},
		form: {
			handler: LitmRollDialog._onSubmit,
			// Closed by `_onSubmit` itself: a submit refused by a guard (e.g. a
			// Painful sacrifice with no theme left) must keep the window, and
			// with it the shared roll, open.
			closeOnSubmit: false,
		},
		actions: {
			sendToNarrator: LitmRollDialog.#onSendToNarrator,
			narratorCommand: LitmRollDialog.#onNarratorCommand,
			mightStep: LitmRollDialog.#onMightStep,
			graceToggle: LitmRollDialog.#onGraceToggle,
			toggleMightPicker: LitmRollDialog.#onToggleMightPicker,
			pickMight: LitmRollDialog.#onPickMight,
			"spend-half": LitmRollDialog.#onSpendHalf,
			viewLinkedRef: viewLinkedRefAction,
			viewActionCard: LitmRollDialog.#onViewActionCard,
			clearAction: LitmRollDialog.#onClearAction,
			toggleRollTag: LitmRollDialog.#onToggleRollTag,
			selectSacrificeTheme: LitmRollDialog.#onSelectSacrificeTheme,
			setSacrificeLevel: LitmRollDialog.#onSetSacrificeLevel,
			openSecretGrace: LitmRollDialog.#onOpenSecretGrace,
		},
	};

	static PARTS = {
		form: {
			template: "systems/litmv2/templates/apps/roll-dialog.html",
			scrollable: [
				".litm--roll-dialog-tags-fieldset",
				".litm--roll-dialog-tags-fieldset section.tab",
			],
		},
	};

	/** Whether this window opened in the per-player Cards look. */
	get isCardsLook() {
		return this.#lookClass === "litm--roll-cards";
	}

	static create(options) {
		return new LitmRollDialog(options);
	}

	/** Delegates to {@link executeRoll} for the actual roll pipeline. Kept
	 *  as a static for socket dispatch and preserved external callers. */
	static roll(data) {
		return executeRoll(data);
	}

	static async _onSubmit(
		_event,
		_form,
		formData,
		{ narrator = false, checked = false } = {},
	) {
		if (!this.isOwner || this.localOnly) return;
		// `checked`: the Narrator's Roll command already ran the gate, to send
		// its refusal back.
		if (!checked && this.rollRefusal({ narrator })) return;
		// A double press would post two cards and run post-roll bookkeeping
		// twice: two Improve marks for one invoked weakness.
		if (submitting.has(this)) return;
		submitting.add(this);
		try {
			const rollData = this.extractRollData(formData);
			// Tables that want the Narrator to have the last word on a total route
			// every player roll through the moderation card they already had as an
			// opt-in button. Same hardened path: approval reads the roll back off
			// the ChatMessage the roller authored rather than trusting a socket.
			// A roll the Narrator pressed for needs no Narrator's approval.
			if (this.requiresApproval && !narrator) {
				await this._createModerationRequest(rollData);
				this.suspendForModeration();
				ui.notifications?.info(t("LITM.Ui.roll_sent_for_approval"));
				await this.close?.({ submitted: true });
				return;
			}
			const result = await executeRoll(rollData);
			await this.close?.({ submitted: true });
			return result;
		} finally {
			submitting.delete(this);
		}
	}

	static async #onSendToNarrator(_event, _target) {
		if (!this.isOwner || this.localOnly) return;
		if (this.rollRefusal()) return;
		const formData = new foundry.applications.ux.FormDataExtended(this.element);
		const rollData = this.extractRollData(formData);
		await this._createModerationRequest(rollData);
		this.suspendForModeration();
		this.close();
	}

	/**
	 * The Narrator watching a player's roll rolls it or cancels it. The owner's
	 * client does either, so the card stays the player's and the roll ends for
	 * the whole table the way the owner's own Roll or close would end it.
	 */
	static #onNarratorCommand(_event, target) {
		return this.#narratorCommand(target.dataset.command);
	}

	async #narratorCommand(command) {
		if (!game.user.isGM || this.localOnly) return;
		// The Narrator holding the roll ends it the way the window's close does.
		if (this.isOwner) return command === "cancel" ? this.close() : undefined;
		if (!game.users.get(this.#ownerId)?.active) {
			// Nobody is there to roll it; a cancel still clears the stale call.
			if (command !== "cancel")
				return ui.notifications?.warn(t("LITM.Ui.roll_owner_away"));
			Sockets.dispatch("closeRollDialog", {
				actorId: this.actorId,
				syncSession: this.syncSession,
				cancelled: true,
			});
			await this.actor?.unsetFlag("litmv2", FLAGS.rollDialogOwner);
			// No socket echoes back here, and close() only ends an owner's roll.
			this.endSharedRoll();
			return this.close();
		}
		Sockets.dispatch("narratorRollCommand", {
			actorId: this.actorId,
			syncSession: this.syncSession,
			command,
		});
	}

	static #onMightStep(_event, target) {
		this.#setMight(this.#might + Number(target.dataset.step));
		// An open table would keep lighting picks that no longer add up to it.
		if (this.#mightPicker.open) {
			this.#alignMightPicker();
			this.render();
		}
	}

	/** The Cards caption's Secret Grace: the Narrator's, the Hero's whole tier or none. */
	static #onGraceToggle() {
		if (!game.user.isGM) return;
		this.#setSacrificeBonus(
			this.#sacrificeBonus ? 0 : secretGraceTier(this.actor) || 0,
		);
	}

	/** Anyone may open the table; only whoever sets the Might picks in it. */
	static #onToggleMightPicker() {
		this.#mightPicker.open = !this.#mightPicker.open;
		this.render();
	}

	/** One cell per column; the same cell again clears that column. */
	static #onPickMight(_event, target) {
		if (!this.canSetNarratorFields) return;
		this.#alignMightPicker();
		const { column } = target.dataset;
		const value = Number(target.dataset.value);
		const picks = this.#mightPicker.picks;
		picks[column] = picks[column] === value ? null : value;
		this.#setMight(mightFromPicks(picks));
		this.render();
	}

	/** The picks describe the Might only until ±, the Classic scale or a sync
	 * changes it; then they are dropped. */
	#alignMightPicker() {
		const picker = this.#mightPicker;
		if (mightFromPicks(picker.picks) !== this.#might) picker.picks = {};
	}

	/**
	 * Why this roll can't go ahead, or null: the one gate Roll, Send to
	 * Narrator and the Narrator's Roll command all pass, so the rules agree
	 * across them. Each refusal warns. Rolls made by calling
	 * `LitmRollDialog.roll` directly skip it, like every other dialog rule.
	 * @param {object} [options]
	 * @param {boolean} [options.narrator] The Narrator pressed Roll.
	 * @returns {"sacrificeTheme"|"sacrifice"|"unpaidSacrifice"|null}
	 */
	rollRefusal({ narrator = false } = {}) {
		// A player's client running the Narrator's Roll stays quiet: the
		// refusal goes back to the Narrator, who pressed it.
		const quiet = narrator && !game.user.isGM;
		// All themes spent first: no theme can be picked then, so "choose a
		// theme" would be the wrong advice.
		if (this.painfulSacrificeHasNoTarget({ quiet })) return "sacrifice";
		if (this.sacrificeThemeMissing({ quiet })) return "sacrificeTheme";
		if (
			this.blockedByUnpaidSacrifice({
				byNarrator: narrator || game.user.isGM,
			})
		)
			return "unpaidSacrifice";
		return null;
	}

	/**
	 * A Hero still owing a Sacrifice can't roll again until it is paid; see
	 * {@link refuseUnpaidSacrifice}. Warns and returns true when blocked.
	 * @param {object} [options]
	 * @param {boolean} [options.byNarrator]
	 * @param {boolean} [options.tellNarrator]
	 * @returns {boolean}
	 */
	blockedByUnpaidSacrifice({
		byNarrator = game.user.isGM,
		tellNarrator = true,
	} = {}) {
		return refuseUnpaidSacrifice(this.#rollingHeroes(), {
			byNarrator,
			newSacrifice: this.type === "sacrifice",
			tellNarrator,
		});
	}

	/** The Heroes this roll is for: Acting Together's participants, else the actor. */
	#rollingHeroes() {
		if (!this.isGroupRoll) return [this.actor];
		return this.#participantIds.map((id) => game.actors.get(id));
	}

	/**
	 * A Sacrifice names the theme it risks (every level: Painful and Scarring
	 * pay with it, a lessened Grave becomes Scarring), and nothing picks it for
	 * the player — a stray click on Roll must not stake a theme they never
	 * chose. Warns and returns true while none is chosen. Public, like
	 * {@link painfulSacrificeHasNoTarget}.
	 * @returns {boolean}
	 */
	sacrificeThemeMissing({ quiet = false } = {}) {
		if (!this.#awaitsSacrificeTheme()) return false;
		if (!quiet)
			ui.notifications?.warn(t("LITM.Ui.sacrifice_choose_theme_warning"));
		return true;
	}

	/** A Hero with no theme left has none to choose, and still rolls (Grave pays with a status). */
	#awaitsSacrificeTheme() {
		if (this.type !== "sacrifice") return false;
		const themes = this.#sacrificeThemeItems();
		// A chosen theme deleted since the last render counts as none chosen.
		return (
			themes.length > 0 && !themes.some((i) => i.id === this.#sacrificeThemeId)
		);
	}

	/** Roll (and Send to Narrator) wait for the Sacrifice's theme; see
	 *  {@link sacrificeThemeMissing}. Selection changes don't re-render, so
	 *  this runs by hand wherever the type, level or theme changes. */
	#syncRollButtons() {
		// Left pressable when every theme is spent, so Roll can say why.
		const waiting = this.#awaitsSacrificeTheme() && !this.#painfulAllSpent();
		for (const button of this.element?.querySelectorAll(
			"button[type='submit'], [data-action='sendToNarrator']",
		) ?? [])
			button.disabled = waiting;
	}

	/**
	 * Guard against a Painful sacrifice that can't pay its price. Painful
	 * scratches a theme's power tags, so it needs a theme with something left to
	 * scratch; when every theme is already spent the sacrifice would cost
	 * nothing. Warns and nudges the player to a higher tier instead of rolling a
	 * free Miracle. Returns true (and warns) when the roll should be blocked.
	 * Public — called from the static submit/narrator handlers, same as
	 * {@link extractRollData}.
	 * @returns {boolean}
	 */
	painfulSacrificeHasNoTarget({ quiet = false } = {}) {
		if (!this.#painfulAllSpent()) return false;
		if (!quiet)
			ui.notifications?.warn(t("LITM.Ui.sacrifice_all_spent_warning"));
		return true;
	}

	#painfulAllSpent() {
		if (this.type !== "sacrifice" || this.#sacrificeLevel !== "painful")
			return false;
		const themes = this.#sacrificeThemeItems();
		return themes.length > 0 && !hasPainfulSacrificeTarget(themes);
	}

	static #onSetSacrificeLevel(_event, target) {
		if (!this.isOwner) return;
		const level = target?.dataset?.level;
		if (!level || level === this.#sacrificeLevel) return;
		this.#sacrificeLevel = level;
		this.#applySacrificeLevelToDom(level);
		this.#toggleSacrificeSubfields(this.#sacrificeLevel);
		this.#dispatchUpdate();
	}

	/** Reflect the active sacrifice level in the rendered grid: highlight the
	 *  level chip, mark the theme grid (.painful-mode disables spent cards via
	 *  CSS), and clear the selection off a now-invalid spent theme. Level
	 *  changes don't re-render, so this runs by hand; shared by the click and
	 *  keyboard level handlers. */
	#applySacrificeLevelToDom(level) {
		const root = this.element;
		if (!root) return;
		for (const label of root.querySelectorAll(
			"[data-action='setSacrificeLevel']",
		)) {
			label.classList.toggle("is-active", label.dataset.level === level);
		}
		for (const terms of root.querySelectorAll(".litm--sacrifice-terms"))
			terms.classList.toggle("hidden", terms.dataset.level !== level);
		const isPainful = level === "painful";
		const grid = root.querySelector(".litm--sacrifice-theme-grid");
		grid?.classList.toggle("painful-mode", isPainful);
		const cards = [
			...root.querySelectorAll("[data-action='selectSacrificeTheme']"),
		];
		const storyOk = storyThemeMaySacrifice(level);
		for (const card of cards)
			if (card.dataset.storyTheme) card.classList.toggle("hidden", !storyOk);
		const selected = cards.find(
			(c) => c.dataset.themeId === this.#sacrificeThemeId,
		);
		// A spent theme can't pay a Painful price, nor a story theme a higher
		// one: unselect it rather than choosing another theme for the player.
		if (
			(isPainful && selected?.dataset.spent === "true") ||
			(!storyOk && selected?.dataset.storyTheme)
		)
			this.#applySacrificeThemeSelection(null);
	}

	static #onSelectSacrificeTheme(_event, target) {
		if (!this.isOwner) return;
		const themeId = target?.dataset?.themeId;
		if (!themeId || themeId === this.#sacrificeThemeId) return;
		// A spent theme is not a valid Painful target — nothing left to scratch.
		if (this.#sacrificeLevel === "painful" && target.dataset.spent === "true")
			return;
		if (
			target.dataset.storyTheme &&
			!storyThemeMaySacrifice(this.#sacrificeLevel)
		)
			return;
		this.#applySacrificeThemeSelection(themeId);
		this.#dispatchUpdate();
	}

	/** Set the sacrifice theme (the private field is the source of truth, same
	 *  principle as #selectionMap) and reflect it in the rendered card grid.
	 *  Shared by the click handler and the level switch (which may need to clear
	 *  selection off a spent theme). */
	#applySacrificeThemeSelection(themeId) {
		this.#sacrificeThemeId = themeId;
		const root = this.element;
		if (!root) return;
		this.#syncRollButtons();
		for (const card of root.querySelectorAll(
			"[data-action='selectSacrificeTheme']",
		)) {
			const isSelected = card.dataset.themeId === themeId;
			card.classList.toggle("is-selected", isSelected);
			card.setAttribute("aria-checked", isSelected ? "true" : "false");
		}
	}

	static async #onSpendHalf(_event, _target) {
		const power = this.totalPower;
		if (power < 1) {
			ui.notifications?.warn(t("LITM.Ui.camping_spend_half_no_power"));
			return;
		}
		const half = Math.ceil(power / 2);
		const actor = this.actor;
		if (!actor) return;
		// Like the roll, a player's half goes past the Narrator first; the
		// approval opens the spend on this client (`executeRoll`).
		if (this.requiresApproval) {
			if (this.rollRefusal()) return;
			// As `_onSubmit`: a double press would send two requests.
			if (submitting.has(this)) return;
			submitting.add(this);
			try {
				await this._createModerationRequest({
					...this.extractRollData(),
					spendHalf: true,
				});
				this.suspendForModeration();
				ui.notifications?.info(t("LITM.Ui.roll_sent_for_approval"));
				await this.close({ submitted: true });
			} finally {
				submitting.delete(this);
			}
			return;
		}
		const period = this.#campPeriod;
		// The camp action is spent; the next ordinary roll must not reopen in
		// camp mode or keep the sojourn bonus.
		this.reset();
		await this.close({ submitted: true });
		const { markCampActionDone } = await import("../camping/camping-scene.js");
		markCampActionDone(actor.id, period);
		const { SpendPowerApp } = await import("../spend-power.js");
		new SpendPowerApp({
			actorId: actor.id,
			power: half,
			campAction: true,
			campPeriod: period,
		}).render(true);
	}

	/** Open the linked action's read-only embed card in a popout — the action
	 *  sheet is an editor, not a reference view. */
	static async #onViewActionCard() {
		const doc = this.actionDoc;
		if (!doc) return;
		new LitmEmbedPopout({
			document: doc,
			render: renderAction,
		}).render(true);
	}

	/** Detach the linked action from this dialog without rolling. Lets the
	 *  player back out of an action they opened by mistake, or downgrade to a
	 *  plain roll without closing the window and losing their tag selections. */
	static #onClearAction() {
		if (!this.actionUuid) return;
		this.setAction(null);
		this.rollName = "";
	}

	/**
	 * Click on a tag's label cycles the embedded super-checkbox; shift-click
	 * jumps straight to (or out of) the "scratched" state when the tag allows
	 * it. The early return covers re-entry: the programmatic checkbox.click()
	 * below bubbles a fresh click event back through the same data-action.
	 */
	static #onToggleRollTag(event, target) {
		if (event.target.tagName === "LITM-SUPER-CHECKBOX") return;
		event.preventDefault();
		const checkbox = target.querySelector("litm-super-checkbox");
		if (!checkbox) return;

		if (event.shiftKey && !checkbox.disabled) {
			const canScratch = checkbox.getAttribute("states")?.includes("scratched");
			if (canScratch) {
				const burning = checkbox.value !== "scratched";
				// Burn cap (p.158): an explicit shift-to-burn is refused outright
				// when another tag is already burned, leaving this tag untouched.
				// (The natural cycle skips past instead — see `_onTagChange`.)
				if (burning && findBurnedSelection(this.#selectionMap, checkbox.name)) {
					ui.notifications?.warn(t("LITM.Ui.burn_cap_warning"));
					return;
				}
				checkbox.value = burning ? "scratched" : "";
				// Bubble so the delegated `_onTagChange` registers the selection
				// (and applies the non-owner permission gate) — a non-bubbling
				// event would set only the visual and never reach the handler.
				checkbox.dispatchEvent(new Event("change", { bubbles: true }));
				return;
			}
		}
		checkbox.click();
	}

	/**
	 * The roll to execute, read from the dialog's own state rather than from
	 * the form.
	 *
	 * `FormDataExtended` skips `:disabled` controls, and this dialog
	 * deliberately disables the Might and the move for a roller on a called
	 * roll — so reading them off the form would silently drop exactly the
	 * values the Narrator had just set: the dialog would show Power 3 and the
	 * card roll 0. The same trapdoor swallows `modifier` and `title`, which
	 * have no form control at all, so a sojourn bonus never reached the dice.
	 *
	 * The private fields are the single source of truth — the same principle
	 * `#selectionMap` and the sacrifice fields already follow — and they are
	 * kept current by the change handlers and by `receiveUpdate`. Nothing that
	 * contributes to Power is read from the DOM, which is what makes "the
	 * dialog total equals the chat-card total" hold by construction.
	 */
	extractRollData(_formData) {
		// Sacrifice hides the type radio bar entirely, so the dialog's tracked
		// type is the only self-describing answer in that mode.
		const type = this.type || "quick";
		const tags = this.#buildTagsFromMap();
		const isSacrifice = type === "sacrifice";
		return {
			actorId: this.actorId,
			syncSession: this.syncSession,
			type,
			// A Sacrifice adds no Power (p.159): tags picked before the switch
			// are neither invoked, burned nor used up.
			tags: isSacrifice ? [] : tags,
			title: this.rollName,
			speaker: this.speaker,
			// Mirrors the `totalPower` getter, which is what the dialog displays.
			modifier: this.#modifier + this.#sojournBonus,
			might: this.#might,
			tradePower: this.#tradePower,
			sacrificeLevel: isSacrifice ? this.#sacrificeLevel : undefined,
			sacrificeBonus: isSacrifice ? this.#sacrificeBonus : 0,
			// Only a theme this level may stake: a story theme picked under
			// Painful does not ride along when the level is raised.
			sacrificeThemeId: isSacrifice
				? this.#sacrificeThemeItems().some(
						(i) => i.id === this.#sacrificeThemeId,
					)
					? this.#sacrificeThemeId
					: null
				: undefined,
			sacrificeStatusName:
				isSacrifice && this.#sacrificeLevel === "grave"
					? this.#sacrificeStatusName
					: undefined,
			// Kept while the switch is on, so turning it off brings the Action back.
			actionUuid: isSacrifice ? null : this.#actionUuid,
			mitigation: type === "mitigate" ? this.#mitigation : null,
			// Acting Together: the outcome lands on the whole group (p.157), so
			// the card carries who was in it and the GM's apply flow offers them
			// as targets. Applying to each of them is still a decision, not an
			// automatic fan-out.
			participantIds: this.isGroupRoll ? [...this.#participantIds] : [],
			// Marks the camp's slot done once the roll lands (camping-scene.js).
			campPeriod: type === "campAction" ? this.#campPeriod : null,
		};
	}

	get title() {
		const base = game.i18n.localize("LITM.Ui.roll_title");
		const name = this.actor?.name;
		return name ? `${name} — ${base}` : base;
	}

	/**
	 * @typedef {object} SelectionEntry
	 * @property {string} state - "positive"|"negative"|"scratched"|""
	 * @property {string|null} contributorId - user ID who selected this tag
	 * @property {ActiveEffect|null} effect - resolved AE reference (null until resolved)
	 * @property {string|null} effectUuid - AE UUID for cross-client resolution
	 * @property {string|null} [contributorActorId] - actor ID of the contributing character
	 * @property {string|null} [contributorActorName] - display name of the contributing character
	 * @property {string|null} [contributorActorImg] - image of the contributing character
	 */

	/** @type {Map<string, SelectionEntry>} */
	#selectionMap = new Map();

	#modifier = 0;
	#might = 0;
	/** The number the Narrator tells a Sacrifice to add (p.159); no Power is. */
	#sacrificeBonus = 0;
	/** The move a Sacrifice replaced, to go back to. Part of the synced roll
	 *  state, so the owner's saved draft and a Narrator's reseat answer both
	 *  carry it; a roll rebuilt from the call alone goes back to Quick. */
	#moveBeforeSacrifice = null;
	#tradePower = 0;
	#sacrificeLevel = "painful";
	#sacrificeThemeId = null;
	#sacrificeStatusName = "";
	#ownerId = null;
	#localOnly = false;
	// The look this window opened with. Picked on each open, not at
	// construction: the sheet keeps one dialog for every roll, so a look frozen
	// in its options would ignore the setting until a reload.
	#lookClass = null;
	// The Cards Might picker's own state: open or not, the cell picked in each
	// column, and which side that Might is on. Local to this window; only the
	// Might it adds up to is shared.
	#mightPicker = { open: false, picks: {} };
	#preserveAuthorityOnClose = false;
	#cachedTotalPower = null;
	#actionUuid = null;
	#actionDoc = null;
	#sojournBonus = 0;
	/** The camp period (0-2) a camp action is for; null on any other roll. */
	#campPeriod = null;
	#mitigation = null;
	/**
	 * The Narrator's stamp on this roll. Set when the Narrator opens a shared
	 * roll and nulled by {@link reset}. Its presence — not the GM's mere
	 * presence in the room — is what moves the move type and the Might out of
	 * the roller's reach (see `roll-authority.js`).
	 * @type {{narratorUserId: string, narratorName: string}|null}
	 */
	#narratorCall = null;
	/**
	 * Heroes taking part in an Acting Together roll (Core Book p.157). Empty
	 * on every ordinary roll.
	 * @type {string[]}
	 */
	#participantIds = [];
	#sync;
	#syncActive = true;
	#endedSyncSessions = new Set();
	/** Bumped by every applied sync; compared against the last render's. */
	#syncVersion = 0;
	#renderedSyncVersion = 0;

	constructor(options = {}) {
		if (options.actorId)
			options.id ??= options.localOnly
				? `litm-roll-preview-${foundry.utils.randomID()}`
				: `litm-roll-dialog-${options.actorId}`;
		super(options);

		this.#modifier = options.modifier || 0;
		this.#might = Number(options.might) || 0;
		this.#tradePower = options.tradePower || 0;
		this.#sacrificeLevel = options.sacrificeLevel || "painful";
		this.#sacrificeThemeId = options.sacrificeThemeId || null;
		this.#sacrificeStatusName = options.sacrificeStatusName || "";
		this.#ownerId = options.ownerId || null;
		this.#localOnly = options.localOnly === true;
		this.#actionUuid = options.actionUuid || null;

		this.actorId = options.actorId;
		this.speaker =
			options.speaker ||
			foundry.documents.ChatMessage.getSpeaker({ actor: this.actor });
		this.rollName = options.title || "";
		this.type = options.type || "quick";
		this.#sync = new RollSync(this.#syncState(), foundry.utils.randomID());
	}

	/**
	 * Resolve the linked action document if not already cached. Async-safe;
	 * supports compendium UUIDs that aren't preloaded.
	 * @returns {Promise<Item|null>}
	 */
	async #resolveAction() {
		if (!this.#actionUuid) {
			this.#actionDoc = null;
			return null;
		}
		if (this.#actionDoc?.uuid === this.#actionUuid) return this.#actionDoc;
		const uuid = this.#actionUuid;
		const action = await foundry.utils.fromUuid(uuid);
		// An earlier compendium lookup may finish after Clear or replacement.
		if (uuid !== this.#actionUuid) return this.#actionDoc;
		this.#actionDoc = action;
		if (this.#actionDoc?.name && !this.rollName) {
			this.rollName = this.#actionDoc.name;
			this.#dispatchUpdate();
		}
		return this.#actionDoc;
	}

	get actionUuid() {
		return this.#actionUuid;
	}

	get actionDoc() {
		return this.#actionDoc;
	}

	setAction(uuid) {
		this.#actionUuid = uuid || null;
		this.#actionDoc = null;
		// Action rolls and sacrifice are mutually exclusive — rolling an
		// action while the dialog is parked in sacrifice mode must drop
		// sacrifice, mirroring the Roll button's behaviour in hero-sheet.
		if (this.#actionUuid && this.type === "sacrifice") {
			// A called roll goes back to the Narrator's move; the roller's own
			// roll to Quick, as before (an Action is not a Reaction).
			this.type = isNarratorControlled(this.#narratorCall)
				? this.#calledMove()
				: "quick";
			this.#moveBeforeSacrifice = null;
			this.#endReaction();
			// As `setType`: Secret Grace never outlives the Sacrifice.
			this.#sacrificeBonus = 0;
			this.updatePresence(true).catch(console.error);
		}
		this.rollName = "";
		this.#dispatchUpdate();
		if (this.rendered) this.render();
	}

	/**
	 * Attach (or clear) the consequence being reacted to. Drives the mitigate
	 * dialog banner and is persisted on the resulting roll so the Spend Power
	 * menu can pre-target the inflicted status/tag. Net-new dialog state.
	 */
	setMitigation(context) {
		this.#endReaction();
		this.#mitigation = context || null;
		this.#dropUsedPicks();
		if (this.rendered) this.render();
	}

	/**
	 * Forget the Reaction: what it reacts to, the action's tags, and which of
	 * them the roller confirmed. Every way this client leaves a Reaction goes
	 * through here, so the next one never marks another action's tags.
	 */
	#endReaction() {
		this.#mitigation = null;
		this.#confirmedReuse.clear();
		this.#dismissReuseQuestions();
	}

	/**
	 * Tags the action invoked don't ride into its Reaction on an earlier pick;
	 * picked again, they ask (p.162). The Narrator's invocations are theirs.
	 */
	#dropUsedPicks() {
		let dropped = false;
		for (const id of this.#usedInActionIds) {
			const sel = this.getSelection(id);
			if (!sel.state || sel.narrator || !this.#canModifyTag(sel, id)) continue;
			this.setSelection(id, "");
			dropped = true;
		}
		if (dropped) this.#dispatchUpdate();
	}

	/** Reaction tags the roller already confirmed reusing (this client only). */
	#confirmedReuse = new Set();

	/**
	 * Open reuse questions by tag uuid; a second click waits for the first.
	 * An answer counts only while its question is still in here.
	 * @type {Map<string, {app: object|null}>}
	 */
	#reuseQuestions = new Map();

	/** Tag uuids the action invoked; marked in its Reaction (p.162). */
	get #usedInActionIds() {
		return new Set(
			this.type === "mitigate" ? (this.#mitigation?.usedTagIds ?? []) : [],
		);
	}

	/**
	 * Selecting a tag the action already invoked ("double dip", p.162) asks
	 * first. True when this selection must be confirmed; asked once per tag
	 * per Reaction.
	 */
	#needsReuseConfirm(id, value) {
		return (
			!!value &&
			!this.getSelection(id).state &&
			!this.#confirmedReuse.has(id) &&
			this.#usedInActionIds.has(id)
		);
	}

	async #confirmReuse(id) {
		if (this.#reuseQuestions.has(id)) return false;
		const question = { app: null };
		const isOpen = () => this.#reuseQuestions.get(id) === question;
		this.#reuseQuestions.set(id, question);
		let ok = false;
		try {
			ok = await this.#askReuse(id, (app) => {
				question.app = app;
				// Dismissed before it was on screen.
				if (!isOpen()) app.close();
			});
		} finally {
			// The Reaction may have been rolled, closed or left while asking.
			if (isOpen()) this.#reuseQuestions.delete(id);
			else ok = false;
		}
		if (!ok || this.type !== "mitigate") return false;
		this.#confirmedReuse.add(id);
		return true;
	}

	#askReuse(id, onShown) {
		return foundry.applications.api.DialogV2.confirm({
			window: { title: t("LITM.Ui.reaction_double_dip_title") },
			content: `<p>${game.i18n.format("LITM.Ui.reaction_double_dip_content", {
				name: foundry.utils.escapeHTML(
					foundry.utils.fromUuidSync(id, { strict: false })?.name ?? "",
				),
			})}</p>`,
			no: { default: true },
			rejectClose: false,
			render: (_event, app) => onShown(app),
		});
	}

	/** Close the open reuse questions; an OK already on its way picks nothing. */
	#dismissReuseQuestions() {
		const questions = [...this.#reuseQuestions.values()];
		this.#reuseQuestions.clear();
		for (const { app } of questions) app?.close();
	}

	/** @returns {{narratorUserId: string, narratorName: string}|null} */
	get narratorCall() {
		return this.#narratorCall;
	}

	/** @returns {string[]} Heroes taking part in an Acting Together roll. */
	get participantIds() {
		return [...this.#participantIds];
	}

	/**
	 * An Acting Together roll (Core Book p.157) rides the Fellowship actor —
	 * one roll for the whole group, so the Fellowship is the thing that rolls.
	 * Where there is no Fellowship, Acting Together is simply not a thing.
	 * @returns {boolean}
	 */
	get isGroupRoll() {
		const fellowshipId = game.litmv2?.fellowship?.id;
		return !!fellowshipId && this.actorId === fellowshipId;
	}

	/**
	 * Whether this client may set the move type and the Might — the Narrator's
	 * half of a called roll. Narrator invocations already outrank dialog
	 * ownership for tags (`#canModifyTag`); this is the same rule for the other
	 * two things the Narrator judges.
	 * @returns {boolean}
	 */
	get canSetNarratorFields() {
		return canEditNarratorFields({
			isGM: game.user.isGM,
			isOwner: this.isOwner,
			narratorControlled: isNarratorControlled(this.#narratorCall),
		});
	}

	/**
	 * Whether this client may turn the roll into a Sacrifice, or back: the
	 * roller's switch on a Quick outcome, never a move the Narrator calls.
	 * @returns {boolean}
	 */
	get canProposeSacrifice() {
		return canToggleSacrifice({
			isOwner: this.isOwner && !this.localOnly,
			type: this.type,
			isGroupRoll: this.isGroupRoll,
		});
	}

	/** The Narrator's window on the Hero's Secret Grace (Vol. II p.78). */
	static #onOpenSecretGrace() {
		game.litmv2.SecretGraceApp?.open(this.actor);
	}

	/**
	 * Whether this client may pick `type` on the move bar. The move is the
	 * Narrator's half, but for Sacrifice, which is the roller's: on a called
	 * roll it is Sacrifice or the move the Narrator called, and nothing else.
	 * @param {string} type
	 * @returns {boolean}
	 */
	#canPickType(type) {
		// A camp action is its own roll: no other move is offered from it.
		if (this.type === "campAction") return type === "campAction";
		if (type === "sacrifice") return this.canProposeSacrifice;
		if (this.canSetNarratorFields) return true;
		return this.canProposeSacrifice && type === this.#calledMove();
	}

	/** The move this roll is, or was before the roller made it a Sacrifice. */
	#calledMove() {
		return this.type === "sacrifice"
			? (this.#moveBeforeSacrifice ?? "quick")
			: this.type;
	}

	/**
	 * Whether pressing Roll asks the Narrator rather than rolling.
	 * @returns {boolean}
	 */
	get requiresApproval() {
		return requiresRollApproval({
			isGM: game.user.isGM,
			requireApproval: LitmSettings.requireRollApproval,
			isGroupRoll: this.isGroupRoll,
			type: this.type,
		});
	}

	/**
	 * Adopt a shared roll the Narrator opened.
	 *
	 * This is the whole of the Narrator's Call now: not a configured roll
	 * shipped to a player, but one roll object opened on both screens at once.
	 * The Narrator sets the move, the Might and the tags they invoke *inside*
	 * it; the roller sets theirs. All this does is establish the shared object
	 * — who owns it, what it is about, and that a Narrator called it.
	 *
	 * A fresh call is a fresh roll: selections are cleared, because the
	 * previous roll's invocations were judged against a different situation and
	 * carrying them silently would be a Power error nobody sees. That is also
	 * what makes "changing participants mid-roll resets the dialog" true.
	 *
	 * @param {object} call
	 * @param {string} [call.ownerId]       Who finishes the roll.
	 * @param {string} [call.type]          quick | tracked | mitigate
	 * @param {string} [call.title]         What the roll is for.
	 * @param {string|null} [call.actionUuid]
	 * @param {string[]} [call.participantIds]  Acting Together only.
	 * @param {string} [call.narratorUserId]
	 * @param {string} [call.narratorName]
	 * @param {string|null} [call.syncSession]
	 */
	configureSharedRoll({
		ownerId = null,
		type = "quick",
		title = "",
		actionUuid = null,
		participantIds = [],
		narratorUserId = null,
		narratorName = "",
		syncSession = null,
	} = {}) {
		this.#cachedTotalPower = null;
		if (ownerId) this.ownerId = ownerId;
		// A call never starts as a Sacrifice: that price is the player's to
		// elect (p.159), with the switch in Modifiers, never the
		// Narrator's to demand.
		this.type = !type || type === "sacrifice" ? "quick" : type;
		this.#sacrificeThemeId = null;
		this.#sacrificeStatusName = "";
		this.#endReaction();
		this.rollName = title || "";
		this.#actionUuid = actionUuid || null;
		this.#actionDoc = null;
		this.#might = 0;
		this.#sacrificeBonus = 0;
		this.#mightPicker = { open: false, picks: {} };
		this.#modifier = 0;
		this.#tradePower = 0;
		this.#sojournBonus = 0;
		this.#campPeriod = null;
		this.#participantIds = [...participantIds];
		this.#selectionMap.clear();
		this.#narratorCall = { narratorUserId, narratorName };
		this.#syncActive = true;
		this.#sync = new RollSync(
			this.#syncState(),
			foundry.utils.randomID(),
			syncSession,
		);
		// The GM viewer's per-actor tab set changes with the participants, so a
		// remembered tab id can name a tab that no longer exists. Drop it and
		// let `buildGmViewerContext` re-seed.
		delete this.tabGroups["gm-viewer"];
		if (this.rendered) this.render();
	}

	setType(type) {
		if (!type) return;
		// The move on a called roll is the Narrator's. The same gate the radio
		// bar and `#handleTypeChange` apply belongs here too: callers reach this
		// setter directly, which would otherwise let a roller silently change
		// the Narrator's move on the shared object they are both looking at.
		//
		// Reactions are the exception. A Consequence landing mid-call is not the
		// player overriding the Narrator's judgement, it is a different roll they
		// are entitled to make (p.147) — and it arrives through this same setter
		// from the chat card, so refusing it would make reacting impossible
		// while a call is open.
		// So is a Sacrifice: the roller elects it (p.159), on a called roll
		// too, and may go back to the called move — see {@link #canPickType}.
		if (type !== "mitigate" && !this.#canPickType(type)) {
			// Nobody changes a camp action's move, the Narrator included.
			ui.notifications?.info(
				t(
					this.type === "campAction"
						? "LITM.Ui.roll_camp_action_locked"
						: "LITM.Ui.roll_move_is_narrators",
				),
			);
			return;
		}
		// Mitigation context only makes sense for a reaction; drop it when the
		// player switches away so no stale "Reacting to…" banner survives.
		// A Sacrifice set aside for now keeps it, to go back to.
		if (type === "sacrifice") this.#dismissReuseQuestions();
		else if (type !== "mitigate") this.#endReaction();
		// Likewise the sojourn bonus belongs to a camp action only.
		if (type !== "campAction") {
			this.#sojournBonus = 0;
			this.#campPeriod = null;
		}
		// Secret Grace always starts at 0, entering or leaving a Sacrifice: a
		// value filled in from the Hero's record would show the player it
		// exists (Vol. II p.78 — never say where the number comes from).
		if (type !== this.type) this.#sacrificeBonus = 0;
		if (type === "sacrifice" && this.type !== "sacrifice")
			this.#moveBeforeSacrifice = this.type;
		this.type = type;
		// Re-render rather than poke the DOM: the move is named in three places
		// that all read `type` out of the render context — the segmented bar,
		// the "Narrator calls for a … roll" banner, and the mitigation banner.
		// `_onRender` reapplies the sacrifice and Trade Power toggles from
		// `this.type`, so the rendered state is the whole state.
		if (this.rendered) this.render();
		// Refresh presence so peers can react to the new type — e.g. the
		// sacrifice banner fires off the flag transition to "sacrifice".
		this.updatePresence(true).catch(console.error);
		// And tell the table. A shared roll is one object several people are
		// looking at; a move only this client knows about is how the Narrator
		// ends up calling for one roll while the roller reads another.
		this.#dispatchUpdate();
	}

	/**
	 * Configure this dialog for a camp action. Sets type="campAction" so the
	 * template exposes the no-roll "Spend half" submit option, and adds a
	 * sojourn bonus into the power computation (0 for camp; 1/2/3 for sojourn
	 * by duration). Callers (the camping wizard) compute the bonus and pass it.
	 */
	setCampAction({ sojournBonus = 0, period = null } = {}) {
		this.#sojournBonus = Math.max(0, Number(sojournBonus) || 0);
		this.#campPeriod = Number.isInteger(period) ? period : null;
		this.#cachedTotalPower = null;
		this.#endReaction();
		this.type = "campAction";
		if (this.rendered) this.render();
		// Viewers' Power totals include the bonus too.
		this.#dispatchUpdate();
	}

	/** Turn a camp action back into an ordinary Quick roll. */
	#leaveCampAction() {
		if (this.type !== "campAction") return;
		this.type = "quick";
		this.#sojournBonus = 0;
		this.#campPeriod = null;
		this.#cachedTotalPower = null;
	}

	/**
	 * Leave a camp action for an ordinary roll, keeping its tags, and tell
	 * the table (the hero sheet's Roll button).
	 */
	leaveCampAction() {
		if (this.type !== "campAction") return;
		this.#leaveCampAction();
		if (this.rendered) this.render();
		this.#dispatchUpdate();
	}

	get ownerId() {
		return this.#ownerId;
	}

	set ownerId(value) {
		const becomingOwner = value === game.user.id && value !== this.#ownerId;
		const losingSeat = this.#ownerId === game.user.id && value !== game.user.id;
		this.#ownerId = value;
		// A viewer only follows snapshots from its own session. Stepping down
		// from a seat keeps the session this client published as owner, which
		// would reject every snapshot from the new owner; start unbound so the
		// first one names the session.
		if (losingSeat && this.#sync)
			this.#sync = new RollSync(this.#syncState(), foundry.utils.randomID());
		// Sheet tag clicks can precede the ownership claim in renderRollDialog.
		// Promote that local draft, including its first selection, rather than
		// publishing the empty canonical state from before the click.
		// Keep the session: a seat assigned by the Narrator arrives with the
		// call's session already activated, and dropping it here made every
		// Narrator edit to that roll look like it belonged to another one.
		// Keep the revision for the same reason: a player taking over a roll the
		// table already follows restarted at 0, and every viewer dropped its
		// snapshots as older than the last one they had seen.
		if (becomingOwner && this.#sync)
			this.#sync = new RollSync(
				this.#syncState(),
				foundry.utils.randomID(),
				this.#sync.session,
				this.#sync.revision,
			);
	}

	/**
	 * The seat of a roll this client was watching, or holding, passed to someone
	 * else (a player took over a roll the GM had open). Follow the new owner:
	 * snapshots are only accepted from the owner a dialog knows about, so a
	 * viewer that kept the old one rejected everything the new owner published.
	 *
	 * A viewer also starts unbound, the way the setter leaves an owner that steps
	 * down: it follows its own session only, and the new owner's snapshot names
	 * its own. Edits still pending were addressed to the old owner, who no longer
	 * takes them. Not done in the setter, which also runs right after
	 * `activateSync(session)` on a late join and must keep that session.
	 *
	 * @param {string} ownerId The user who now holds the seat.
	 * @returns {boolean} Whether this dialog changed owner and wants the new
	 *   owner's draft.
	 */
	followSeat(ownerId) {
		// A dialog nobody claimed has not joined the roll; the sheet sets its
		// owner when it opens. The new owner's own client claims through the
		// setter, never through here.
		if (this.localOnly || !this.#ownerId) return false;
		if (!ownerId || ownerId === this.#ownerId || ownerId === game.user.id)
			return false;
		const wasOwner = this.isOwner;
		this.ownerId = ownerId;
		if (!wasOwner)
			this.#sync = new RollSync(this.#syncState(), foundry.utils.randomID());
		return true;
	}

	get isOwner() {
		return this.#ownerId === game.user.id;
	}

	/** A tutorial preview: never advertises, synchronizes, or executes a roll. */
	get localOnly() {
		return this.#localOnly;
	}

	get actor() {
		return game.actors.get(this.actorId);
	}

	/** @returns {SelectionEntry} */
	getSelection(effectId) {
		return (
			this.#selectionMap.get(effectId) ?? {
				state: "",
				contributorId: null,
				effect: null,
				effectUuid: null,
			}
		);
	}

	setSelection(
		effectId,
		state,
		contributorId = null,
		{ effect = null, effectUuid = null, narrator, ...contributorMeta } = {},
	) {
		this.#cachedTotalPower = null;
		if (!state) {
			this.#selectionMap.delete(effectId);
		} else {
			const existing = this.#selectionMap.get(effectId);
			const entry = {
				state,
				contributorId,
				// Sticky: a Narrator invocation stays a Narrator invocation
				// while it is selected, even when the GM cycles it to another
				// polarity. Clearing it (state "") deletes the entry entirely,
				// which is the way to un-invoke.
				narrator: narrator ?? existing?.narrator ?? false,
				effect: effect ?? existing?.effect ?? null,
				effectUuid: effectUuid ?? effect?.uuid ?? existing?.effectUuid ?? null,
				// Whose tag this is, resolved from the effect rather than from
				// who clicked it: the GM owns an Acting Together roll, so
				// contributor metadata (which only non-owners register) would be
				// blind to exactly the selections the GM makes.
				tagActorId:
					existing?.tagActorId ?? resolveTagActorId(effect?.uuid ?? effectId),
				...(Object.keys(contributorMeta).length
					? contributorMeta
					: {
							contributorActorId: existing?.contributorActorId ?? null,
							contributorActorName: existing?.contributorActorName ?? null,
							contributorActorImg: existing?.contributorActorImg ?? null,
						}),
			};
			entry.helper = this.#isHelpTag(entry.tagActorId, effectId);
			this.#selectionMap.set(effectId, entry);
		}
	}

	clearSelections() {
		this.#cachedTotalPower = null;
		this.#selectionMap.clear();
	}

	get selections() {
		return this.#selectionMap;
	}

	/** Scene-tag data reads go through the store — no rendered app required. */
	get #storyTagSidebar() {
		return StoryTagsStore;
	}

	/** @deprecated Public alias kept for modules; prefer StoryTagsStore. */
	get storyTagSidebar() {
		return getStoryTagSidebar() ?? {};
	}

	get statuses() {
		return buildSceneStatusItems((uuid) => this.getSelection(uuid));
	}

	get tags() {
		if (!this.actor) return [];
		return buildSceneStoryTagItems((uuid) => this.getSelection(uuid));
	}

	get gmTags() {
		if (!game.user.isGM) return [];

		const { actors } = this.#storyTagSidebar;
		if (!actors) return [];
		const fellowshipUuid = game.litmv2?.fellowship?.uuid;
		const tags = actors
			.filter(
				(actor) => actor.id !== this.actor.uuid && actor.id !== fellowshipUuid,
			)
			.flatMap((actor) =>
				actor.tags.map((tag) => ({
					...tag,
					actorName: actor.name,
					actorImg: actor.img,
					actorType: actor.type,
				})),
			);
		return tags.map((tag) => {
			const sel = this.getSelection(tag.uuid);
			return {
				...tag,
				state: sel.state || "",
				contributorId: sel.contributorId || null,
				narrator: sel.narrator,
			};
		});
	}

	get totalPower() {
		if (this.#cachedTotalPower != null) return this.#cachedTotalPower;
		const tags = this.#buildTagsFromMap();
		const filtered = LitmRoll.filterTags(tags);
		const { totalPower } = LitmRoll.calculatePower({
			...filtered,
			modifier: this.#modifier + this.#sojournBonus,
			might: this.#might,
		});
		this.#cachedTotalPower = totalPower;
		return totalPower;
	}

	/**
	 * Mark each tab with the Power its selected tags add, so the roller can see
	 * where the total comes from without switching tabs. A tag listed on two
	 * tabs counts for the first. Tabs with nothing counted get no figure.
	 * @param {{tab: object, groups: {tags: object[]}[]}[]} tabs
	 */
	#labelTabPower(tabs) {
		this.#tabOfTag = new Map();
		for (const { tab, groups } of tabs)
			for (const group of groups)
				for (const tag of group.tags ?? [])
					if (tag.uuid && !this.#tabOfTag.has(tag.uuid))
						this.#tabOfTag.set(tag.uuid, tab.id);
		const powers = this.#tabPowers();
		for (const { tab } of tabs) tab.power = powers[tab.id] ?? "";
	}

	/** @type {Map<string, string>} Tag uuid → tab id, from the last render. */
	#tabOfTag = new Map();

	/** Signed Power per tab id, for tabs with a counted tag. */
	#tabPowers() {
		const bySource = LitmRoll.powerBySource(this.#buildTagsFromMap(), (tag) =>
			this.#tabOfTag.get(tag.uuid),
		);
		return Object.fromEntries(
			Object.entries(bySource).map(([id, p]) => [id, p > 0 ? `+${p}` : `${p}`]),
		);
	}

	/**
	 * Resolve an ActiveEffect by ID, searching the rolling actor, fellowship, and contributor actors.
	 * Caches the result on the selection entry for subsequent calls.
	 * @param {string} effectId
	 * @param {SelectionEntry} entry
	 * @returns {ActiveEffect|null}
	 */
	#resolveEffect(effectId, entry) {
		if (entry.effect) return entry.effect;
		const effect = foundry.utils.fromUuidSync(effectId);
		if (effect) {
			entry.effect = effect;
			return effect;
		}
		return null;
	}

	/**
	 * Build the tag array for a roll from the selection map.
	 * Each tag includes the full AE metadata (uuid, system, type).
	 * All tags (character effects and scene compendium effects) are resolved via fromUuidSync.
	 * @returns {object[]}
	 */
	#buildTagsFromMap() {
		const result = [];
		for (const [effectId, sel] of this.#selectionMap) {
			if (!sel.state) continue;
			const effect = this.#resolveEffect(effectId, sel);
			if (!effect) continue;
			result.push({
				_id: effect._id,
				id: effect.id,
				uuid: effect.uuid,
				name: effect.name,
				type: effect.type,
				system: effect.system,
				// Getters on the data model (fellowship and relationship tags are
				// always single-use) don't survive the moderation card's flags;
				// plain fields do, so approved rolls still consume them.
				isSingleUse: !!effect.system?.isSingleUse,
				canBurn: effect.system?.canBurn,
				state: sel.state,
				value:
					effect.type === "status_tag"
						? (effect.system?.currentTier ?? 0)
						: undefined,
			});
		}
		return result;
	}

	#buildTagGroups({ isOwner, isGMViewer }) {
		const tagTypeOrder = EFFECT_TAG_ORDER;

		// Tag IDs the current action suggests as helpful / hindering, used to
		// decorate matching tag rows with a highlight in the dialog.
		const action = this.#actionDoc;
		const positiveSuggestedIds = new Set(
			(action?.system.power?.positiveTags ?? [])
				.map((e) => e.tagId)
				.filter(Boolean),
		);
		const negativeSuggestedIds = new Set(
			(action?.system.power?.negativeTags ?? [])
				.map((e) => e.tagId)
				.filter(Boolean),
		);

		// Acting Together: a participant may move their own Hero's tags and the
		// Fellowship's, and no one else's. The GM owns the roll and is
		// unrestricted.
		const actable = isOwner ? null : actableActorIds(this);

		const decorateTag = makeTagDecorator({
			isOwner,
			positiveSuggestedIds,
			negativeSuggestedIds,
			usedInActionIds: this.#usedInActionIds,
			actableActorIds: actable,
		});

		const gmTagsFlat = sortByTypeThenName(
			this.gmTags.map(decorateTag),
			tagTypeOrder,
		);
		const gmTagGroupMap = new Map();
		for (const tag of gmTagsFlat) {
			const key = tag.actorName || "";
			if (!gmTagGroupMap.has(key)) {
				gmTagGroupMap.set(key, {
					actorName: tag.actorName,
					actorImg: tag.actorImg,
					tags: [],
				});
			}
			gmTagGroupMap.get(key).tags.push(tag);
		}
		const gmTagGroups = [...gmTagGroupMap.values()];

		// Separate story items by source: scene stays below, actor items join character groups
		const allStoryItems = [
			...sortByTypeThenName(this.statuses.map(decorateTag), tagTypeOrder),
			...sortByTypeThenName(this.tags.map(decorateTag), tagTypeOrder),
		];
		const sceneStoryItems = allStoryItems.filter(
			(tag) => tag.actorName === null,
		);
		const storyTagGroups = sceneStoryItems.length
			? [{ actorName: null, actorImg: null, tags: sceneStoryItems }]
			: [];

		const shared = {
			decorateTag,
			tagTypeOrder,
			allStoryItems,
			sceneStoryItems,
			isOwner,
			isGMViewer,
		};
		return { shared, gmTagGroups, storyTagGroups };
	}

	/**
	 * Rows for selections that count toward Power but have no rendered row on
	 * this client.
	 *
	 * The Narrator invokes the opposition's tags (Core Book p.272), and some of
	 * that opposition is deliberately concealed — the story-tag sidebar hides
	 * a hidden actor's whole column from players. The selection still resolves
	 * through `fromUuidSync` and still lands in the arithmetic, so without this
	 * the player's Power silently drops by a number with nothing on screen to
	 * account for it (#3).
	 *
	 * Concealment is the GM's deliberate feature, so the row is masked rather
	 * than revealed: no name, no actor, but the type and the tier — which is
	 * the part that moves the total. The GM builds none of these: they can see
	 * every row already.
	 *
	 * @param {object[][]} groupLists  Every rendered group collection.
	 * @returns {object[]}
	 */
	#buildConcealedRows(groupLists) {
		if (game.user.isGM) return [];
		const rendered = new Set();
		for (const groups of groupLists) {
			for (const group of groups ?? []) {
				for (const tag of group?.tags ?? []) {
					if (tag?.key) rendered.add(tag.key);
				}
			}
		}
		const rows = [];
		for (const [uuid, sel] of this.#selectionMap) {
			if (!sel.state || rendered.has(uuid)) continue;
			const effect = this.#resolveEffect(uuid, sel);
			if (!effect) continue;
			rows.push({
				key: uuid,
				type: effect.type,
				displayName: t("LITM.Ui.roll_concealed_tag"),
				state: sel.state,
				value:
					effect.type === "status_tag"
						? (effect.system?.currentTier ?? 0)
						: undefined,
				// A one-state cycle: the super-checkbox resolves its value by
				// index into `states`, so a row whose state isn't listed renders
				// as unselected — and a masked row that doesn't show its own
				// polarity is no better than no row at all. It is `locked`
				// anyway, so there is nothing to cycle to.
				states: sel.state,
				locked: true,
				isNarrator: sel.narrator === true,
			});
		}
		return rows;
	}

	async _prepareContext(options) {
		// The tour preview keeps the classic look it was written against.
		if (options.isFirstRender)
			this.#lookClass = this.localOnly
				? null
				: rollLookClass(LitmSettings.look);
		// A re-render can follow a change made elsewhere (a status tier in the
		// sidebar): rows read live effects, so the total must too.
		this.#cachedTotalPower = null;
		this.#renderedSyncVersion = this.#syncVersion;
		await StoryTagsStore.loadStoryTags();
		await this.#resolveAction();

		const isOwner = this.isOwner;
		const isGMViewer = game.user.isGM && !isOwner;

		// A Sacrifice hides the Action strip; the Action stays for the way back.
		const actionContext =
			this.type === "sacrifice"
				? null
				: buildActionContext({ action: this.#actionDoc });

		const { shared, gmTagGroups, storyTagGroups } = this.#buildTagGroups({
			isOwner,
			isGMViewer,
		});

		let characterTagGroups = [];
		let fellowshipTagGroups = [];
		let allyTagGroups = [];
		let sceneActorTagGroups = [];
		let gmViewerTabs = [];
		// An Acting Together roll is a per-Hero picker for everyone, owner
		// included: the question is what each participant contributes, not what
		// one character can reach.
		// Acting Together with no Hero of your own in it: every tab collapses to
		// selected-only and an unselected tab renders as nothing, so the window
		// would come up blank. Say why instead.
		let groupRollSpectator = false;
		if (this.isGroupRoll) {
			gmViewerTabs = buildGroupRollTabs(this, shared);
			groupRollSpectator = !isOwner && !actableActorIds(this).size;
		} else if (isGMViewer) {
			gmViewerTabs = buildGmViewerContext(this, shared);
		} else {
			({ characterTagGroups, fellowshipTagGroups } = buildOwnerContext(
				this,
				shared,
			));
			// Player-facing equivalent of the GM's per-actor tag access: the
			// other fellowship heroes' sidebar-visible tags join the Allies
			// tab, and the scene opposition's join the Scene tab. GM-owned
			// rolls skip both — gmTagGroups already lists every sidebar actor
			// in the Scene tab.
			if (!game.user.isGM) {
				allyTagGroups = buildAllyTagGroups(this, shared);
				sceneActorTagGroups = buildSceneActorTagGroups(this, shared);
			}
		}
		// Non-owners only see the rolling actor's tags that were selected
		if (!isOwner) {
			const filterSelected = (groups) =>
				groups
					.map((g) => ({ ...g, tags: g.tags.filter((t) => t.state) }))
					.filter((g) => g.tags.length);
			characterTagGroups = filterSelected(characterTagGroups);
			fellowshipTagGroups = filterSelected(fellowshipTagGroups);
		}

		// A group roll's own per-Hero tabs already show every participant's
		// tags; the contributed panel would list them a second time.
		const contributedTagGroups = this.isGroupRoll
			? []
			: buildContributedTagGroups(this, shared);

		const concealedTags = this.#buildConcealedRows([
			characterTagGroups,
			fellowshipTagGroups,
			allyTagGroups,
			sceneActorTagGroups,
			storyTagGroups,
			gmTagGroups,
			gmViewerTabs.flatMap((tab) => tab.groups ?? []),
			contributedTagGroups.flatMap((c) => c.themeGroups ?? []),
		]);

		// Owner-view tabs (Hero / Allies / Scene) group the tag sections
		// the way the story-tag sidebar does for GMs: each tab is a clean
		// column of related sources. Non-owner views show only selected
		// tags and don't need the tab chrome. GM viewers have their own
		// per-actor tab group above and are handled separately.
		let ownerTabs = [];
		if (isOwner && !this.isGroupRoll) {
			this.tabGroups["roll-tags"] ??= "hero";
			// Same faces as the Narrator's per-actor tabs: token art, and the
			// tags icon for Story.
			const tokenImg = (actor) =>
				actor ? actor.prototypeToken?.texture?.src || actor.img : null;
			ownerTabs = [
				{
					id: "hero",
					label: t("LITM.Ui.roll_tab_hero"),
					actorImg: tokenImg(this.actor),
				},
				{
					id: "allies",
					label: t("LITM.Ui.roll_tab_allies"),
					actorImg: tokenImg(game.litmv2?.fellowship),
					icon: "fa-solid fa-people-group",
				},
				{
					id: "scene",
					label: t("LITM.Ui.roll_tab_scene"),
					icon: "fa-solid fa-tags",
				},
			];
			for (const tab of ownerTabs) {
				tab.cssClass = this.tabGroups["roll-tags"] === tab.id ? "active" : "";
			}
		}

		// Masked rows count toward the Story tab, so the tab figures still add
		// up to the total without saying whose the hidden tags are.
		const concealedGroup = {
			tags: concealedTags.map((row) => ({ uuid: row.key })),
		};
		this.#labelTabPower([
			...ownerTabs.map((tab) => ({
				tab,
				groups: {
					hero: characterTagGroups,
					allies: [
						...fellowshipTagGroups,
						...allyTagGroups,
						...contributedTagGroups.flatMap((c) => c.themeGroups ?? []),
					],
					scene: [
						...storyTagGroups,
						...sceneActorTagGroups,
						...gmTagGroups,
						concealedGroup,
					],
				}[tab.id],
			})),
			...gmViewerTabs.map((tab) => ({
				tab,
				groups: [
					...(tab.groups ?? []),
					...(tab.id === "__story" ? [concealedGroup] : []),
				],
			})),
		]);

		const sacrificeThemes = this.#ensureSacrificeThemeSelected();
		this.#alignMightPicker();

		return {
			actorId: this.actorId,
			characterTagGroups,
			fellowshipName:
				game.litmv2?.fellowship?.name ?? t("LITM.Terms.fellowship"),
			fellowshipTagGroups,
			allyTagGroups,
			sceneActorTagGroups,
			contributedTagGroups,
			ownerTabs,
			// Sacrifice first, Quick the default (p.159). Acting Together has no
			// single Hero to pay a price, so it never offers one.
			rollTypes: [
				...(this.isGroupRoll ? [] : ["sacrifice"]),
				"quick",
				"tracked",
				"mitigate",
				...(this.type === "campAction" ? ["campAction"] : []),
			].map((key) => ({
				key,
				label: `LITM.Ui.roll_${key}`,
				disabled: !this.#canPickType(key),
			})),
			storyTagGroups,
			gmTagGroups,
			concealedTags,
			isGM: game.user.isGM,
			isGMViewer,
			// The per-actor tab picker serves two surfaces: a GM watching a
			// player's roll, and everyone in an Acting Together roll.
			useTabbedPicker: isGMViewer || this.isGroupRoll,
			gmViewerTabs,
			groupRollSpectator,
			isOwner,
			// The settings column carries both halves of the roll now, so it
			// renders for the Narrator too — they set the move and the Might on
			// a called roll even while the player owns the dialog.
			showSettings: showsRollSettings({
				isOwner,
				isGM: game.user.isGM,
				isParticipant: this.isGroupRoll && !groupRollSpectator,
			}),
			canSetNarratorFields: this.canSetNarratorFields,
			requiresApproval: this.requiresApproval,
			isCardsLook: this.isCardsLook,
			mightValue: this.#might > 0 ? `+${this.#might}` : `${this.#might}`,
			mightName: mightName(this.#might),
			mightSign: Math.sign(this.#might),
			mightPicker: {
				...this.#mightPicker,
				// A tier is lit by any pick in its rows, not only its own value.
				rows: this.#mightPicker.open
					? mightScaleRows().map((row) => {
							const own = this.#mightPicker.picks.might;
							if (row.tier && own != null)
								row.tier.active = own >= row.tier.first && own <= row.tier.last;
							return row;
						})
					: [],
			},
			narratorCommands: isGMViewer && !!this.#ownerId && !this.localOnly,
			canTradePower: canEditTradePower({
				isOwner,
				isGroupRoll: this.isGroupRoll,
			}),
			isGroupRoll: this.isGroupRoll,
			title: this.rollName,
			type: this.type,
			isSacrifice: this.type === "sacrifice",
			// The Narrator watches a Sacrifice the way they watch any roll: the
			// player's own view, read-only — but for the grace, which is theirs.
			showSacrifice: isOwner || isGMViewer,
			canEditSacrifice: isOwner,
			// Secret Grace is the Narrator's alone, on every roll, and only they
			// see it before the roll: the player reads it off the roll card.
			sacrificeBonus: this.#sacrificeBonus,
			heroGraceTier: game.user.isGM ? secretGraceTier(this.actor) : null,
			graceLabel: graceBonusLabel(),
			graceHint: t("LITM.Ui.sacrifice_grace_hint"),
			mitigationBanner:
				this.type === "mitigate" ? mitigationBannerText(this.#mitigation) : "",
			narratorCall: isNarratorControlled(this.#narratorCall)
				? {
						...this.#narratorCall,
						typeLabel: t(`LITM.Ui.roll_${this.type}`),
					}
				: null,
			isCampAction: this.type === "campAction",
			sojournBonus: this.#sojournBonus,
			totalPower: this.totalPower,
			modifier: this.#modifier,
			might: this.#might,
			mightRange: Array.from({ length: 13 }, (_, i) => i - 6),
			mightScale: classicMightScale(this.#might),
			tradePower: this.#tradePower,
			canHedge: this.totalPower >= 2,
			canCaution: this.totalPower <= 2,
			sacrificeLevel: this.#sacrificeLevel,
			sacrificeLevelOptions: ["painful", "scarring", "grave"].map((key) => ({
				value: key,
				label: t(`LITM.Ui.sacrifice_${key}`),
				// Core Book p.159: what the level achieves, what it costs, and
				// what a Miracle lessens the cost to.
				gain: t(`LITM.Ui.sacrifice_${key}_gain`),
				description: game.i18n.format(`LITM.Ui.sacrifice_${key}_price`, {
					tier: maxStatusTier(),
				}),
				miracle: t(`LITM.Ui.sacrifice_${key}_miracle`),
				selected: this.#sacrificeLevel === key,
			})),
			// #ensureSacrificeThemeSelected drops an invalid choice (never picks
			// one) and flags the chosen card via `selected` in its return value;
			// this.#sacrificeThemeId is the source of truth, read at submit time.
			sacrificeThemes,
			sacrificeStatusName: this.#sacrificeStatusName,
			maxStatusTier: maxStatusTier(),
			// The theme selector serves a different rhetorical purpose per
			// level — Painful scratches it, Scarring replaces it, Grave only
			// touches it on Miracle. The legend/hint reflect that intent.
			sacrificeThemeLegend: t(
				this.#sacrificeLevel === "grave"
					? "LITM.Ui.sacrifice_theme_grave_legend"
					: "LITM.Ui.sacrifice_choose_theme",
			),
			sacrificeThemeHint:
				this.#sacrificeLevel === "grave"
					? t("LITM.Ui.sacrifice_theme_grave_hint")
					: "",
			actionContext,
		};
	}

	_onFirstRender(context, options) {
		super._onFirstRender(context, options);
		// Say so as the window opens — called, joined or started — rather than
		// only when Roll is refused. Nothing was refused yet, so the Narrator
		// is not told. Only the seat that presses Roll hears it: a player
		// watching Acting Together, which the Narrator rolls, is not held.
		if (!this.localOnly && this.isOwner)
			this.blockedByUnpaidSacrifice({ tellNarrator: false });

		// The Narrator's X ends a roll they called for the whole table, like
		// Cancel roll; their own roll already ends on close. On a roll the
		// player started, X only closes the Narrator's view — closing a view
		// is not ending the roll, and the explicit Cancel button stays.
		this.window?.close?.addEventListener("click", (event) => {
			if (
				event.button === 0 &&
				!this.isOwner &&
				this.#ownerId &&
				isNarratorControlled(this.#narratorCall)
			)
				this.#narratorCommand("cancel");
		});

		// Delegated change handler — routes to the appropriate handler based on target
		this.element.addEventListener("change", (event) => {
			const target = event.target;
			if (target.tagName === "LITM-SUPER-CHECKBOX") {
				this._onTagChange(event);
			} else if (target.matches("input[name='might']")) {
				this.#handleMightChange(target);
			} else if (target.matches("input[name='tradePower']")) {
				this.#handleTradePowerChange(target);
			} else if (target.matches("input[name='sacrificeLevel']")) {
				this.#handleSacrificeLevelChange(target);
			} else if (target.matches("input[name='sacrificeBonus']")) {
				this.#handleSacrificeBonusChange(target);
			} else if (target.matches("input[name='sacrificeStatusName']")) {
				this.#handleSacrificeStatusNameChange(target);
			} else if (target.matches("input[name='type']")) {
				this.#handleTypeChange(target);
			}
		});
	}

	_onRender(context, options) {
		super._onRender(context, options);
		this.element.classList.toggle("litm--roll-cards", this.isCardsLook);
		// A sync that landed while this render was being prepared — the usual
		// case for a first render after a join or reload, which asks peers for
		// the draft and renders without waiting — is not on screen yet, and
		// `receiveUpdate` skipped re-rendering a dialog that was not rendered.
		if (this.#renderedSyncVersion !== this.#syncVersion) this.render();
		this.#totalPowerEl = null;
		this.#hedgeRadioEl = null;
		this.#cautionRadioEl = null;
		Hooks.callAll("litm.rollDialogRendered", this.actor, this);
		this.#syncRollButtons();

		// Might scale tooltip (depends on elements recreated each render)
		const mightLabel = this.element.querySelector(".litm--might-name-wrapper");
		const mightTooltipTemplate = this.element.querySelector(
			".litm--might-tooltip-template",
		);
		if (mightLabel && mightTooltipTemplate) {
			const tooltipContent =
				mightTooltipTemplate.content.firstElementChild.cloneNode(true);
			mightLabel.addEventListener("pointerenter", () => {
				game.tooltip.activate(mightLabel, {
					html: tooltipContent,
					direction: "DOWN",
				});
			});
			mightLabel.addEventListener("pointerleave", () => {
				game.tooltip.deactivate();
			});
		}

		// Apply initial type-dependent visibility
		this.#toggleSacrificeMode(this.type === "sacrifice");
		this.#toggleTradePower(["tracked", "campAction"].includes(this.type));
		this.#updateTotalPower();

		this.#applyAuthorityState();

		this.#restorePresenceIfMissing();
	}

	/**
	 * Put the presence flag back when this client owns a live roll that has
	 * none.
	 *
	 * The Narrator closing their copy of a called roll takes the advert down —
	 * correctly, since a call nobody picked up should not keep advertising the
	 * whole session. But the roller may be midway through that very roll, and
	 * without the flag the rest of the table can neither see nor join it. The
	 * owner is the flag's steward, so an owner finding it gone puts it back.
	 */
	#restorePresenceIfMissing() {
		if (!this.rendered || !this.isOwner) return;
		if (this.actor?.getFlag("litmv2", FLAGS.rollDialogOwner)) return;
		this.updatePresence(true).catch(console.error);
	}

	/**
	 * Disable the controls this client may not move.
	 *
	 * Two separate rules, and they cut in different directions: a non-owner
	 * can't set the move type, and a *non-GM* can't set the move type or the
	 * Might once a Narrator called the roll. The Narrator is the non-owner in
	 * that second case and is precisely the person who must set both, so this
	 * can't be keyed on ownership alone (#4).
	 */
	#applyAuthorityState() {
		if (!this.element) return;
		const canSetNarratorFields = this.canSetNarratorFields;
		const lock = (input) => {
			input.disabled = !canSetNarratorFields;
			if (canSetNarratorFields) input.removeAttribute("aria-disabled");
			else input.setAttribute("aria-disabled", "true");
		};
		for (const input of this.element.querySelectorAll("input[name='type']")) {
			const pickable = this.#canPickType(input.value);
			input.disabled = !pickable;
			if (pickable) input.removeAttribute("aria-disabled");
			else input.setAttribute("aria-disabled", "true");
		}
		for (const input of this.element.querySelectorAll("input[name='might']"))
			lock(input);
		// Secret Grace is the Narrator's on every roll, called or not.
		for (const input of this.element.querySelectorAll(
			"input[name='sacrificeBonus']",
		)) {
			input.disabled = !game.user.isGM;
			if (game.user.isGM) input.removeAttribute("aria-disabled");
			else input.setAttribute("aria-disabled", "true");
		}
		for (const bar of this.element.querySelectorAll(
			".litm--roll-type-bar, .litm--might-radio-row",
		)) {
			// Hedge/Caution and the Sacrifice level are the roller's; Secret
			// Grace is locked above; the move bar locks option by option.
			if (
				bar.classList.contains("litm--move-bar") ||
				bar.classList.contains("litm--roll-type-icons") ||
				bar.classList.contains("litm--trade-power-bar") ||
				bar.classList.contains("litm--sacrifice-level-bar") ||
				bar.classList.contains("litm--grace-radio-row")
			)
				continue;
			bar.classList.toggle("is-locked", !canSetNarratorFields);
		}
	}

	/**
	 * @param {object|null} selOrTag  A selection entry or a decorated tag row.
	 * @param {string|null} [uuid]    The tag's uuid. A selection entry is keyed
	 *   by uuid in the map rather than carrying one, so the caller supplies it.
	 */
	#canModifyTag(selOrTag, uuid = null) {
		// Narrator invocations outrank dialog ownership. When the Narrator
		// calls for a roll they invoke the opposition's and the environment's
		// tags (Core Book p.272); handing the dialog to the player makes that
		// player the owner, so this check has to come BEFORE the owner
		// short-circuit or the roller could quietly drop the Narrator's -2.
		if (selOrTag?.narrator && !game.user.isGM) return false;
		// The Narrator is the judge: any tag in any roll is theirs to change,
		// the roller's and helpers' choices included.
		if (game.user.isGM) return true;
		if (this.isOwner) return true;
		if (!selOrTag) return false;
		// A non-owner touches only their own Hero's tags: a helper's one tag
		// (p.156), or in Acting Together also the Fellowship's (p.157).
		// Contributor-based locking alone wouldn't do it — an unclaimed tag on
		// someone else's Hero, or the scene's, has no contributor yet. A roll
		// nobody holds yet has no helpers: its first click is the roller's.
		if (this.isGroupRoll || this.#ownerId) {
			const tagActorId =
				selOrTag.tagActorId ??
				resolveTagActorId(
					uuid ?? selOrTag.effectUuid ?? selOrTag.uuid ?? selOrTag.key,
				);
			if (!tagActorId || !actableActorIds(this).has(tagActorId)) return false;
		}
		const contributorId = selOrTag.contributorId || null;
		return !contributorId || contributorId === game.user.id;
	}

	/** The holder's window doesn't re-render on its own click, and the
	 * Narrator's feather on a stamped pick needs one (Acting Together). */
	#showNarratorMark() {
		if (this.isOwner && this.#selectionStamp()) this.render();
	}

	/**
	 * The owner's own authority check on an edit from another client, by the
	 * server-attested sender. The sender's markup, change handlers and
	 * `#dispatchUpdate` all refuse these changes, but a peer can hand-craft a
	 * packet; the owner is the one writer, so it must refuse too.
	 *
	 * - From the Narrator: their half of the roll (move, Might, Secret Grace,
	 *   the Action and its title) and any tag; never the roller's own fields.
	 * - From anyone else: no field at all, and only tags within their reach
	 *   (`actableActorIds`): not a Narrator-stamped pick, not someone else's
	 *   pick. Each kept entry is stamped with the sender as contributor.
	 *
	 * @param {object} message   An incoming sync message.
	 * @param {string} senderId  The attested sender.
	 * @returns {object} The message with what the sender may not do removed.
	 */
	#authorizeEdit(message, senderId) {
		if (message?.kind !== "edit" || !senderId || senderId === game.user.id)
			return message;
		const sender = game.users.get(senderId);
		const sent = message.fields ?? {};
		if (sender?.isGM) {
			const fields = {};
			for (const key of NARRATOR_EDIT_FIELDS)
				if (key in sent) fields[key] = sent[key];
			return { ...message, fields };
		}
		const view = new Map(this.#sync.view.selections ?? []);
		const reach = sender ? actableActorIds(this, sender) : new Set();
		const selections = (message.selections ?? []).flatMap(([id, entry]) => {
			const current = view.get(id);
			if (!sender || entry?.narrator || current?.narrator) return [];
			// Whose tag it is comes from the tag (or what this owner already
			// stored for it), never from the sender's claim: a scene tag resolves
			// to no actor, and claiming it as one's own Hero's must not pass.
			const tagActorId = resolveTagActorId(id) ?? current?.tagActorId ?? null;
			if (!tagActorId || !reach.has(tagActorId)) return [];
			if (current?.contributorId && current.contributorId !== senderId)
				return [];
			return [
				[id, entry ? { ...entry, tagActorId, contributorId: senderId } : entry],
			];
		});
		return { ...message, fields: {}, selections };
	}

	/** Whether a packet comes from the Narrator, or from this client itself. */
	#fromNarrator(senderId) {
		return (
			!senderId || senderId === game.user.id || !!game.users.get(senderId)?.isGM
		);
	}

	/** This roll's saved-draft key in this browser's storage. */
	get #draftKey() {
		return `litmv2.rollDraft.${this.actorId}`;
	}

	/**
	 * Save the canonical draft (both halves) in this browser, so an owner that
	 * reloads mid-call rebuilds it from its own record, never from another
	 * player's word. A document flag would not do: every player owns the
	 * Fellowship, and a Hero's player owns the Hero, so on a roll the Narrator
	 * holds they could rewrite it. Only a called roll survives a reload
	 * (`ready` keeps only narrator-stamped flags), so only it is saved. A
	 * reload on another device starts from the call, or the Narrator's answer.
	 */
	#persistDraft() {
		if (
			this.localOnly ||
			!this.isOwner ||
			!this.#syncActive ||
			!isNarratorControlled(this.#narratorCall)
		)
			return;
		const { ownerId: _seat, ...state } = this.#sync.view;
		try {
			globalThis.localStorage?.setItem(
				this.#draftKey,
				JSON.stringify({
					session: this.syncSession,
					revision: this.#sync.revision,
					state,
				}),
			);
		} catch {
			// Storage full or blocked: the reseat still has the Narrator's answer.
		}
	}

	/** The draft this browser saved for this roll, if any. */
	#readDraft() {
		try {
			return JSON.parse(globalThis.localStorage?.getItem(this.#draftKey));
		} catch {
			return null;
		}
	}

	/** Forget the saved draft: the roll it was for has ended. */
	#forgetDraft() {
		try {
			globalThis.localStorage?.removeItem(this.#draftKey);
		} catch {
			// Nothing to forget.
		}
	}

	/**
	 * Start a fresh owner from the draft this browser saved before a reload.
	 * The Narrator's answer to the reseat that follows can still replace it.
	 * @param {{session: string, revision: number, state: object}} [draft]
	 * @returns {boolean} Whether a draft for this roll was restored.
	 */
	restoreDraft(draft = this.#readDraft()) {
		if (!this.isOwner || !draft?.state || draft.session !== this.syncSession)
			return false;
		const { ownerId: _seat, ...state } = draft.state;
		if (!this.#sync.restore({ ...this.#syncState(), ...state }, draft.revision))
			return false;
		this.#applySyncState(this.#sync.view);
		return true;
	}

	/** Take a reseat answer and tell the table. */
	#adoptReseat(answer) {
		if (!this.#sync.adopt(answer)) return false;
		this.#applySyncState(this.#sync.view);
		this.#sendSync(this.#sync.snapshot());
		if (this.actor?.sheet?.rendered) this.actor.sheet.render();
		if (this.rendered) this.render();
		return true;
	}

	/**
	 * The owner decides which contributed tags are help, from the tag itself,
	 * rather than trusting the `helper` and `tagActorId` a contributor sent.
	 * That keeps the merge's Helping Each Other cap (`refusesHelperTag` in
	 * `RollSync#apply`) honest whatever the sending client claimed.
	 *
	 * @param {object} message  An incoming sync message.
	 * @returns {object} The message, with each edited entry reclassified.
	 */
	#classifyHelpers(message) {
		if (message?.kind !== "edit" || !Array.isArray(message.selections))
			return message;
		return {
			...message,
			selections: message.selections.map(([id, entry]) => {
				if (!entry) return [id, entry];
				const tagActorId = resolveTagActorId(id) ?? entry.tagActorId ?? null;
				return [
					id,
					{ ...entry, tagActorId, helper: this.#isHelpTag(tagActorId, id) },
				];
			}),
		};
	}

	/**
	 * Helping Each Other: a tag on a Hero other than the one rolling. Acting
	 * Together has its own cap.
	 * @param {string|null} tagActorId
	 */
	#isHelpTag(tagActorId, uuid) {
		if (this.isGroupRoll || !tagActorId || tagActorId === this.actorId)
			return false;
		// Helping is one of the Hero's tags, never a status (p.157).
		if (foundry.utils.fromUuidSync(uuid)?.type === "status_tag") return false;
		return game.actors.get(tagActorId)?.type === "hero";
	}

	/**
	 * The one-tag-per-Hero cap (Core Book p.157). Returns true (and warns) when
	 * the selection should be refused because this Hero already has a tag in
	 * the roll. Fellowship theme tags and the opposition's are exempt for free:
	 * they don't resolve to a participating Hero.
	 *
	 * @param {string} uuid
	 * @param {string} value
	 * @returns {boolean}
	 */
	#blocksHeroTagCap(uuid, value) {
		if (!value || !this.isGroupRoll) return false;
		const tagActorId = resolveTagActorId(uuid);
		const conflict = findHeroTagConflict(this.#selectionMap, {
			tagActorId,
			uuid,
			participantIds: this.#participantIds,
		});
		if (!conflict) return false;
		ui.notifications?.warn(t("LITM.Ui.group_tag_cap_warning"));
		return true;
	}

	#revertTagChange(target, currentValue) {
		if (!target) return;
		target.value = currentValue || "";
	}

	_onTagChange(event) {
		const target = event.target;
		const { name: id, value } = target;
		const { type } = target.dataset;
		const isCharacterTag = ALL_TAG_TYPES.has(type);
		// For non-owners, attribute the tag on first interaction. The metadata
		// rides on the selection itself: written on its own with an empty
		// state, `setSelection` would delete it again at once.
		const contributorMeta =
			isCharacterTag && !this.isOwner && !this.#selectionMap.has(id)
				? this.#contributorMetaFor(id)
				: {};

		// Check permission: non-owners can only modify tags they contributed or unclaimed tags
		const existingSel = this.getSelection(id);
		if (!this.#canModifyTag(existingSel, id)) {
			this.#revertTagChange(target, existingSel.state);
			return;
		}

		// No double dip (p.162): the action's own tags ask before the Reaction
		// takes them. Reverted now, re-run with the same value on OK.
		if (this.#needsReuseConfirm(id, value)) {
			this.#revertTagChange(target, existingSel.state);
			this.#confirmReuse(id).then((ok) => {
				if (!ok) return;
				target.value = value;
				this._onTagChange({ target });
				if (!target.isConnected && this.rendered) this.render();
			});
			return;
		}

		// One tag per Hero in an Acting Together roll (p.157).
		if (this.#blocksHeroTagCap(id, value)) {
			this.#revertTagChange(target, existingSel.state);
			return;
		}

		// Helping Each Other: one of the helper's tags, never burned — for the
		// Narrator too, the rule caps the help, not who clicks.
		const tagActorId = existingSel.tagActorId ?? resolveTagActorId(id);
		const helperEntry = {
			state: value,
			helper: this.#isHelpTag(tagActorId, id),
			tagActorId,
		};
		const refusesHelp = refusesHelperTag(this.#selectionMap, id, helperEntry);
		if (refusesHelp && value !== "scratched") {
			ui.notifications?.warn(t("LITM.Ui.helper_tag_cap_warning"));
			this.#revertTagChange(target, existingSel.state);
			return;
		}

		// A refused burn — a helper's tag, or a second burn in the roll (p.158) —
		// skips to the NEXT state in this tag's own cycle instead of reverting
		// to "off". For most cycles scratched is last, so the next state wraps
		// to "" — but the GM power-tag cycle is `,positive,scratched,negative`,
		// so skipping must land on "negative" (the Narrator inversion).
		// Hard-reverting to "" would trap the cursor before "negative" (#100).
		let state = value;
		if (
			value === "scratched" &&
			(refusesHelp || findBurnedSelection(this.#selectionMap, id))
		) {
			ui.notifications?.warn(
				t(
					refusesHelp
						? "LITM.Ui.helper_tag_cap_warning"
						: "LITM.Ui.burn_cap_warning",
				),
			);
			state = nextStateAfterScratched(
				(target.getAttribute("states") ?? "").split(","),
			);
			this.#revertTagChange(target, state);
		}

		this.setSelection(id, state, state ? game.user.id : null, {
			...contributorMeta,
			...this.#selectionStamp(),
		});

		this.#updateTotalPower();
		this.#dispatchUpdate();
		this.#showNarratorMark();
	}

	/**
	 * Stamp a selection as the Narrator's when the Narrator is the one making
	 * it into someone else's called roll (Core Book p.272 — they invoke the
	 * tags of the target, the opposition or the environment). That stamp is
	 * what `#canModifyTag` and `makeTagDecorator` read to keep the invocation
	 * out of the roller's reach.
	 *
	 * Not stamped when the GM owns a single Hero's dialog: their picks are
	 * then the roller's picks. Acting Together is the exception — the GM owns
	 * it only because the Fellowship rolls, so their picks are still the
	 * Narrator's, and marked as such for the participants.
	 *
	 * @returns {object|undefined} extra `setSelection` metadata.
	 */
	#selectionStamp() {
		return game.user.isGM &&
			(this.isGroupRoll ||
				(!this.isOwner && isNarratorControlled(this.#narratorCall)))
			? { narrator: true }
			: undefined;
	}

	/**
	 * Contributor metadata for an effect a non-owner is claiming.
	 * GM viewers scan every sidebar actor; non-owner players check their own
	 * character. First owner of the effect wins.
	 * @param {string} id  Effect UUID
	 * @returns {object} metadata for `setSelection`, or `{}` when unowned
	 */
	#contributorMetaFor(id) {
		const candidates = [];
		if (game.user.isGM) {
			for (const sidebarActor of this.#storyTagSidebar.actors ?? []) {
				const actor = foundry.utils.fromUuidSync(sidebarActor.id);
				if (actor && actor.id !== this.actor?.id) candidates.push(actor);
			}
		}
		if (game.user.character) candidates.push(game.user.character);

		for (const actor of candidates) {
			const allTags = (actor.system.allRollTags ?? []).map(effectToPlain);
			const found = allTags.find((t) => t.uuid === id);
			if (!found) continue;
			return {
				effectUuid: found.uuid,
				contributorActorId: actor.id,
				contributorActorName: actor.name,
				contributorActorImg: actor.prototypeToken?.texture?.src || actor.img,
			};
		}
		return {};
	}

	addTag(tag, toScratch) {
		const state =
			tag.type === "weakness_tag"
				? "negative"
				: toScratch
					? "scratched"
					: "positive";
		this.setSelection(tag.uuid ?? tag.id ?? tag._id, state, game.user.id);
	}

	removeTag(tag) {
		this.setSelection(tag.uuid ?? tag.id ?? tag._id, "");
		this.#updateTotalPower();
		this.#dispatchUpdate();
	}

	setCharacterTagState(tagId, state) {
		// Sheet-side tag clicks land here rather than in `_onTagChange`, so the
		// same two gates have to hold on this path. A Narrator can invert one of
		// the Hero's own power tags (p.76), which puts a narrator-stamped row on
		// that Hero's sheet — clicking it there must not drop the invocation.
		if (!this.#canModifyTag(this.getSelection(tagId), tagId)) return;
		if (this.#needsReuseConfirm(tagId, state)) {
			this.#confirmReuse(tagId).then((ok) => {
				if (!ok) return;
				this.setCharacterTagState(tagId, state);
				if (this.rendered) this.render();
			});
			return;
		}
		// Re-checked here: a burn made while the confirm was open counts (p.158).
		if (
			state === "scratched" &&
			findBurnedSelection(this.#selectionMap, tagId)
		) {
			ui.notifications.warn(t("LITM.Ui.burn_cap_warning"));
			return;
		}
		if (this.#blocksHeroTagCap(tagId, state)) return;
		const contributorId = state ? game.user.id : null;
		this.setSelection(
			tagId,
			state || "",
			contributorId,
			this.#selectionStamp(),
		);
		this.#updateTotalPower();
		this.#dispatchUpdate();
	}

	reset() {
		this.#cachedTotalPower = null;
		this.clearSelections();
		this.#modifier = 0;
		this.#might = 0;
		this.#sacrificeBonus = 0;
		this.#moveBeforeSacrifice = null;
		this.#mightPicker = { open: false, picks: {} };
		this.#tradePower = 0;
		this.#sacrificeLevel = "painful";
		this.#sacrificeThemeId = null;
		this.#sacrificeStatusName = "";
		this.#actionUuid = null;
		this.#actionDoc = null;
		this.#sojournBonus = 0;
		this.#campPeriod = null;
		this.#endReaction();
		this.#narratorCall = null;
		this.#participantIds = [];
		this.rollName = "";
		this.type = "quick";
		// reset() is state-only — it must NOT close the dialog. Closing is
		// owned by `_onSubmit` on the owner's client and by the
		// `closeRollDialog` socket on viewers (broadcast from the owner's
		// close()). This reset runs inside the awaited submit handler (via the
		// roll pipeline), i.e. *before* that close — so a close here fired a
		// SECOND close per submit. Render and close share one Semaphore, so a
		// "Roll this action" click landing between the two closes had its
		// reopen render torn down by the trailing close: the dialog silently
		// stayed shut and the button appeared to do nothing until retried.
		if (this.actor?.sheet?.rendered) this.actor.sheet.render(true);
	}

	/**
	 * Release a finished or cancelled call without discarding its tags.
	 * Rejected moderation requests can still reopen those selections, but an
	 * abandoned call must not keep a subsequent independent roll GM-locked,
	 * nor carry its Might into it: the next roll starts from 0.
	 * Viewers closing their own window do not end the shared roll.
	 */
	endSharedRoll({ preserveAuthority = false } = {}) {
		// The Cards Might picker is this window's own; a roll that ends closes it.
		this.#mightPicker = { open: false, picks: {} };
		if (!preserveAuthority) {
			this.#narratorCall = null;
			for (const entry of this.#selectionMap.values()) entry.narrator = false;
			// Might judged this action; the next roll starts from Equal.
			this.#might = 0;
			// Nor the Narrator's Secret Grace, which was for this Sacrifice.
			this.#sacrificeBonus = 0;
			this.#cachedTotalPower = null;
			if (this.isOwner) this.#forgetDraft();
		}
		this.invalidateSync();
	}

	/** Keep a submitted draft's authority intact until moderation resolves. */
	suspendForModeration() {
		this.#preserveAuthorityOnClose = true;
	}

	async updatePresence(isOpen) {
		if (this.localOnly) return;
		// The Narrator can refresh a called roll's type on behalf of its owner.
		// Closing a viewer does not retract presence; only the owner ends it.
		const mayWrite =
			this.isOwner ||
			(game.user.isGM && isNarratorControlled(this.#narratorCall));
		if (!mayWrite) return;
		if (isOpen) {
			const existing = this.actor?.getFlag("litmv2", FLAGS.rollDialogOwner);
			await this.actor?.setFlag("litmv2", FLAGS.rollDialogOwner, {
				ownerId: this.ownerId,
				// Preserve the original openedAt across type changes so the
				// banner watcher doesn't re-fire on every setType refresh.
				openedAt: existing?.openedAt ?? Date.now(),
				type: this.type ?? "quick",
				// Keep the seat marked as assigned. Without this a re-assert
				// would drop the marker `renderRollDialog` reads, and a reload
				// would recompute ownership on a roll that already has an owner.
				// The call rides along too: an owner reloading rebuilds it from here.
				...(isNarratorControlled(this.#narratorCall)
					? {
							narrator: true,
							call: {
								participantIds: [...this.#participantIds],
								actionUuid: this.#actionUuid,
								title: this.rollName ?? "",
								...this.#narratorCall,
							},
						}
					: {}),
				syncSession: this.syncSession,
			});
		} else {
			await this.actor?.unsetFlag("litmv2", FLAGS.rollDialogOwner);
		}
	}

	async close(options) {
		const wasRendered = this.rendered;
		const syncSession = this.syncSession;
		const wasOwner = this.isOwner;
		const preserveAuthority = this.#preserveAuthorityOnClose;
		// The Narrator closing a roll they hold without rolling it cancels it.
		const cancelled =
			wasOwner && game.user.isGM && !options?.submitted && !preserveAuthority;
		this.#preserveAuthorityOnClose = false;
		// A camp action closed without rolling it is over: the next roll from
		// this window (an Action, a tag click) must be an ordinary one, not a
		// camp action with its move bar locked. One sent for approval stays.
		// So is a Reaction: the next one answers something else.
		if (wasOwner && !options?.submitted && !preserveAuthority) {
			this.#leaveCampAction();
			this.#endReaction();
		}
		// No question outlives the window it was asked from.
		this.#dismissReuseQuestions();
		// Release local authority immediately; closing an abandoned call must
		// not depend on the latency or success of its presence flag update.
		// Moderation suspends the same draft rather than abandoning it.
		if (wasOwner) this.endSharedRoll({ preserveAuthority });
		const result = await super.close(options);
		if (wasOwner) {
			try {
				if (this.matchesSyncSession(syncSession))
					await this.updatePresence(false);
			} finally {
				if (wasRendered && !this.localOnly)
					Sockets.dispatch("closeRollDialog", {
						actorId: this.actorId,
						syncSession,
						preserveAuthority,
						cancelled,
					});
			}
		}
		// A viewer closing a window only leaves that view (the Narrator's X
		// cancels through the listener in `_onFirstRender`). The owner's live roll must remain discoverable in the HUD.
		if (wasRendered) Hooks.callAll("litm.rollDialogClosed", this.actor);
		return result;
	}

	#handleTypeChange(target) {
		// The template renders these disabled, but the change handler is the
		// boundary that actually holds — same shape as `#canModifyTag`, which
		// reverts rather than trusting the markup. Kept here rather than left
		// to `setType`, whose gate deliberately lets a reaction through: the
		// bar offers `mitigate` too, and on a called roll it is not the
		// roller's to pick.
		if (!this.#canPickType(target.value)) {
			this.#restoreRadio("type", this.type);
			return;
		}
		// One way to change the move. The bar used to set `this.type` and patch
		// the DOM itself, which left every other thing that names the move —
		// the call banner above all — reading the previous one.
		this.setType(target.value);
	}

	#toggleSacrificeMode(isSacrifice) {
		if (!this.element) return;
		const root = this.element;
		const toggle = (selector, hidden) => {
			for (const el of root.querySelectorAll(selector))
				el.classList.toggle("hidden", hidden);
		};
		// A Sacrifice adds no Power (p.159): Might gives way to the Narrator's
		// Secret Grace, and the tags to the theme cards, which take the tag
		// column's place. The total stays, reading the Grace bonus the roll
		// adds. The move bar stays: it is still a Quick outcome, and the
		// Narrator may still change the move.
		toggle(".litm--roll-dialog-might", isSacrifice);
		// The player sees no bonus before the roll, so neither the grace nor a
		// total that would give it away; Modifiers is left with nothing then.
		const hideBonus = isSacrifice && !game.user.isGM;
		toggle(
			".litm--roll-dialog-modifiers, .litm--roll-dialog-total-power",
			hideBonus,
		);
		toggle(".litm--sacrifice-grace", !isSacrifice);
		toggle(
			".litm--sacrifice-level-fieldset, .litm--sacrifice-level-tabs",
			!isSacrifice,
		);
		toggle(
			".litm--roll-dialog-tags-fieldset, .litm--roll-dialog-tabs:not(.litm--sacrifice-level-tabs)",
			isSacrifice,
		);
		// Only the roller has theme cards; anyone else's tag column is empty.
		toggle(
			".litm--roll-dialog-tags-column",
			isSacrifice && !root.querySelector(".litm--sacrifice-theme-fieldset"),
		);
		toggle(".litm--grace-control", !isSacrifice);
		// The Cards caption's Might control and picker sit outside the fieldset.
		toggle(
			".litm--roll-dialog-chips, .litm--might-control, .litm--might-picker",
			isSacrifice,
		);
		// Toggle level-specific subfields (theme selector + grave status input)
		this.#toggleSacrificeSubfields(isSacrifice ? this.#sacrificeLevel : null);
	}

	#toggleSacrificeSubfields(level) {
		if (!this.element) return;
		const themeFieldset = this.element.querySelector(
			".litm--sacrifice-theme-fieldset",
		);
		const graveFieldset = this.element.querySelector(
			".litm--sacrifice-grave-fieldset",
		);
		// Theme selector is shown for every sacrifice level — it represents
		// the theme that is paid (painful/scarring) or the theme to lose on
		// Miracle (grave). Hidden only when sacrifice mode itself is off.
		const showTheme =
			level === "painful" || level === "scarring" || level === "grave";
		if (themeFieldset) themeFieldset.classList.toggle("hidden", !showTheme);
		// Grave-only: status name input for the top-tier status on fail/snc.
		if (graveFieldset)
			graveFieldset.classList.toggle("hidden", level !== "grave");
		this.#syncRollButtons();
	}

	// Mirrors #onSetSacrificeLevel (the data-action click handler) but is the
	// KEYBOARD path: arrow-key navigation on the sacrificeLevel radio group
	// fires `change` without a click, so this is not a removable duplicate.
	#handleSacrificeLevelChange(target) {
		if (!this.isOwner) {
			this.#restoreRadio("sacrificeLevel", this.#sacrificeLevel);
			return;
		}
		const level = target.value;
		if (!level || level === this.#sacrificeLevel) return;
		this.#sacrificeLevel = level;
		this.#applySacrificeLevelToDom(level);
		this.#toggleSacrificeSubfields(this.#sacrificeLevel);
		this.#dispatchUpdate();
	}

	/** The Narrator's Secret Grace for a Sacrifice: theirs alone, on any roll. */
	#handleSacrificeBonusChange(target) {
		if (!game.user.isGM) {
			this.#restoreRadio("sacrificeBonus", this.#sacrificeBonus);
			return;
		}
		this.#setSacrificeBonus(Number(target.value) || 0);
	}

	#setSacrificeBonus(bonus) {
		this.#sacrificeBonus = bonus;
		for (const label of this.element.querySelectorAll(".litm--grace-option"))
			label.classList.toggle(
				"is-active",
				label.querySelector("input")?.value === String(bonus),
			);
		for (const el of this.element.querySelectorAll(
			"[data-update='graceValue']",
		))
			el.textContent = bonus > 0 ? `+${bonus}` : `${bonus}`;
		for (const el of this.element.querySelectorAll(".litm--grace-value")) {
			el.dataset.sign = bonus > 0 ? "1" : "0";
			el.setAttribute("aria-pressed", String(bonus > 0));
		}
		this.#updateTotalPower();
		this.#dispatchUpdate();
	}

	/**
	 * The Hero's Secret Grace changed while its bonus was granted: the bonus
	 * follows the new tier, since it is used whole or not at all (Vol. II p.78).
	 * Nothing granted stays nothing. The caller re-renders.
	 */
	followSecretGrace() {
		if (!game.user.isGM || !this.#sacrificeBonus) return;
		const tier = secretGraceTier(this.actor) || 0;
		if (tier === this.#sacrificeBonus) return;
		this.#sacrificeBonus = tier;
		this.#dispatchUpdate();
	}

	#handleSacrificeStatusNameChange(target) {
		if (!this.isOwner) {
			target.value = this.#sacrificeStatusName;
			return;
		}
		this.#sacrificeStatusName = target.value || "";
		this.#dispatchUpdate();
	}

	/** The hero's sacrificeable themes (its own themes + story themes, never the
	 *  fellowship theme), unsorted. Spent-ness is computed by {@link isThemeSpent}. */
	/**
	 * The themes a Sacrifice at `level` may name. A story theme is a story tag
	 * grown into a theme (Core Book p.163): its tags can be scratched for a
	 * Painful price, but it has no Quest or Promise to replace it by (p.192),
	 * so Scarring — and Grave, which a Miracle lessens to Scarring — take the
	 * Hero's own themes only.
	 * @param {string} [level]
	 */
	#sacrificeThemeItems(level = this.#sacrificeLevel) {
		if (!this.actor) return [];
		return this.actor.items.filter(
			(i) =>
				(i.type === "theme" && !i.system.isFellowship) ||
				(i.type === "story_theme" && storyThemeMaySacrifice(level)),
		);
	}

	#ensureSacrificeThemeSelected() {
		// Every level's cards are rendered, story themes hidden while the level
		// refuses them: a level switch toggles them without a re-render.
		const themes = this.#sacrificeThemeItems("painful").sort(
			(a, b) => a.sort - b.sort,
		);
		if (themes.length === 0) return [];
		// Never auto-select: the player names the theme they risk. Only drop a
		// choice that is gone, spent under Painful, or a story theme above it.
		const isPainful = this.#sacrificeLevel === "painful";
		const current = this.#sacrificeThemeItems().find(
			(t) => t.id === this.#sacrificeThemeId,
		);
		if (!current || (isPainful && isThemeSpent(current)))
			this.#sacrificeThemeId = null;
		const trackPips = (value, length = 3) =>
			Array.from({ length }, (_, i) => ({ filled: i < (value ?? 0) }));
		return themes.map((theme) => {
			const effects = [...theme.effects];
			const powerTags = effects
				.filter(
					(e) =>
						(e.type === "power_tag" || e.type === "fellowship_tag") &&
						!e.disabled &&
						!e.system?.isTitleTag,
				)
				.map((e) => ({ name: e.name, scratched: !!e.system?.isScratched }));
			const titleScratched = !!theme.system?.themeTag?.system?.isScratched;
			const spent = isThemeSpent(theme);
			const weaknessTags = effects
				.filter((e) => e.type === "weakness_tag" && !e.disabled)
				.map((e) => e.name);
			const specialImprovements = (theme.system?.specialImprovements ?? [])
				.filter((si) => si.isActive && (si.name || "").trim())
				.map((si) => si.name);
			const level = theme.system?.level || "";
			return {
				id: theme.id,
				name: theme.name,
				titleScratched,
				themebook: theme.system?.themebook || "",
				level,
				icon: level ? levelIcon(level) : null,
				levelLabel: level ? game.i18n.localize(`LITM.Terms.${level}`) : "",
				quest: theme.system?.quest?.description || "",
				powerTags,
				weaknessTags,
				specialImprovements,
				hasTags: powerTags.length + weaknessTags.length > 0,
				// A story theme has no Quest tracks or Improve (Core Book p.163).
				tracks:
					theme.type === "story_theme"
						? []
						: [
								{
									label: game.i18n.localize("LITM.Themes.abandon"),
									pips: trackPips(theme.system?.quest?.tracks?.abandon?.value),
								},
								{
									label: game.i18n.localize("LITM.Ui.improve"),
									pips: trackPips(
										theme.system?.improve?.value,
										CONFIG.litmv2.improveThreshold,
									),
								},
								{
									label: game.i18n.localize("LITM.Themes.milestone"),
									pips: trackPips(
										theme.system?.quest?.tracks?.milestone?.value,
									),
								},
							],
				spent,
				storyTheme: theme.type === "story_theme",
				storyThemeHidden:
					theme.type === "story_theme" &&
					!storyThemeMaySacrifice(this.#sacrificeLevel),
				selected: theme.id === this.#sacrificeThemeId,
			};
		});
	}

	#toggleTradePower(isTracked) {
		if (!this.element) return;
		// Acting Together resolves one roll for the whole group, so there is no
		// single roller to strike the hedge's bargain (p.157).
		const show =
			isTracked &&
			canEditTradePower({
				isOwner: this.isOwner,
				isGroupRoll: this.isGroupRoll,
			});
		const fieldset = this.element.querySelector(".litm--trade-power-fieldset");
		if (fieldset) fieldset.classList.toggle("hidden", !show);
		// Only the owner's Trade Power is real; every other client holds a
		// mirror of it. Clearing on `!show` alone zeroed that mirror on every
		// viewer render, and `#dispatchUpdate` sends it straight back — so a
		// helper contributing a tag, or the Narrator setting Might, silently
		// cancelled the roller's Hedge. Non-owners hide the row and touch
		// nothing.
		if (this.isOwner && !show && this.#tradePower !== 0) {
			this.#resetTradePower();
			this.#updateTotalPower();
		}
	}

	#handleTradePowerChange(target) {
		this.#cachedTotalPower = null;
		this.#tradePower = Number(target.value) || 0;
		// Update active state on trade power bar
		this.element
			.querySelectorAll(".litm--trade-power-bar .litm--roll-type-option")
			.forEach((label) => {
				const radio = label.querySelector("input[type='radio']");
				label.classList.toggle(
					"is-active",
					radio?.value === String(this.#tradePower),
				);
			});
		this.#updateTotalPower();
		this.#dispatchUpdate();
	}

	/** Put a radio group back on the value the dialog still holds, after a
	 *  change this client was not entitled to make. */
	#restoreRadio(name, value) {
		const radio = this.element?.querySelector(
			`input[name='${name}'][value='${value}']`,
		);
		if (radio) radio.checked = true;
	}

	#handleMightChange(target) {
		if (!this.canSetNarratorFields) {
			this.#restoreRadio("might", this.#might);
			return;
		}
		this.#setMight(Number(target.value) || 0);
	}

	/**
	 * The one way the Might changes on this client: the Classic scale, the
	 * Cards caption's ± and its picker. A group's Might adds up past ±6
	 * (Core Book "Groups"), so the bound is three full columns of the table.
	 * @param {number} value
	 */
	#setMight(value) {
		if (!this.canSetNarratorFields) return;
		this.#cachedTotalPower = null;
		this.#might = Math.max(-18, Math.min(18, Math.trunc(value) || 0));
		// Past ±6 the Classic scale lights its end, which reads the real value.
		const scale = classicMightScale(this.#might);
		this.element?.querySelectorAll(".litm--might-option").forEach((label) => {
			const radio = label.querySelector("input[type='radio']");
			const on = radio?.value === String(scale.radio);
			label.classList.toggle("is-active", on);
			if (radio && radio.name === "might")
				radio.checked = radio.value === String(scale.checked);
		});
		for (const el of this.element?.querySelectorAll("[data-might-end]") ?? [])
			el.textContent = el.dataset.mightEnd === "low" ? scale.low : scale.high;
		this.#updateTotalPower();
		this.#dispatchUpdate();
	}

	/** @type {HTMLElement|null} Cached by _onRender. */
	#totalPowerEl = null;
	/** @type {HTMLInputElement|null} Cached by _onRender. */
	#hedgeRadioEl = null;
	/** @type {HTMLInputElement|null} Cached by _onRender. */
	#cautionRadioEl = null;

	/**
	 * Fill the Cards footer's read-only chips from every chosen row on this
	 * client, masked rows included, so they follow each click without a
	 * re-render. Classic has no chip list and skips this.
	 */
	#refreshChips() {
		const list = this.element?.querySelector(".litm--roll-dialog-chips");
		if (!list) return;
		const rows = [
			...this.element.querySelectorAll(
				".litm--roll-dialog-tags-fieldset litm-super-checkbox",
			),
		]
			.filter((box) => box.getAttribute("value"))
			.map((box) => ({
				key: box.getAttribute("name"),
				name: box.getAttribute("aria-label"),
				type: box.dataset.type,
				state: box.getAttribute("value"),
				tier: Number(box.dataset.tier) || 0,
				narrator: !!box.closest(".is-narrator"),
			}));
		const tags = this.#buildTagsFromMap();
		// A picked tag can lose its row (scratched or switched off mid-roll) and
		// still count; give it a chip so the chips keep adding up to the total.
		// Its row is gone, so a player gets the masked name: fail closed.
		const shown = new Set(rows.map((r) => r.key));
		for (const tag of tags) {
			if (shown.has(tag.uuid)) continue;
			rows.push({
				key: tag.uuid,
				name: game.user.isGM ? tag.name : t("LITM.Ui.roll_concealed_tag"),
				type: tag.type,
				state: tag.state,
				tier: tag.value ?? 0,
				narrator: !!this.#selectionMap.get(tag.uuid)?.narrator,
			});
		}
		const counted = LitmRoll.powerBySource(tags, (tag) => tag.uuid);
		list.replaceChildren(
			...summarizeChips(rows, (key) => key in counted).map((chip) => {
				const li = document.createElement("li");
				li.className = `litm--roll-dialog-chip ${chip.value < 0 ? "is-negative" : "is-positive"}`;
				if (!chip.counted) {
					li.classList.add("is-uncounted");
					li.dataset.tooltip = t("LITM.Ui.roll_chip_not_counted");
				}
				if (chip.narrator) {
					const feather = document.createElement("i");
					feather.className = "fa-solid fa-feather";
					feather.setAttribute("aria-hidden", "true");
					li.append(feather);
				}
				const label = document.createElement("span");
				label.textContent = chip.label;
				const value = document.createElement("span");
				value.className = "litm--roll-dialog-chip-value";
				value.textContent = chip.value > 0 ? `+${chip.value}` : `${chip.value}`;
				li.append(label, value);
				return li;
			}),
		);
	}

	#updateTotalPower() {
		if (!this.element) return;
		this.#refreshChips();
		for (const el of this.element.querySelectorAll(
			"[data-update='mightValue']",
		))
			el.textContent = this.#might > 0 ? `+${this.#might}` : `${this.#might}`;
		for (const el of this.element.querySelectorAll("[data-update='mightName']"))
			el.textContent = mightName(this.#might);
		const mightButton = this.element.querySelector(
			".litm--might-value[data-sign]",
		);
		if (mightButton) {
			mightButton.dataset.sign = Math.sign(this.#might);
			mightButton.ariaLabel =
				`${t("LITM.Terms.might")}: ${mightButton.textContent.trim()} ${mightName(this.#might)}`.trim();
		}
		const totalPower = this.totalPower;
		const tabPowers = this.#tabPowers();
		for (const el of this.element.querySelectorAll("[data-tab-power]"))
			el.textContent = tabPowers[el.dataset.tabPower] ?? "";
		this.#totalPowerEl ??= this.element.querySelector(
			"[data-update='totalPower']",
		);
		this.#hedgeRadioEl ??= this.element.querySelector(
			"input[name='tradePower'][value='1']",
		);
		this.#cautionRadioEl ??= this.element.querySelector(
			"input[name='tradePower'][value='-1']",
		);

		if (this.#cautionRadioEl) {
			const canCaution = totalPower <= 2;
			this.#cautionRadioEl.disabled = !canCaution;
			this.#cautionRadioEl
				.closest(".litm--roll-type-option")
				?.classList.toggle("is-disabled", !canCaution);
			if (!canCaution && this.#tradePower === -1) this.#resetTradePower();
		}

		if (this.#hedgeRadioEl) {
			const canHedge = totalPower >= 2;
			this.#hedgeRadioEl.disabled = !canHedge;
			this.#hedgeRadioEl
				.closest(".litm--roll-type-option")
				?.classList.toggle("is-disabled", !canHedge);
			if (!canHedge && this.#tradePower === 1) this.#resetTradePower();
		}

		if (this.#totalPowerEl) {
			const trade = this.#tradePower;
			// A Sacrifice rolls 2d6 + its Secret Grace bonus, nothing else. The
			// player's total is hidden then, and must not hold the number either.
			if (this.type === "sacrifice")
				this.#totalPowerEl.textContent = game.user.isGM
					? this.#sacrificeBonus
					: "";
			else if (trade) {
				const rollPower = totalPower + trade;
				const spendPower = Math.max(totalPower - trade, 1);
				this.#totalPowerEl.innerHTML = `${totalPower} <span class="litm--trade-annotation">(${t("LITM.Terms.roll")}: ${rollPower >= 0 ? "+" : ""}${rollPower}, ${t("LITM.Ui.spend_power")}: ${spendPower})</span>`;
			} else {
				this.#totalPowerEl.textContent = totalPower;
			}
		}
	}

	#resetTradePower() {
		this.#cachedTotalPower = null;
		this.#tradePower = 0;
		const noneRadio = this.element.querySelector(
			"input[name='tradePower'][value='0']",
		);
		if (noneRadio) noneRadio.checked = true;
		this.element
			.querySelectorAll(".litm--trade-power-bar .litm--roll-type-option")
			.forEach((label) => {
				const radio = label.querySelector("input[type='radio']");
				label.classList.toggle("is-active", radio?.value === "0");
			});
	}

	async _createModerationRequest(data) {
		// Keep execution data intact, but persist the concealment policy before
		// the Narrator can remove a source from the sidebar while approving.
		data = { ...data, tags: LitmRoll.captureConcealment(data.tags) };
		const id = foundry.utils.randomID();
		const userId = game.user.id;
		const type = data.type || "quick";
		const isSacrifice = type === "sacrifice";
		// Sacrifice rolls are pure 2d6 — tags and Power don't contribute, so
		// the tooltip/total-power block is irrelevant on the moderation card.
		const preview = isSacrifice
			? null
			: buildRollPreview({
					tags: data.tags,
					modifier: data.modifier,
					might: data.might,
				});
		const actionName =
			this.rollName || this.actionDoc?.name || data.title || "";
		const sacrificeLevelLabel =
			isSacrifice && data.sacrificeLevel
				? t(`LITM.Ui.sacrifice_${data.sacrificeLevel}`)
				: "";
		const themeName =
			isSacrifice && data.sacrificeThemeId
				? this.actor?.items?.get(data.sacrificeThemeId)?.name || ""
				: "";
		const rollTypeLabel = data.spendHalf
			? t("LITM.Ui.camping_spend_half")
			: t(`LITM.Ui.roll_${type}`);
		await foundry.documents.ChatMessage.create({
			content: await foundry.applications.handlebars.renderTemplate(
				"systems/litmv2/templates/chat/moderation.html",
				{
					title: t("LITM.Ui.roll_moderation"),
					id: this.actor.id,
					rollId: id,
					type,
					isSacrifice,
					actionName,
					rollTypeLabel,
					sacrificeLevel: data.sacrificeLevel,
					sacrificeLevelLabel,
					sacrificeThemeId: data.sacrificeThemeId,
					themeName,
					name: this.actor.name,
					hasTooltipData: preview?.hasTooltipData ?? false,
					// Stored HTML is public even when its author is a GM.
					tooltipData: LitmRoll.maskTooltipData(preview?.tooltipData ?? {}, {
						isGM: false,
					}),
					totalPower: preview?.totalPower ?? 0,
				},
			),
			flags: { litmv2: { id, userId, data: { ...data, type } } },
		});
	}

	#syncState() {
		// Strip non-serializable AE references from selection entries
		const selections = [...this.#selectionMap].map(([id, entry]) => {
			const { effect, ...serializable } = entry;
			return [id, serializable];
		});
		return {
			actorId: this.actorId,
			selections,
			type: this.type,
			modifier: this.#modifier,
			might: this.#might,
			sacrificeBonus: this.#sacrificeBonus,
			tradePower: this.#tradePower,
			sacrificeLevel: this.#sacrificeLevel,
			sacrificeThemeId: this.#sacrificeThemeId,
			sacrificeStatusName: this.#sacrificeStatusName,
			sojournBonus: this.#sojournBonus,
			campPeriod: this.#campPeriod,
			// Shared so the way back from a Sacrifice survives the roller's
			// reload (a reseat adopts the table's view).
			moveBeforeSacrifice: this.#moveBeforeSacrifice,
			ownerId: this.ownerId,
			actionUuid: this.#actionUuid,
			title: this.rollName,
			narratorCall: this.#narratorCall,
			participantIds: this.#participantIds,
		};
	}

	#sendSync(sync) {
		if (!sync) return;
		Sockets.dispatch("updateRollDialog", {
			...this.#sync.view,
			actorId: this.actorId,
			sync,
		});
		// Each canonical draft the owner publishes is the one to keep.
		if (sync.kind === "snapshot") this.#persistDraft();
	}

	#dispatchUpdate() {
		if (this.localOnly || !this.#syncActive) return;
		this.#restorePresenceIfMissing();
		const state = this.#syncState();
		// Rendering can populate defaults (e.g. a sacrifice theme or Action
		// title). A viewer must never turn those local defaults into edits to
		// fields owned by another seat.
		for (const key of [
			"modifier",
			"tradePower",
			"sacrificeLevel",
			"sacrificeThemeId",
			"sacrificeStatusName",
			"sojournBonus",
			"campPeriod",
			"moveBeforeSacrifice",
			"ownerId",
			"narratorCall",
			"participantIds",
		]) {
			if (!this.isOwner) state[key] = this.#sync.view[key];
		}
		// Secret Grace is the Narrator's alone, called roll or not. A player's
		// client may only send the reset to 0 that `setType` makes as the move
		// changes.
		const graceReset =
			state.type !== this.#sync.view.type && state.sacrificeBonus === 0;
		if (!game.user.isGM && !graceReset)
			state.sacrificeBonus = this.#sync.view.sacrificeBonus;
		for (const key of ["type", "might"]) {
			// The explicit reaction entry point is allowed to change the move
			// even on a called roll, and so is the roller's Sacrifice switch
			// between Quick and Sacrifice. The radio handler still rejects
			// player edits.
			// The Sacrifice switch is the same rule as the move bar
			// (#canPickType): Sacrifice, or back to the move that was called.
			// Judged against the shared view, since this client's own `type`
			// has already changed.
			const view = this.#sync.view;
			const calledMove =
				view.type === "sacrifice"
					? (view.moveBeforeSacrifice ?? "quick")
					: view.type;
			const reaction =
				key === "type" && this.isOwner && this.type === "mitigate";
			const sacrificeSwitch =
				key === "type" &&
				this.canProposeSacrifice &&
				(state.type === "sacrifice" || state.type === calledMove);
			if (!this.canSetNarratorFields && !reaction && !sacrificeSwitch)
				state[key] = this.#sync.view[key];
		}
		if (!this.isOwner && !game.user.isGM) {
			state.actionUuid = this.#sync.view.actionUuid;
			state.title = this.#sync.view.title;
		}
		const message = this.#sync.edit(state, this.isOwner);
		if (this.isOwner) this.#applySyncState(this.#sync.view);
		this.#sendSync(message);
	}

	dispatchSync() {
		if (this.localOnly || !this.#syncActive) return;
		this.#dispatchUpdate();
		if (this.isOwner) this.#sendSync(this.#sync.snapshot());
	}

	/**
	 * The owner's client reloaded during a called roll and rejoined with an
	 * empty draft. Viewers still hold the roll; ask them for it rather than
	 * publish the empty one over the Narrator's move, Might and invocations.
	 */
	requestReseat() {
		if (this.localOnly || !this.isOwner) return;
		// Same-session edits can reach this fresh sync before any viewer answers,
		// and would otherwise make it refuse every answer. Armed on this exact
		// instance, so a replaced sync is never touched by the timer.
		const sync = this.#sync;
		sync.expectReseat();
		setTimeout(() => {
			if (!sync.awaitingReseat) return;
			// No Narrator answered: carry on with the draft restored from this
			// browser (or the call rebuilt from the flag), under a revision past every
			// answer seen, so viewers that opened blank or held older views
			// take it. Not into a roll that ended meanwhile.
			if (this.#sync === sync && this.#syncActive && this.isOwner) {
				sync.publishRestored();
				this.#sendSync(sync.snapshot());
			} else sync.abandonReseat();
		}, RESEAT_WINDOW_MS);
		Sockets.dispatch("requestRollDialogSync", {
			actorId: this.actorId,
			reseat: true,
		});
	}

	/** A viewer's answer to {@link requestReseat}: its last canonical view. */
	dispatchReseat() {
		if (
			this.localOnly ||
			this.isOwner ||
			!this.#syncActive ||
			!this.#sync.heard
		)
			return;
		this.#sendSync({
			kind: "reseat",
			revision: this.#sync.revision,
			state: this.#sync.state,
			session: this.#sync.session,
		});
	}

	/** Generation token for lifecycle sockets; null before a viewer's first sync. */
	get syncSession() {
		return this.#sync.session ?? (this.isOwner ? this.#sync.peerId : null);
	}

	matchesSyncSession(session) {
		return !session || !this.syncSession || session === this.syncSession;
	}

	invalidateSync() {
		if (this.#sync.session) this.#endedSyncSessions.add(this.#sync.session);
		this.#syncActive = false;
	}

	activateSync(session = null) {
		if (this.#syncActive) {
			// A late HUD join learns the generation from the presence flag before
			// its first snapshot, so a delayed close from the previous roll cannot
			// tear down the new one in that gap.
			if (session && !this.#sync.session) this.#sync.session = session;
			return;
		}
		this.#syncActive = true;
		this.#sync = new RollSync(
			this.#syncState(),
			foundry.utils.randomID(),
			session,
		);
	}

	async receiveUpdate(data) {
		if (this.localOnly || !this.#syncActive || data.actorId !== this.actorId)
			return;
		if (data.sync) {
			if (this.#endedSyncSessions.has(data.sync.session)) return;
			// Only the owner serializes edits; all other peers ignore proposals.
			if (data.sync.kind === "edit" && !this.isOwner) return;
			if (data.sync.kind === "reseat") {
				// Only an answer this owner asked for (requestReseat): an
				// unsolicited view would otherwise replace a fresh roll's draft.
				if (!this.isOwner || !this.#sync.awaitingReseat) return;
				const { ownerId: _stale, ...state } = data.sync.state ?? {};
				// The Narrator's answer is taken: it may carry edits made while
				// this client was away. A player's is not; the draft comes from
				// this browser (restoreDraft), and only its revision counts.
				if (this.#fromNarrator(data.senderId))
					this.#adoptReseat({ ...data.sync, state });
				else this.#sync.noteRevision(data.sync.revision);
				return;
			}
			if (
				data.sync.kind === "snapshot" &&
				data.senderId &&
				data.senderId !== this.ownerId
			)
				return;
			const response = this.#sync.receive(
				this.isOwner
					? this.#classifyHelpers(this.#authorizeEdit(data.sync, data.senderId))
					: data.sync,
				this.isOwner,
			);
			this.#applySyncState(this.#sync.view);
			this.#sendSync(response);
		} else {
			// No honest client sends this over the socket (every sync carries
			// `sync`); from another user it would overwrite any field, the seat
			// included. Only the Narrator's packets are taken.
			if (
				data.senderId &&
				data.senderId !== game.user.id &&
				!game.users.get(data.senderId)?.isGM
			)
				return;
			// Preserve the public partial-update API used by modules/macros.
			// An owner-side caller updates the canonical draft without replacing
			// its generation; dispatchSync() can then publish it to current peers.
			this.#applySyncState(data);
			if (this.isOwner) this.#sync.edit(this.#syncState(), true);
			else
				this.#sync = new RollSync(this.#syncState(), foundry.utils.randomID());
		}
		if (this.actor?.sheet?.rendered) this.actor.sheet.render();
		if (this.rendered) this.render();
	}

	#applySyncState({
		selections,
		type,
		modifier,
		might,
		sacrificeBonus,
		tradePower,
		sacrificeLevel,
		sacrificeThemeId,
		sacrificeStatusName,
		sojournBonus,
		campPeriod,
		moveBeforeSacrifice,
		ownerId,
		narratorCall,
		participantIds,
		actionUuid,
		title,
	}) {
		this.#cachedTotalPower = null;
		this.#syncVersion++;
		if (narratorCall !== undefined) this.#narratorCall = narratorCall;
		if (participantIds !== undefined)
			this.#participantIds = [...participantIds];
		if (type !== undefined) this.type = type;
		if (modifier !== undefined) this.#modifier = modifier;
		if (might !== undefined) this.#might = might;
		if (sacrificeBonus !== undefined) this.#sacrificeBonus = sacrificeBonus;
		if (tradePower !== undefined) this.#tradePower = tradePower;
		if (sacrificeLevel !== undefined) this.#sacrificeLevel = sacrificeLevel;
		if (sacrificeThemeId !== undefined)
			this.#sacrificeThemeId = sacrificeThemeId;
		if (sacrificeStatusName !== undefined)
			this.#sacrificeStatusName = sacrificeStatusName;
		if (sojournBonus !== undefined) this.#sojournBonus = sojournBonus;
		if (campPeriod !== undefined) this.#campPeriod = campPeriod;
		if (moveBeforeSacrifice !== undefined)
			this.#moveBeforeSacrifice = moveBeforeSacrifice;
		if (ownerId !== undefined) this.ownerId = ownerId;
		if (actionUuid !== undefined && actionUuid !== this.#actionUuid) {
			this.#actionUuid = actionUuid;
			this.#actionDoc = null;
		}
		if (title !== undefined) this.rollName = title;
		if (selections) this.#selectionMap = new Map(selections);
	}
}
