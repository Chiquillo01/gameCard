const { Card } = require('../data/Schema/card');
const { Expansion } = require('../data/Schema/expansion');
const { User } = require('../data/Schema/user');
const { UserCollection } = require('../data/Schema/userCollection');

// Accounts that always own every card of the game (Edgar's test account). `userName` is unique.
const FULL_COLLECTION_USERS = ['Admin1'];

// Gives an account the cards it doesn't have yet, with as many copies as a deck allows for their
// rarity, and tops up to that number the ones it has of the visible editions. It only adds: a card
// with more copies than that keeps them. A card kept aside on a
// negative number (seedCardsAndEffects) isn't in the game and isn't given. Returns the cards given
// (`had`: the copies it already owned), or null when the account doesn't exist.
async function giveMissingCards(userName, maxCopiesByRarity) {
  const user = await User.findOne({ userName, admin: true }, { _id: 1 }).lean();
  if (!user) return null;
  const collection = (await UserCollection.findOne({ userId: user._id })) || (await UserCollection.create({ userId: user._id, cards: [] }));
  const owned = new Set(collection.cards.map((c) => c.cardId.toString()));
  const cards = await Card.find({ number: { $gt: 0 } }, { name: 1, number: 1, rarity: 1, expansion: 1 }).sort({ number: 1 }).lean();
  const missing = cards
    .filter((c) => !owned.has(c._id.toString()))
    .map((c) => ({ cardId: c._id, name: c.name, number: c.number, rarity: c.rarity, amount: maxCopiesByRarity[c.rarity] || 1 }));
  if (missing.length) {
    // One guarded push per card: a card got meanwhile (a chest opened) is never listed twice.
    await UserCollection.bulkWrite(missing.map(({ cardId, amount }) => ({
      updateOne: { filter: { _id: collection._id, 'cards.cardId': { $ne: cardId } }, update: { $push: { cards: { cardId, amount } } } },
    })));
  }
  const visible = await Expansion.distinct('code', { visible: true });
  const amounts = new Map(collection.cards.map((c) => [c.cardId.toString(), c.amount]));
  const short = cards
    .filter((c) => visible.includes(c.expansion) && amounts.get(c._id.toString()) < (maxCopiesByRarity[c.rarity] || 1))
    .map((c) => {
      const had = amounts.get(c._id.toString());
      return { cardId: c._id, name: c.name, number: c.number, rarity: c.rarity, had, amount: (maxCopiesByRarity[c.rarity] || 1) - had };
    });
  if (short.length) {
    await UserCollection.bulkWrite(short.map(({ cardId, had, amount }) => ({
      updateOne: { filter: { _id: collection._id, cards: { $elemMatch: { cardId, amount: had } } }, update: { $inc: { 'cards.$.amount': amount } } },
    })));
  }
  return [...missing, ...short];
}

module.exports = { giveMissingCards, FULL_COLLECTION_USERS };
