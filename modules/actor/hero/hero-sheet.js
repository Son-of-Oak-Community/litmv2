import { relationshipTagEffect } from "../../active-effects/effect-factories.js";
import {
	effectToPlain,
	isEffectVisible,
	resolveEffect,
} from "../../active-effects/effect-queries.js";
import { scratchTag } from "../../active-effects/scratchable-mixin.js";
import { ActionsApp } from "../../apps/actions-app.js";
import { NotesDialog } from "../../apps/notes-dialog.js";
import { findBurnedSelection } from "../../apps/roll/burn-cap.js";
import { awaitingNarrator } from "../../apps/roll/moderation.js";
import {
	blockPlayerInitiatedRoll,
	canUserInitiateRoll,
} from "../../apps/roll/roll-pipeline.js";
import { requestRollFromNarrator } from "../../apps/roll/roll-request.js";
import { ThemeBrowser } from "../../apps/theme-browser.js";
import { applyThemeTemplate } from "../../apps/theme-template.js";
import { LitmActorSheet } from "../../sheets/base-actor-sheet.js";
import { FLAGS } from "../../system/config.js";
import { LitmSettings } from "../../system/settings.js";
import { enrichHTML, transferBackpackTags } from "../../utils.js";

/**
 * Extract and remove `newRelationship.<actorId>` keys from submit data,
 * returning an array of relationship tag effect creation data.
 */
function extractNewRelationships(submitData) {
	const effects = [];
	for (const key of Object.keys(submitData)) {
		if (!key.startsWith("newRelationship.")) continue;
		const name = submitData[key]?.trim();
		delete submitData[key];
		if (!name) continue;
		const targetId = key.slice("newRelationship.".length);
		effects.push(relationshipTagEffect({ name, targetId }));
	}
	return effects;
}

/**
 * Hero sheet for Legend in the Mist
 * Represents player characters with themes, tags, and progression
 */
