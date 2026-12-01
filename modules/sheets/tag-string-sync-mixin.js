import {
	hiddenTagKeys,
	playerVisibleTagString,
} from "../item/action/tag-string.js";
import { ACTOR_TAG_TYPES } from "../system/config.js";
import { enrichPlainText } from "../utils.js";

/**
 * Mixin for the sheets of actors that keep a `system.tags` string beside
 * their tag effects: ChallengeSheet and JourneySheet. The string is the
 * canonical representation in edit mode, the ActiveEffects in play mode.
 *
 * This mixin owns the string -> effects direction: on first render and on
 * leaving edit mode. The other direction (an effect created, re-tiered or
 * deleted in play is written back into the string) is a global hook,
 * `mirrorTagEffectsIntoString` in actor-hooks.js, so it also runs while no
 * sheet is open.
 *
 * @param {typeof LitmActorSheet} Base
 * @returns {typeof LitmActorSheet}
 */
export function TagStringSyncMixin(Base) {
	return class extends Base {
		/** Guards the first-render sync against a mode switch already syncing. */
		#syncing = false;

		/* -------------------------------------------- */
		/*  Tag String ↔ Effects                        */
		/* -------------------------------------------- */

		/**
		 * The tag string as this user may see it, enriched into chips. Play
		 * mode shows players only what the Narrator revealed, and marks the
		 * rest for the Narrator; edit mode is the owner's raw string.
		 *
		 * @param {object} options
		 * @param {string} options.playTags  The string play mode renders.
		 * @param {string} [options.editTags]  The string edit mode renders.
		 * @param {object[]} [options.limits]  The limits the string may name.
		 * @returns {Promise<string>}
		 */
		async _enrichTagString({ playTags, editTags = playTags, limits = [] }) {
			const isPlay = !this._isEditMode;
			return enrichPlainText(
				isPlay
					? playerVisibleTagString(playTags || "", this.document, { limits })
					: editTags || "",
				this.document,
				isPlay && game.user.isGM
					? {
							hiddenTagKeys: hiddenTagKeys(this.document, {
								limits,
								text: playTags || "",
							}),
						}
					: undefined,
			);
		}

		_effectsToTagString() {
			const effects = this.document.effects.filter(
				(e) => ACTOR_TAG_TYPES.has(e.type) && !e.getFlag("litmv2", "addonId"),
			);
			return effects.map((e) => e.system.toTagString(e.name)).join(", ");
		}

		async _syncEffectsFromString(tagsString) {
			// Weakness/limit markup is enricher-only — only stories and
			// statuses materialize as effects (syncTagStringEffects filters).
			await this.document.system.syncEffectsFromTagString(tagsString);
			this._notifyStoryTags();
		}

		/* -------------------------------------------- */
		/*  First Render                                */
		/* -------------------------------------------- */

		/**
		 * Ensure tags string and ActiveEffect documents are in sync on first render.
		 * Handles the case where a GM typed tags in edit mode but never switched to
		 * play mode (effects don't exist yet), or effects exist but the string is empty.
		 */
		async _syncTagsAndEffects() {
			// Ensure system.tags is populated from effects if empty
			if (!this.system.tags) {
				const tagString = this._effectsToTagString();
				if (tagString) {
					await this.document.update({ "system.tags": tagString });
				}
			}

			// Ensure effects exist from string
			if (this.system.tags?.length && !this.#syncing) {
				const hasEffects = this.document.effects.some(
					(e) => ACTOR_TAG_TYPES.has(e.type) && !e.getFlag("litmv2", "addonId"),
				);
				if (!hasEffects) {
					this.#syncing = true;
					await this._syncEffectsFromString(this.system.tags);
					this.#syncing = false;
				}
			}
		}

		/** @override */
		async _onFirstRender(context, options) {
			await super._onFirstRender(context, options);
			if (this.document.isOwner) {
				this._syncTagsAndEffects().catch((err) => {
					const error =
						err instanceof Error ? err : new Error(String(err), { cause: err });
					Hooks.onError(
						`litmv2.${this.document.type}Sheet.syncTagsAndEffects`,
						error,
						{
							msg: "[litmv2]",
							log: "error",
							notify: null,
						},
					);
				});
			}
		}

		/* -------------------------------------------- */
		/*  Mode Switching                              */
		/* -------------------------------------------- */

		/** @override */
		async _onChangeSheetMode() {
			const wasEditMode = this._isEditMode;
			await this.submit();
			if (wasEditMode) {
				// Sync effects from the persisted tag string
				this.#syncing = true;
				await this._syncEffectsFromString(this.system.tags ?? "");
				this.#syncing = false;
			}
			// Toggle mode via render option to avoid race with submit-triggered re-render
			const newMode = wasEditMode
				? this.constructor.MODES.PLAY
				: this.constructor.MODES.EDIT;
			return this.render({ force: true, mode: newMode });
		}
	};
}
