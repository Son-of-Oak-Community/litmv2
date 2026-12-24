# Legend in the Mist — Player & Narrator Guide

What this Foundry system does for your table, and where to find it. Rules
questions belong to the Core Book; this guide covers the software.

**New here?** Open **Game Settings → Tours** and run _Hero Sheet Basics_,
_Story Tag Sidebar_, _Fellowship_ and (Narrators) _Narrator's Call_.

---

## Hotkeys

All of them can be rebound in **Configure Controls → Legend in the Mist**.

| Key     | Does                                                                                                                                                             |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R`     | **Player:** open your Hero's roll window (or ask the Narrator for a roll, if your table requires that). **Narrator:** open the Narrator's Call — pick who rolls. |
| `C`     | Open/close the sheet of the selected token, or your own Hero.                                                                                                    |
| `T`     | Open/close the Tags sidebar window.                                                                                                                              |
| `F`     | Open/close the Fellowship sheet.                                                                                                                                 |
| `E`     | Switch the topmost sheet between **Play** and **Edit** mode.                                                                                                     |
| `Alt+T` | In a text field, wrap the selection in `[brackets]` — instant tag markup.                                                                                        |
| `Alt+A` | Open your Hero's Actions browser.                                                                                                                                |

`C`, `T` and the Narrator's `R` bring a buried window to the front rather than
closing it; press again to close.

---

## Hero sheet

Every character sheet has two modes. **Play** is for the session: tags are
clickable chips. **Edit** (`E`, or the toggle in the header) is for writing
themes, tags and the hero's description.

Clicking things in Play mode:

| Gesture       | On a tag                                     | On a status           |
| ------------- | -------------------------------------------- | --------------------- |
| Click         | Add it to your roll                          | Add it to your roll   |
| `Shift`+Click | Burn it (+3 Power, scratched after the roll) | —                     |
| `Alt`+Click   | Scratch / unscratch it                       | —                     |
| Right-Click   | —                                            | Reduce it by one tier |

Hovering any chip shows the gestures it supports.

Themes, themebooks and tropes are added by dragging them onto the sheet. A
hero with no themes shows a book: click it to browse theme kits, and **Use**
adds one, as dropping it would. Marking
Improve is automatic when you invoke a weakness or relationship tag (unless the
Narrator turned that off — then the chat card offers a **Mark Improve** button).
A full Improve track opens theme advancement.

**Notes.** The **Notes** button in the Play-mode action row opens an editor for
the hero's notes. It's on every hero sheet. Only the hero's owners can open
or save the notes, and the button is hidden on a hero you can't edit (for
example one in a locked compendium).

To add tags to the backpack, use its edit button in Edit mode. The backpack's
own sheet is where tags are added.

### Choosing a layout

There are three hero sheets:

- **Hero Sheet** (the default): vertical, one column.
- **Hero Sheet (Landscape)**: the same sheet, opened wide.
- **Hero Sheet (Cards)**: every theme is a printed card, in a row.

The easy way to get the cards is **Cards Look** in your own settings (see
[Settings](#settings)). It applies to you only, and switches your hero and
Fellowship sheets and your roll window together; open sheets change at once.
A sheet picked for one hero in its **Configure Sheet** menu (the header's
cog) keeps that choice whatever the look.

### Hero Sheet (Cards)

A tour of the board is in [Hero Sheet (Cards)](hero-sheet-cards.md).

- **Portrait panel.** On a wide sheet the portrait becomes a side panel. The arrow button
  folds it down to a thumbnail, and your choice is remembered per browser for
  every Cards sheet you open. A hero with no portrait and no description
  starts with the panel folded, so the width goes to the cards. Until a
  portrait is set, the owner can click the framed placeholder to pick one.
- **Name and description.** Click the hero's name or the description to expand
  or collapse a long description.
- **Statuses first.** Statuses and the backpack's story tags lead the board,
  above the themes, because they change every scene and statuses count toward
  Power.
- **Theme cards.** One tag per line, then the tracks, a **Quest** strip, and
  a **Special Improvements** strip. Improvements show their name. Hover one for
  its text; a locked one also says how to unlock it. A theme with no tags yet
  shows as a short stub card. Cards are printed on parchment, light or dark
  to match the theme.
- **Flip a card.** The rotate button in a card's banner turns it over to show
  the theme's note. This works in Play and Edit mode.
- **Open a theme.** Double-click a card's banner to open that
  theme's sheet. On the Fellowship card it opens the Fellowship sheet.
  The Backpack banner opens the backpack. These work in Edit mode too, in
  place of edit buttons. In Play mode the Statuses and Moment of Fulfillment
  banners switch the sheet to Edit mode; in Edit mode the Statuses banner adds
  a status.
- **Banner icons.** For the hero's owner, a banner's icon is its button: a
  theme's or the Backpack's icon opens it for editing, the Fellowship's opens
  the Fellowship sheet, and the Statuses droplet adds a status. This works in
  Play and Edit mode.
- **Reorder.** Drag a card by its banner to move it along the row. That
  includes the Fellowship card, whose position is saved for this hero.
- **Relationships.** Your relationship tags sit inside the Fellowship card,
  under their own **Relationships** strip.
- **Colour-blind mode.** With **Colorblind-safe Palette** on, the Origin,
  Adventure, Greatness and Fellowship banners switch to hues that stay
  distinct.

---

## Rolling

The roll window lists every tag you can invoke — your themes, backpack,
relationships, the Fellowship, and the scene's story tags and statuses. Pick
the ones that apply; Power is totalled live.

**Moves:** Sacrifice, Quick (the default), Detailed, Reaction — the bar at
the top of the roll window.

**Sacrifice** is the roller's choice, even on a roll the Narrator called: pick
it on the move bar, then the level (Painful, Scarring, Grave) and the theme
that pays the price. A Sacrifice adds no Power from tags. The Narrator may add
the Hero's **Secret Grace** to it; the player doesn't see that bonus until the
roll card shows it as "Bonus". The Narrator notes a Hero's moments of grace
with the dove button by the hero sheet's Roll button; each moment adds a tier.

**After the roll**, the chat card lets you spend Power: give or reduce
statuses, add or scratch tags, discover details. Story tags and statuses on the
card can be **dragged onto a token, an actor, or the Tags window** to apply
them.

### The roll is a shared table

A roll window is not private. When someone has one open, a strip above the
player list shows it — **click it to join** and watch or contribute live.

- **Narrator's Call.** The Narrator picks who rolls (and optionally which
  Action). The roll window opens on that player's screen _and_ the Narrator's.
  The Narrator sets the move and Might; the player picks their tags and presses
  Roll.
- **Acting Together.** The Narrator calls a roll for the whole Fellowship. Each
  Hero contributes **one** tag from their own tab; the group may burn only
  **one** tag in total.
- **Hidden things still count.** If a concealed Challenge's tag affects your
  roll, you see "Something unseen" with its value — never silent math.

### The Cards roll window

With **Cards Look** on, your roll window shows your tags as theme cards:

- **Plaques.** Each theme's card is headed by its main tag, which you invoke or
  burn right on the plaque. Scratched tags stay on their card, struck through
  and locked.
- **Caption.** The move as icons (skull for Sacrifice), the Might with **−**
  and **+**, and who called the roll. Click the Might to open the book's Might
  table: pick the Heroes' Might and what they face (area, size, group), and it
  adds them up. Only whoever sets the Might can pick in it.
- **Chips.** The footer lists every chosen tag and what it adds. Only the
  highest status of each kind counts, so a lower one is greyed.
- **Sacrifice.** The level is chosen on the stripe under the caption, and each
  theme you could pay with is a card with its tags, tracks and Quest. The
  Narrator's Secret Grace takes the Might's place in the caption.

The look is per player: the Narrator and the roller can each see the same
roll in their own look. An open roll window keeps its look until it closes.

### When the Narrator controls the dice

Two table settings, independent of each other:

- **Allow Player-Initiated Rolls** (on by default). Off: your Roll button and
  `R` send the Narrator a request card instead; they answer by calling the roll.
- **Require Narrator Approval** (off by default). On: pressing Roll sends the
  roll to the Narrator for approval first. You can also do this voluntarily with
  **Send to Narrator**.

Joining a roll, reacting, Sacrifice and camp actions are always allowed.

---

## Tags, statuses and limits

### The Tags sidebar (`T`)

One place for the scene's story tags and every tracked actor's tags, statuses
and limits. Type into the quick-add box and press Enter:

| You type           | You get                   |
| ------------------ | ------------------------- |
| `fog`              | story tag                 |
| `slippery ground!` | single-use story tag      |
| `wounded-3`        | status at tier 3          |
| `drunk-`           | status, tier chosen later |
| `wall:4`           | limit with max 4          |

Statuses stack: adding the same status again marks the new tier and shifts
higher if it's taken. When a status linked to a **limit** fills it, the
target is overcome and the Narrator gets a chat notice.

### Tags in journals and descriptions

Write tags in square brackets anywhere text is enriched — journals, Action
descriptions, vignettes — and they render as chips:

| Markup        | Chip                                         |
| ------------- | -------------------------------------------- |
| `[torch]`     | story tag                                    |
| `[torch!]`    | single-use story tag                         |
| `[burning-2]` | status, tier 2                               |
| `[guards:3]`  | limit, max 3                                 |
| `[-reckless]` | weakness — drag onto a theme to add it there |

Drag a chip onto an actor or the Tags window to apply it.

---

## Fellowship (`F`)

One shared Fellowship actor per world, created automatically; every Hero is
linked to it. It holds the fellowship theme and story themes. For the
Narrator, its sheet also shows **The Heroes** — every Hero's Quests,
weaknesses, statuses and live moments of Secret Grace at a glance.

With **Cards Look** on, the Fellowship sheet is a board too: story tags and
statuses, then the Fellowship theme and the story themes as a row of printed
cards that flip to their notes. In Play mode the Story Tags & Statuses banner's
icons add a story tag (tag icon) or a status (droplet) by name; for a status,
`wounded-3` gives tier 3.

Turn **Use Fellowship** off for solo play or tables without one.

---

## Actions (`Alt+A`)

Actions from the Action Grimoire can be dragged onto a Hero. Each lists the
tags that usually help it — drag tags from your sheet onto its rows to link
them. Rolling an Action opens the roll window with that Action loaded.
Actions also work as `@action` links inside journals.

---

## Camping (Narrator)

The tent button in the Fellowship sheet's header (or a Hero's, without a
Fellowship) opens a camp or sojourn for everyone:

1. **Setup** — name the place, add campsite tags (`[warm fire] [rainy-2]`) and
   Threats (drop vignettes).
2. **Camp actions** — each Hero picks what they do, plus one Quality Time
   action: recover a fellowship tag, rephrase/revive a relationship, or create
   a new one. A period's Rest takes effect when the camp moves on, so a tag
   recovered in Period 1 can be invoked in Period 2; Reflect applies at Pack
   Up. Cancelling the camp puts any Rest taken back, and the tags camp actions
   burned, used up, made, recovered or scratched (statuses they changed stay,
   and the Narrator is told which). If the Narrator moves on before choosing
   what a Rest restores, the camp asks first. A Camp Action is a Detailed
   roll (you can push it, and a Miss brings Consequences), sent to the
   Narrator for approval when the table requires approval, and can be rolled
   once; spending half its Power instead of rolling also uses it up.
   The Narrator can change a camp action already made, after a confirmation:
   what it did to tags is put back, and the Hero can make it again.
3. **Pack up** — each Hero ticks the backpack tags they keep; the rest are
   put away. Tags added to a backpack during the camp start ticked. A tag made
   with a camp action's Power goes straight into the backpack unless you pick
   **Post to Chat** under **Create a tag**.

---

## Narrator tools

- **Calling a roll** — the button above the player list, the Tags window
  header, or `R`.
- **Concealment** — hide an actor's column in the Tags sidebar and its
  tokens disappear for players, including ones placed later. A Challenge can
  show an alias (or "???") instead of its name in tokens, tags and chat.
- **Token tags** — tags and statuses show on token hover; players can set
  them to always show, or to statuses only.
- **Moderation** — approve or reject players' rolls from the chat card.

---

## Settings

**Game Settings → Configure Settings → Legend in the Mist.**

World (Narrator):

| Setting                      | Default |                                                        |
| ---------------------------- | ------- | ------------------------------------------------------ |
| Hero Limit                   | 5       | Tier at which a Hero is overcome. Above 5 is homebrew. |
| Theme Limit                  | 4       | Themes per Hero.                                       |
| Improve Track Length         | 3       | Marks needed to advance a theme.                       |
| Automatic Improve Marking    | on      | Off: chat card offers a button instead.                |
| Allow Player-Initiated Rolls | on      | Off: players request rolls.                            |
| Require Narrator Approval    | off     | Player rolls wait for approval.                        |
| Use Fellowship               | on      | Shared Fellowship actor and relationship tags.         |
| Show Camping Threats         | on      | Threats section in camps.                              |

Per player:

| Setting                   | Default |                                                                         |
| ------------------------- | ------- | ----------------------------------------------------------------------- |
| Cards Look                | Classic | Cards: hero and Fellowship sheets and the roll window as printed cards. |
| Themed Dice               | on      | Custom dice (needs Dice So Nice).                                       |
| Auto Pop-out Tags Sidebar | off     | Open the Tags window on load.                                           |
| Token Tags: Statuses Only | off     | Hide story/backpack tags on tokens.                                     |
| Always Show Token Tags    | off     | No hover needed.                                                        |
| Colorblind-safe Palette   | off     | Distinct chip colours for colour vision deficiency.                     |