export class HeroSheet extends LitmActorSheet {
	/** @override */
	static DEFAULT_OPTIONS = {
		classes: ["litm", "litm-hero-sheet"],
		tag: "form",
		actions: {
			openRollDialog: HeroSheet.#onOpenRollDialog,
			openActionsApp: HeroSheet.#onOpenActionsApp,
			addStoryTag: LitmActorSheet._onAddStoryTag,
			addStoryTheme: LitmActorSheet._onAddStoryTheme,
			addMomentOfFulfillment: HeroSheet.#onAddMomentOfFulfillment,
			removeMomentOfFulfillment: HeroSheet.#onRemoveMomentOfFulfillment,
			openSecretGrace: HeroSheet.#onOpenSecretGrace,
			removeEffect: LitmActorSheet._onRemoveEffect,
			toggleEffectVisibility: LitmActorSheet._onToggleEffectVisibility,
			scratchTag: HeroSheet.#onScratchTag,
			selectTag: HeroSheet.#onSelectTag,
			toggleTagActive: HeroSheet.#onToggleTagActive,
			editItem: LitmActorSheet._onEditItem,
			removeItem: LitmActorSheet._onRemoveItem,
			viewActor: HeroSheet.#onViewActor,
			adjustProgress: LitmActorSheet._onAdjustProgress,
			openThemeAdvancement: HeroSheet.#onOpenThemeAdvancement,
			openThemeEvolution: HeroSheet.#onOpenThemeEvolution,
			toggleTier: { handler: HeroSheet.#onToggleTier, buttons: [0, 2] },
			openCamping: HeroSheet.#onOpenCamping,
			browseThemes: HeroSheet.#onBrowseThemes,
			editNotes: HeroSheet.#onEditNotes,
		},
		form: {
			handler: HeroSheet.#onSubmitForm,
			submitOnChange: true,
			closeOnSubmit: false,
		},
		window: {
			icon: "fa-solid fa-user-shield",
			resizable: true,
		},
		dragDrop: [{ dropSelector: null }],
	};

	/** @override */
	static PARTS = {
		header: { template: "systems/litmv2/templates/parts/header.html" },
		description: {
			template: "systems/litmv2/templates/parts/description.html",
		},
		actions: { template: "systems/litmv2/templates/parts/play-actions.html" },
		content: {
			template: "systems/litmv2/templates/actor/hero-content.html",
			templates: [
				"systems/litmv2/templates/partials/edit-theme-tags-activatable.html",
				"systems/litmv2/templates/partials/icon-fellowship-hint.html",
				"systems/litmv2/templates/partials/hidden-toggle.html",
				"systems/litmv2/templates/partials/hero-relationships.html",
			],
		},
	};

	static PLAY_CONTENT_TEMPLATE =
		"systems/litmv2/templates/actor/hero-play-content.html";

	/**
	 * The actions PART is only meaningful in play mode (Roll / Actions /
	 * Sacrifice launchers). In edit mode we swap to an empty stub rather
	 * than deleting the part — Foundry's _replaceHTML only touches parts
	 * present in the new render result, so a removed part leaves an
	 * orphan DOM element from the prior render.
	 * @override
	 */
	_configureRenderParts(options) {
		const parts = super._configureRenderParts(options);
		if (this._isEditMode && parts.actions) {
			parts.actions = {
				template: "systems/litmv2/templates/parts/empty.html",
			};
		}
		return parts;
	}

	/**
	 * Inline camping button in the window header. V14's `window.controls`
	 * array is dropdown-only, so frame extension is the supported way to
	 * add an inline header button; the frame's click delegation routes
	 * `data-action` to the actions map.
	 * @override
	 */
	async _renderFrame(options) {
		const frame = await super._renderFrame(options);
		const close = frame.querySelector(".window-header [data-action='close']");

		// Theme browser: an edit-mode tool for setting a Hero's themes up.
		// The frame renders once, so _onRender shows it in edit mode only.
		if (this.document.isOwner) {
			const label = game.i18n.localize("LITM.Ui.theme_browser_browse");
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "header-control icon fa-solid fa-book-open";
			btn.dataset.action = "browseThemes";
			btn.dataset.tooltip = label;
			btn.setAttribute("aria-label", label);
			close.insertAdjacentElement("beforebegin", btn);
		}

		// Camping button falls back here when fellowship is disabled (no
		// fellowship sheet to host it). GM-only since the scene is a GM tool.
		if (game.user.isGM && !LitmSettings.useFellowship) {
			const campLabel = game.i18n.localize("LITM.Ui.camping_open");
			const campBtn = document.createElement("button");
			campBtn.type = "button";
			campBtn.className = "header-control icon fa-solid fa-campground";
			campBtn.dataset.action = "openCamping";
			campBtn.dataset.tooltip = campLabel;
			campBtn.setAttribute("aria-label", campLabel);
			close.insertAdjacentElement("beforebegin", campBtn);
		}

		return frame;
	}

	/** @override */
	async _onRender(context, options) {
		await super._onRender(context, options);
		const browse = this.window?.header?.querySelector?.(
			"[data-action='browseThemes']",
		);
		if (browse) browse.hidden = !this._isEditMode;
	}

	/**
	 * Re-shape one of this Hero's themes from a kit or a themebook, after a
	 * confirmation. Setup, not evolution: no Promise, no nascent counter.
	 * @param {Item} theme   One of this Hero's themes
	 * @param {Item} source  A `theme` (kit) or `themebook` item
	 */
	async #replaceThemeWith(theme, source) {
		const confirmed = await foundry.applications.api.DialogV2.confirm({
			window: {
				title: game.i18n.localize("LITM.Ui.theme_browser_replace_title"),
			},
			content: `<p>${game.i18n.format("LITM.Ui.theme_browser_replace_body", {
				current: foundry.utils.escapeHTML(theme.name),
				source: foundry.utils.escapeHTML(source.name),
			})}</p>`,
		});
		if (!confirmed) return false;
		return applyThemeTemplate({ theme, source });
	}

