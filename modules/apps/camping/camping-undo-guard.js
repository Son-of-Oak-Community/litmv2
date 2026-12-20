/**
 * The camp's undo log is written from what clients send (`camp-undo`), and the
 * active GM acts on it at Cancel or a redo: deletes, unscratches, rewrites
 * Improve. So a non-GM sender's entries are judged on the GM, by the documents
 * they name, never by the sender's claim (CLAUDE.md, Sockets: "The owner judges
 * every packet by its server-attested sender").
 *
 * A player's camp action can only have recorded what `campRollUndo` and
 * `spendUndo` produce: its roll burning or using up its own Hero's or the
 * Fellowship's tags; Spend Power scratching a story tag anywhere it reaches
 * (`scratch-sources.js`) or recovering one on its Hero or the Fellowship; a
 * story tag it made in its own backpack or on the Hero; an Improve mark on
 * its own or the Fellowship's theme; and names it could not take back.
 * A Hero in the same camp who helped (CLAUDE.md, Helping Each Other) may have
 * lent a single-use relationship tag or a weakness, so a used-up
 * relationship tag and an Improve mark on that Hero count too (Filip,
 * 2026-12-20: Cancel undoes them).
 * Anything else is dropped, and what is kept is rebuilt from known fields.
 */

const SCRATCHABLE_TAG_TYPES = new Set([
	"power_tag",
	"story_tag",
	"fellowship_tag",
	"relationship_tag",
]);

/** The actor a document sits on: itself, or the actor holding its item. */
function owningActor(doc) {
	let current = doc;
	while (current && current.documentName !== "Actor") current = current.parent;
	return current ?? null;
}

const nameOf = (entry) => `${entry?.name ?? ""}`.slice(0, 200);

/**
 * Keep only the entries a player's camp action could have recorded for
 * `heroId`.
 * @param {object[]} entries  The sent entries
 * @param {object} context
 * @param {string} context.heroId  The Hero the packet names (the sender owns it)
 * @param {(uuid: string) => object|null} context.resolve  Sync uuid lookup
 * @param {Iterable<string>} [context.campHeroIds]  Heroes in this camp, who
 *   may have helped
 * @returns {object[]} Entries rebuilt from known fields
 */
export function acceptPlayerUndo(
	entries,
	{ heroId, resolve, campHeroIds = [] },
) {
	if (!Array.isArray(entries) || !heroId) return [];
	const helpers = new Set(campHeroIds);
	const isHelper = (actor) =>
		actor?.type === "hero" && actor.id !== heroId && helpers.has(actor.id);
	const kept = [];
	for (const entry of entries) {
		const base = { heroId, name: nameOf(entry) };
		if (Number.isInteger(entry?.period)) base.period = entry.period;
		switch (entry?.kind) {
			case "kept":
				kept.push({ ...base, kind: "kept" });
				break;
			case "scratch":
			case "unscratch": {
				const effect = resolve(entry.uuid);
				if (effect?.documentName !== "ActiveEffect") break;
				if (!SCRATCHABLE_TAG_TYPES.has(effect.type)) break;
				const actor = owningActor(effect);
				const ours = actor?.id === heroId || actor?.type === "fellowship";
				// Only a scratched story tag may sit on another actor.
				const lentAndUsed =
					entry.kind === "scratch" &&
					effect.type === "relationship_tag" &&
					isHelper(actor);
				const reachable =
					ours ||
					lentAndUsed ||
					(entry.kind === "scratch" && effect.type === "story_tag");
				if (!reachable) break;
				kept.push({ ...base, kind: entry.kind, uuid: effect.uuid });
				break;
			}
			case "create": {
				const effect = resolve(entry.uuid);
				if (effect?.documentName !== "ActiveEffect") break;
				if (effect.type !== "story_tag") break;
				if (owningActor(effect)?.id !== heroId) break;
				kept.push({ ...base, kind: "create", uuid: effect.uuid });
				break;
			}
			case "improve": {
				const theme = resolve(entry.themeUuid);
				if (theme?.documentName !== "Item" || theme.type !== "theme") break;
				const actor = owningActor(theme);
				if (
					actor?.id !== heroId &&
					actor?.type !== "fellowship" &&
					!isHelper(actor)
				)
					break;
				const { before, marks = 1 } = entry;
				if (!Number.isInteger(before) || before < 0) break;
				if (!Number.isInteger(marks) || marks < 1) break;
				// A roll logs a mark only while the track stays short of full
				// (`campRollUndo`); a filled track is logged as kept.
				const threshold = CONFIG.litmv2?.improveThreshold;
				if (Number.isInteger(threshold) && before + marks >= threshold) break;
				kept.push({
					...base,
					kind: "improve",
					themeUuid: theme.uuid,
					before,
					marks,
				});
				break;
			}
			default:
				break;
		}
	}
	return kept;
}
