const { Expansion } = require('../data/Schema/expansion');

// The game's editions (code, name, order, visible), in the order they are listed in.
const getExpansions = async (req, res) => {
  try {
    const expansions = await Expansion.find({}, 'code name order special visible -_id').sort({ order: 1 }).lean();
    res.status(200).json(expansions);
  } catch (e) {
    res.status(500).json({ error: 'No se pudieron cargar las ediciones' });
  }
};

module.exports = { getExpansions };