	/**
	 * Open the theme browser. Cards drag onto a theme card to replace it; the
	 * pick button asks which theme to replace, for a keyboard.
	 */
	static #onBrowseThemes(_event, _target) {
		const Browser = game.litmv2?.ThemeBrowser ?? ThemeBrowser;
		new Browser({
			isFellowship: false,
			pickLabel: game.i18n.localize("LITM.Ui.theme_browser_use"),
			subtitle: game.i18n.localize("LITM.Ui.theme_browser_sheet_hint"),
			onPick: async (entry) => {
				const themes = this.document.items.filter(
					(i) => i.type === "theme" && !i.system.isFellowship,
				);
				// Nothing to replace yet: add it through the drop handler, so it is
				// refused (Fellowship theme, themebook, limit) as a drop would be.
				if (!themes.length) {
					// A themebook re-shapes one of the Hero's themes, and there is none
					// yet: the drop's refusal would point at themes that don't exist.
					if (entry.kind === "book") {
						ui.notifications.warn(
							game.i18n.localize("LITM.Ui.warn_themebook_no_theme"),
						);
						return false;
					}
					const source = await foundry.utils.fromUuid(entry.uuid);
					if (!source) return false;
					const created = await this._onDropItem(new Event("drop"), source);
					return Array.isArray(created) && created.length > 0;
				}
				const options = themes
					.map(
						(th, ix) =>
							`<label class="flexrow gap-sm"><input type="radio" name="themeId" value="${th.id}" ${ix === 0 ? "checked" : ""} /><span>${foundry.utils.escapeHTML(th.name)}</span></label>`,
					)
					.join("");
				const themeId = await foundry.applications.api.DialogV2.prompt({
					window: {
						title: game.i18n.localize("LITM.Ui.theme_browser_which_title"),
					},
					content: `<fieldset class="flexcol gap-sm">${options}</fieldset>`,
					ok: {
						label: game.i18n.localize("LITM.Ui.theme_browser_use"),
						callback: (_ev, button) =>
							button.form.querySelector("input[name='themeId']:checked")?.value,
					},
					rejectClose: false,
				});
				const theme = themeId ? this.document.items.get(themeId) : null;
				const source = theme ? await foundry.utils.fromUuid(entry.uuid) : null;
				if (!theme || !source) return false;
				return (await this.#replaceThemeWith(theme, source)) !== false;
			},
		}).render(true);
	}

	/**
	 * Actions browser app instance
	 * @type {ActionsApp}
	 * @private
	 */
	#actionsApp = null;

	/**
	 * Get or create the Actions browser app instance.
	 * @returns {ActionsApp}
	 */
	get actionsApp() {
		if (!this.#actionsApp) {
			this.#actionsApp = new ActionsApp({ actor: this.document });
		}
		return this.#actionsApp;
	}

