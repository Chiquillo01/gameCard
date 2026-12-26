const { Schema, model } = require('mongoose');

// An edition of the game. Cards and store products only carry its `code` ("AdB"); the name players
// see, and the order editions are listed in, live here, seeded from
// data/seed/expansions_final.json — so renaming an edition is data, not code.
const expansionSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    order: { type: Number, default: 0 },
    // Ediciones Especiales (sold apart from the regular chests).
    special: { type: Boolean, default: false },
    // Whether players see it for now: its cards in the collection, deck builder, market and trades,
    // and its chest in the store. Hiding one deletes nothing: decks with its cards keep working.
    visible: { type: Boolean, default: false },
  },
  { timestamps: true },
);

const Expansion = model('Expansion', expansionSchema);

module.exports = { Expansion };