	static async #onOpenActionsApp() {
		const app = this.actionsApp;
		if (app.rendered) app.close();
		else app.render(true);
	}

	static #onOpenCamping() {
		game.litmv2?.LitmCampingScene?.open();
	}

	/**
	 * Open the hero's notes in a rich-text dialog and save them on confirm.
	 * @this {HeroSheet}
	 */
	static async #onEditNotes() {
		// The button is hidden too; this also stops a stale one on a now-locked hero.
		if (!this.isEditable) return;
		// The uuid, not the id: unlinked tokens of one Hero share its id.
		const id = `litm-notes-${this.document.uuid.replaceAll(".", "-")}`;
		// A fixed id would otherwise stack a second dialog with a duplicate DOM id.
		const open = foundry.applications.instances.get(id);
		if (open) return open.bringToFront();
		const { escapeHTML } = foundry.utils;
		const result = await NotesDialog.input({
			id,
			window: {
				title: `${game.i18n.localize("LITM.Ui.notes")}: ${this.document.name}`,
				icon: "fa-solid fa-feather-pointed",
			},
			classes: ["litm--notes-dialog"],
			position: { width: 560 },
			content: `<prose-mirror name="notes" data-document-uuid="${this.document.uuid}" value="${escapeHTML(this.document.system.notes)}"></prose-mirror>`,
			ok: { label: game.i18n.localize("LITM.Ui.notes_save") },
			rejectClose: false,
		});
		if (result) await this.document.update({ "system.notes": result.notes });
	}

	/** @override */
	async _prepareContext(options) {
		const context = await super._prepareContext(options);

		const enriched = await this._enrichFields("description");

		const mofContext = await this.#prepareMoFContext();

		const themes = this.document.system.themes.map(({ theme }) =>
			this._prepareThemeData(theme),
		);

		const { hasFellowship, fellowship, fellowshipActor, storyThemes } =
			this.#prepareFellowshipContext();

		await this.#prepareSpecialImprovements(themes, fellowship);

		const backpackItem = this.document.system.backpackItem;
		const backpack = backpackItem
			? {
					name: backpackItem.name,
					id: backpackItem.id,
					tags: backpackItem.system.tags.filter(isEffectVisible),
				}
			: null;

		const statuses = this.system.statusEffects.filter(isEffectVisible);

		const relationshipEntries = hasFellowship
			? this._prepareRelationshipEntries()
			: [];
		const relationshipVisible = relationshipEntries.filter((entry) =>
			entry.tag.trim(),
		);
		// Their Hero was deleted: listed so they can be removed, never rolled.
		const lostRelationships = hasFellowship
			? this.system.lostRelationships.map((e) => ({
					effectId: e.id,
					tag: e.name,
				}))
			: [];

		const fields = this.document.schema.getField("system");

		return {
			...context,
			system: this.system,
			namePlaceholder: game.i18n.localize("LITM.Ui.hero_name"),
			legendClass: "litm-banner theme-card__book",
			headerFields: [
				{
					id: `${this.document._id}-system-promise`,
					label: "LITM.Hero.promise",
					name: "system.promise",
					type: "number",
					value: this.document._source.system.promise,
					min: "0",
					max: "5",
					step: "1",
				},
			],
			enriched,
			fields,
			themes,
			hasFellowship,
			fellowship,
			fellowshipActorId: hasFellowship ? (fellowshipActor?.id ?? null) : null,
			storyThemes,
			backpack,
			statuses,
			// The Secret Grace is the Narrator's alone (Vol. II p.78).
			showSecretGrace: game.user.isGM,
			relationshipEntries,
			relationshipVisible,
			lostRelationships,
			...mofContext,
			limit: this.system.limit,
			showCamping: game.user.isGM && !LitmSettings.useFellowship,
			// The Roll button is always there. Where the table routes every roll
			// through the Narrator it asks for one instead of opening the dialog
			// — hiding it left the player with no way to say "I'd like to roll",
			// and it was the only button in this row that vanished. One value,
			// not two that can disagree: the template swaps its own label off it.
			rollButtonAsksNarrator: !canUserInitiateRoll(),
		};
	}

	/**
	 * Prepare moments of fulfillment with enriched descriptions.
	 * @returns {Promise<object>}
	 */
	async #prepareMoFContext() {
		const momentsOfFulfillment = Array.isArray(this.system.mof)
			? this.system.mof
			: [];

		// Render newest-first so a freshly-added moment lands next to the
		// add button instead of at the bottom of the list. The form name
		// still references the underlying array index (`idx`) so the data
		// shape stays append-only.
		const momentOfFulfillmentEntries = (
			await Promise.all(
				momentsOfFulfillment.map(async (moment, idx) => {
					const description = moment.description ?? "";
					return {
						idx,
						name: moment.name ?? "",
						description,
						enrichedDescription: await enrichHTML(description, this.document),
					};
				}),
			)
		).reverse();
		const momentOfFulfillmentVisible = momentOfFulfillmentEntries.filter(
			(moment) =>
				(moment.name ?? "").trim() || (moment.description ?? "").trim(),
		);

		return {
			momentsOfFulfillment,
			momentOfFulfillmentEntries,
			momentOfFulfillmentVisible,
		};
	}

	/**
	 * Prepare fellowship actor data, theme, and merged story themes.
	 * @returns {object}
	 */
	#prepareFellowshipContext() {
		const hasFellowship = LitmSettings.useFellowship;
		let fellowship = {};
		let fellowshipActor = null;

		if (hasFellowship) {
			fellowshipActor = this.system.fellowshipActor;
			if (fellowshipActor) {
				const fellowshipTheme = fellowshipActor.system.theme;
				fellowship = {
					actorId: fellowshipActor.id,
					actorName: fellowshipActor.name,
					hasTheme: !!fellowshipTheme,
				};
				if (fellowshipTheme) {
					const data = this._prepareThemeData(fellowshipTheme);
					fellowship = {
						...fellowship,
						name: fellowshipTheme.name,
						_id: fellowshipTheme.id,
						id: fellowshipTheme.id,
						img: fellowshipTheme.img,
						levelLabel: data.levelLabel,
						levelIcon: data.levelIcon,
						themeTag: data.themeTag,
						system: data.system,
					};
				}
			}
		}

		const storyThemes = this.#prepareStoryThemes(
			hasFellowship,
			fellowshipActor,
		);

		return { hasFellowship, fellowship, fellowshipActor, storyThemes };
	}

	/**
	 * Build the merged list of story-theme render objects for hero + fellowship.
	 * Called once per _prepareContext cycle; consolidates the two item filters.
	 * @param {boolean} hasFellowship
	 * @param {Actor|null} fellowshipActor
	 * @returns {object[]}
	 */
	#prepareStoryThemes(hasFellowship, fellowshipActor) {
		const ownItems = this.document.system.storyThemes.map(({ theme }) => theme);
		const fellowshipItems =
			hasFellowship && fellowshipActor
				? fellowshipActor.items
						.filter((i) => i.type === "story_theme")
						.sort((a, b) => a.sort - b.sort)
				: [];
		const fellowshipIds = new Set(fellowshipItems.map((i) => i.id));
		return [...ownItems, ...fellowshipItems].map((i) => {
			const data = this._prepareThemeData(i);
			data.isFellowship = fellowshipIds.has(data._id);
			return data;
		});
	}

	/**
	 * Enrich special improvement descriptions and filter inactive ones in play mode.
	 * Mutates theme and fellowship objects in place.
	 * @param {object[]} themes
	 * @param {object} fellowship
	 */
	async #prepareSpecialImprovements(themes, fellowship) {
		const themebookCache = new Map();
		for (const theme of themes)
			await this._prepareThemeImprovements(theme, themebookCache);
		if (fellowship.hasTheme)
			await this._prepareThemeImprovements(fellowship, themebookCache);
	}

	/* -------------------------------------------- */
	/*  Event Handlers & Actions                    */
	/* -------------------------------------------- */

	/**
	 * Open the roll dialog
	 * @param {Event} event        The triggering event
	 * @param {HTMLElement} target The target element
	 * @static
	 * @protected
	 */
	static async #onSubmitForm(event, form, formData) {
		const submitData = formData.object;
		const newEffects = extractNewRelationships(submitData);
		const toDelete = HeroSheet.#cleanupEmptyRelationships(
			this.document,
			submitData,
		);

		await LitmActorSheet._onSubmitActorForm.call(this, event, form, formData);
		if (newEffects.length) {
			await this.document.createEmbeddedDocuments("ActiveEffect", newEffects);
		}
		if (toDelete.length) {
			await this.document.deleteEmbeddedDocuments("ActiveEffect", toDelete);
		}
	}

	static #onOpenRollDialog(_event, _target) {
		// Where the player may not start a roll, the button raises a hand
		// instead. `R` does the same — it is the same gesture on a keyboard.
		if (!canUserInitiateRoll()) return requestRollFromNarrator(this.actor);
		// If the dialog was previously opened in sacrifice mode and then
		// cancelled, the instance still has type="sacrifice". Clicking the
		// regular Roll button should bring the user back to a standard roll —
		// preserve "tracked"/"mitigate" preferences, but clear sacrifice.
		// Gate on hasRollDialog so we don't spawn an instance just to check.
		// A camp action locks the move bar, so `setType` can't leave it. One
		// waiting for the Narrator is left alone: a rejection reopens it.
		if (this.hasRollDialog) {
			const dialog = this.rollDialogInstance;
			if (dialog.type === "campAction") {
				if (awaitingNarrator(this.actor.id, "campAction")) {
					ui.notifications?.info(
						game.i18n.localize("LITM.Ui.camping_launch_roll_pending"),
					);
					return;
				}
				dialog.leaveCampAction();
			} else if (dialog.type === "sacrifice") dialog.setType("quick");
		}
		this.renderRollDialog();
	}

	/**
	 * Find relationship effects with empty names and mark them for deletion.
	 * @param {Actor} actor - The hero actor document
	 * @param {object} submitData - The form submission data (mutated)
	 * @returns {string[]} Array of effect IDs to delete
	 */
	static #cleanupEmptyRelationships(actor, submitData) {
		const toDelete = [];
		const relationshipIds = new Set(
			actor.system.relationships.map((e) => e.id),
		);
		for (const key of Object.keys(submitData)) {
			const match = key.match(/^effects\.(.+)\.name$/);
			if (!match) continue;
			const id = match[1];
			if (!relationshipIds.has(id)) continue;
			if (!submitData[key]?.trim()) {
				toDelete.push(id);
				delete submitData[key];
			}
		}
		return toDelete;
	}

	_prepareRelationshipEntries() {
		const heroActors = (game.actors ?? []).filter(
			(a) => a.type === "hero" && a.id !== this.document.id,
		);
		const existing = this.system.relationships;
		return heroActors
			.map((actor) => {
				const effect = existing.find((e) => e.system.targetId === actor.id);
				return {
					actorId: actor.id,
					name: actor.name,
					img: actor.img,
					tag: effect?.name ?? "",
					isScratched: effect?.system?.isScratched ?? false,
					effectId: effect?.id ?? null,
				};
			})
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	_buildAllRollTags() {
		return this.system.allRollTags.map(effectToPlain);
	}

	/**
	 * Create a new story theme item on this hero and open its sheet.
	 * @private
	 */
	/**
	 * Add a moment of fulfillment entry
	 * @private
	 */
	static async #onAddMomentOfFulfillment() {
		await this.document.system.recordMomentOfFulfillment();
	}

	static #onOpenSecretGrace() {
		game.litmv2.SecretGraceApp.open(this.document);
	}

	/**
	 * Remove a moment of fulfillment entry
	 * @param {Event} _event        The triggering event
	 * @param {HTMLElement} target  The target element
	 * @private
	 */
	static async #onRemoveMomentOfFulfillment(_event, target) {
		const index = Number(target.dataset.index);
		if (!Number.isFinite(index)) return;
		const moments = foundry.utils.deepClone(this.system.mof ?? []);
		moments.splice(index, 1);
		await this.document.update({ "system.mof": moments });
	}

	/**
	 * Select/deselect a tag for rolling
	 * @param {Event} event        The triggering event
	 * @param {HTMLElement} target The target element
	 * @private
	 */
	static async #onSelectTag(event, target) {
		// Prevent double clicks
		if (event.detail > 1) return;
		if (!this.document.isOwner) return;

		const actionTarget = target.closest?.("[data-tag-id]") ?? target;
		const tagId = actionTarget.dataset.tagId || actionTarget.dataset.id;
		if (!tagId) return;

		const tagFromSystem = this._buildAllRollTags().find((e) => e.id === tagId);
		const tagKey = tagFromSystem?.uuid ?? tagId;
		const sel = this.rollDialogInstance.getSelection(tagKey);
		const isWeaknessTag =
			(tagFromSystem?.type ?? actionTarget.dataset.tagType) === "weakness_tag";
		const isScratched = tagFromSystem?.system?.isScratched ?? false;
		const selected = !!sel.state;

		// Scratch/unscratch tag without rolling (alt-click)
		if (event.altKey) {
			if (!tagFromSystem?.system?.toggleScratch) return;
			const effect = resolveEffect(tagFromSystem.id, this.document, {
				fellowship: true,
			});
			if (!effect) return;
			await scratchTag(this.document, effect);
			return;
		}

		// The play sheet has its own click route, separate from
		// selectTagForRoll. Gate instigation here too, but leave an existing
		// roll and alt-click scratch bookkeeping available.
		if (
			!this.rollDialogInstance.rendered &&
			!this.document.getFlag("litmv2", FLAGS.rollDialogOwner) &&
			blockPlayerInitiatedRoll()
		)
			return;

		// Can't select scratched tags, except weakness tags
		if (!selected && isScratched && !isWeaknessTag) return;

		// Add or remove the tag from the roll
		if (selected) {
			this.rollDialogInstance.setCharacterTagState(tagKey, "");
		} else {
			const allowedRaw =
				!game.user.isGM && tagFromSystem?.system?.playerAllowedStates
					? tagFromSystem.system.playerAllowedStates
					: (tagFromSystem?.system?.allowedStates ?? ",positive");
			const states = allowedRaw.split(",");
			// Shift-click is "burn this tag" — jump straight to scratched when
			// the cycle allows it, regardless of where it sits in the order.
			// Falling back to the final cycle entry preserves the prior
			// behaviour for tags without scratched (e.g. weakness flips).
			const nextState = event.shiftKey
				? states.includes("scratched")
					? "scratched"
					: states[states.length - 1]
				: states[1];
			// Burn cap (p.158): refuse a second burn from the sheet, mirroring the
			// roll dialog. Leave the tag untouched rather than silently swallowing
			// the burn into a different state.
			if (
				nextState === "scratched" &&
				findBurnedSelection(this.rollDialogInstance.selections, tagKey)
			) {
				ui.notifications.warn(game.i18n.localize("LITM.Ui.burn_cap_warning"));
				return;
			}
			this.rollDialogInstance.setCharacterTagState(tagKey, nextState);
		}

		// Open the roll dialog if not already open, otherwise re-render it
		if (!this.rollDialogInstance.rendered) {
			this.renderRollDialog();
		} else {
			this.rollDialogInstance.render();
		}
		this.render();
	}

	/**
	 * Toggle scratch state of a play-mode tag
	 * @param {Event} event        The triggering event
	 * @param {HTMLElement} target The target element
	 * @private
	 */
	static async #onScratchTag(_event, target) {
		const effectId =
			target.closest("[data-effect-id]")?.dataset.effectId ??
			target.dataset.tagId;
		if (!effectId) return;
		const effect = resolveEffect(effectId, this.document, { fellowship: true });
		if (!effect) return;
		await scratchTag(this.document, effect);
	}

	/**
	 * Toggle the active state of a power, weakness, or backpack tag in edit mode.
	 * Handles backpack story_tag effects locally, delegates the rest to super.
	 * @param {Event} event        The triggering event
	 * @param {HTMLElement} target The target element
	 * @private
	 */
	static async #onToggleTagActive(event, target) {
		const actionTarget = target.closest?.("[data-tag-id]") ?? target;
		if (actionTarget.dataset.tagType === "backpack") {
			return this._toggleEffect(event, target, (e) => e.type === "story_tag");
		}
		return LitmActorSheet._onToggleTagActive.call(this, event, target);
	}

	/**
	 * View an actor sheet
	 * @param {Event} event        The triggering event
	 * @param {HTMLElement} target The target element
	 * @private
	 */
	static #onViewActor(_event, target) {
		const actorId = target.dataset.actorId;
		if (!actorId) return;
		const actor = game.actors.get(actorId);
		actor?.sheet.render(true);
	}

	/**
	 * Open theme advancement modal for a theme
	 * @param {Event} event        The triggering event
	 * @param {HTMLElement} target The target element
	 * @private
	 */
	static async #onToggleTier(event, target) {
		const effectId = target.closest("[data-effect-id]")?.dataset.effectId;
		if (!effectId) return;
		const effect = resolveEffect(effectId, this.document);
		if (effect?.type !== "status_tag") return;

		// Right-click reduces the highest filled tier by 1 (legacy contextmenu behavior).
		if (event.button === 2) {
			event.preventDefault();
			return effect.system.reduceTier(1);
		}

		const tier = Number.parseInt(target.dataset.tier, 10);
		if (!Number.isFinite(tier)) return;
		await effect.system.toggleTier(tier);
	}

	static #onOpenThemeAdvancement(_event, target) {
		const item = this.resolveItem(target);
		if (!item) return;

		const fellowshipEl = target.closest("[data-fellowship-actor-id]");
		const actorId =
			fellowshipEl?.dataset?.fellowshipActorId ?? this.document.id;

		new game.litmv2.ThemeAdvancementApp({
			actorId,
			themeId: item.id,
		}).render(true);
	}

	static #onOpenThemeEvolution(_event, target) {
		const item = this.resolveItem(target);
		if (!item) return;

		const fellowshipEl = target.closest("[data-fellowship-actor-id]");
		const actorId =
			fellowshipEl?.dataset?.fellowshipActorId ?? this.document.id;

		new game.litmv2.ThemeEvolutionWizard({
			actorId,
			themeId: item.id,
		}).render(true);
	}

	/**
	 * Resolve an item from the hero or a linked fellowship actor
	 * @param {HTMLElement} element An element inside the item container
	 * @returns {Item|null}
	 * @private
	 */
	/** @override */
	resolveItem(element) {
		const fellowshipEl = element.closest("[data-fellowship-actor-id]");
		if (fellowshipEl) {
			const itemEl =
				element.closest("[data-item-id]") ?? element.closest(".item");
			const itemId = itemEl?.dataset?.itemId ?? itemEl?.dataset?.id;
			if (!itemId) return null;
			const actor = game.actors.get(fellowshipEl.dataset.fellowshipActorId);
			return actor?.items.get(itemId) ?? null;
		}
		return super.resolveItem(element);
	}

	/* -------------------------------------------- */
	/*  Drag & Drop                                 */
	/* -------------------------------------------- */

	/** @override */
	async _onDropItem(event, item) {
		if (this.actor.uuid === item.parent?.uuid) {
			return this._onSortItem(event, item);
		}

		// A kit or themebook dropped onto one of this Hero's theme cards, in
		// edit mode, re-shapes that theme in place: a Hero starts with every
		// theme slot filled, so there is nowhere to add one.
		const card = event.target?.closest?.(".theme-card[data-item-id]");
		const target = card ? this.document.items.get(card.dataset.itemId) : null;
		if (
			this._isEditMode &&
			target?.type === "theme" &&
			!target.system.isFellowship &&
			(item.type === "theme" || item.type === "themebook")
		) {
			return this.#replaceThemeWith(target, item);
		}

		const refuseCreationKit = () =>
			ui.notifications.warn(
				game.i18n.localize("LITM.Ui.warn_hero_drop_creation_kit"),
			);
		const handlers = {
			theme: () => {
				if (item.system.isFellowship) {
					return ui.notifications.warn(
						game.i18n.localize("LITM.Ui.warn_fellowship_use_actor"),
					);
				}
				const numThemes = this.document.items.filter(
					(i) => i.type === "theme" && !i.system.isFellowship,
				).length;
				if (numThemes >= (CONFIG.litmv2?.themeLimit ?? 4)) {
					return ui.notifications.warn(
						game.i18n.localize("LITM.Ui.warn_theme_limit"),
					);
				}
				return this.document.createEmbeddedDocuments("Item", [item.toObject()]);
			},
			story_theme: () =>
				this.document.createEmbeddedDocuments("Item", [item.toObject()]),
			backpack: () => {
				const numBackpacks = this.document.items.filter(
					(i) => i.type === "backpack",
				).length;
				if (numBackpacks >= 1) return this.#handleLootDrop(item);
				return this.document.createEmbeddedDocuments("Item", [item.toObject()]);
			},
			// Foundry would embed these as items the Hero sheet never shows.
			themebook: refuseCreationKit,
			trope: refuseCreationKit,
		};

		const handler = handlers[item.type];
		if (handler) return handler();
		return super._onDropItem(event, item);
	}

	/**
	 * Handle dropping a backpack when one already exists (loot transfer)
	 * @param {Item} item The backpack item being dropped
	 * @private
	 */
	async #handleLootDrop(item) {
		// A hidden tag isn't offered to a player, so it stays with the dropped
		// backpack; the Narrator, who sees it, can still take it.
		const tags = item.system.tags.filter(isEffectVisible);
		const content = await foundry.applications.handlebars.renderTemplate(
			"systems/litmv2/templates/apps/loot-dialog.html",
			{
				contents: tags,
				cssClass: "litm--loot-dialog",
			},
		);
		const chosenLoot = await foundry.applications.api.DialogV2.prompt({
			window: { title: game.i18n.localize("LITM.Ui.item_transfer_title") },
			content,
			ok: {
				icon: "fas fa-check",
				label: game.i18n.localize("LITM.Terms.transfer"),
				callback: (_event, button) => {
					return Array.from(
						button.form.querySelectorAll("input[type=checkbox]:checked"),
					).map((el) => el.value);
				},
			},
		});

		if (!chosenLoot?.length) return;

		const backpack = this.document.system.backpackItem;

		if (!backpack) {
			ui.notifications.error(game.i18n.localize("LITM.Ui.error_no_backpack"));
			return;
		}

		const transferredNames = item.effects
			.filter((e) => chosenLoot.includes(e.id))
			.map((e) => e.name);

		await transferBackpackTags(item, backpack, chosenLoot);

		ui.notifications.info(
			game.i18n.format("LITM.Ui.item_transfer_success", {
				items: transferredNames.join(", "),
			}),
		);

		backpack.sheet.render(true);
	}

	/* -------------------------------------------- */
	/*  Helper Methods                              */
	/* -------------------------------------------- */

	/**
	 * Select a tag for the roll dialog from an external source (e.g., fellowship sheet).
	 * @param {string} tagType - The tag type (e.g., "power_tag", "weakness_tag")
	 * @param {string} tagId - The tag effect ID
	 * @param {string} tagName - The tag name (fallback for lookup)
	 * @param {{ shiftKey?: boolean }} [options] - Modifier key state
	 */
	selectTagForRoll(_tagType, tagId, tagName, { shiftKey = false } = {}) {
		// Only starting a roll is gated; contributing to one already open is
		// still allowed, just as it is through the play sheet's click handler.
		if (
			!(this.hasRollDialog && this.rollDialogInstance.rendered) &&
			!this.document.getFlag("litmv2", FLAGS.rollDialogOwner) &&
			blockPlayerInitiatedRoll()
		)
			return;
		const allTags = this._buildAllRollTags();
		const tagRef =
			(tagId && allTags.find((t) => t.id === tagId)) ||
			(tagName && allTags.find((t) => t.name === tagName));
		if (!tagRef) return;

		const tagKey = tagRef.uuid ?? tagRef.id;
		const isWeaknessTag = tagRef.type === "weakness_tag";
		const isScratched = tagRef.system?.isScratched ?? false;
		const sel = this.rollDialogInstance.getSelection(tagKey);
		const selected = !!sel.state;

		if (!selected && isScratched && !isWeaknessTag) return;

		if (selected) {
			this.rollDialogInstance.setCharacterTagState(tagKey, "");
		} else {
			const nextState = isWeaknessTag
				? "negative"
				: shiftKey
					? "negative"
					: "positive";
			this.rollDialogInstance.setCharacterTagState(tagKey, nextState);
		}

		if (!this.rollDialogInstance.rendered) {
			this.renderRollDialog();
		} else {
			this.rollDialogInstance.render();
		}
		this.render();
	}
}
