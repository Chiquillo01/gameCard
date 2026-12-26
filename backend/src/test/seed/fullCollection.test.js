// Admin1 always owns every card of the game: loading the cards gives it the ones it doesn't have.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { Card } = require('../../data/Schema/card');
const { User } = require('../../data/Schema/user');
const { UserCollection } = require('../../data/Schema/userCollection');
const { Expansion } = require('../../data/Schema/expansion');
const { giveMissingCards } = require('../../services/fullCollection');
const { completeCollections } = require('../../data/seed/seedCardsAndEffects');
const { maxCopiesByRarity } = require('../../data/seed/game_rules_final.json');

beforeAll(async () => { await connectDB(); });
afterAll(async () => { await disconnectDB(); });

const card = (name, number, rarity) => ({ name, number, rarity, description: '-', category: 'monster', expansion: 'X', effect: '-', state: 4 });
const user = (userName, admin) => User.create({ userName, admin, email: `${userName}@example.com`, password: 'x' });
const copies = async (u) => {
  const collection = await UserCollection.findOne({ userId: u._id }).lean();
  return collection && Object.fromEntries(collection.cards.map((c) => [c.cardId.toString(), c.amount]));
};

describe('giveMissingCards', () => {
  let cards;
  beforeEach(async () => {
    await Promise.all([Card.deleteMany({}), User.deleteMany({}), UserCollection.deleteMany({})]);
    cards = await Card.insertMany([card('C', 1, 'common'), card('R', 2, 'rare'), card('E', 3, 'epic'), card('L', 4, 'legendary'), card('Aparcada', -1, 'common')]);
  });

  it('adds only what is missing, with the copies its rarity allows, and touches nobody else', async () => {
    const admin = await user('Admin1', true);
    const other = await user('Otro', false);
    const [c, r, e, l] = cards.map((x) => x._id.toString());
    await UserCollection.create({ userId: admin._id, cards: [{ cardId: c, amount: 1 }, { cardId: r, amount: 7 }] });
    await UserCollection.create({ userId: other._id, cards: [{ cardId: c, amount: 2 }] });

    await completeCollections();
    expect(await copies(admin)).toEqual({ [c]: 1, [r]: 7, [e]: 2, [l]: 1 });
    expect(await copies(other)).toEqual({ [c]: 2 });

    // Again, with a new card: only that one.
    const [added] = await Card.insertMany([card('Nueva', 5, 'common')]);
    expect((await giveMissingCards('Admin1', maxCopiesByRarity)).map((x) => x.name)).toEqual(['Nueva']);
    expect((await copies(admin))[added._id.toString()]).toBe(4);
    expect(await giveMissingCards('Admin1', maxCopiesByRarity)).toEqual([]);
  });

  it('tops up the cards of the visible editions to the copies of their rarity, never taking any', async () => {
    await Expansion.create({ code: 'X', name: 'X', visible: true });
    const admin = await user('Admin1', true);
    const [c, r, e, l] = cards.map((x) => x._id.toString());
    await UserCollection.create({ userId: admin._id, cards: [{ cardId: c, amount: 1 }, { cardId: r, amount: 7 }, { cardId: e, amount: 2 }] });
    await completeCollections();
    expect(await copies(admin)).toEqual({ [c]: 4, [r]: 7, [e]: 2, [l]: 1 });
    expect(await giveMissingCards('Admin1', maxCopiesByRarity)).toEqual([]);
    await Expansion.deleteMany({});
  });

  it('creates the collection when the account has none', async () => {
    const admin = await user('Admin1', true);
    await completeCollections();
    expect(Object.values(await copies(admin)).sort()).toEqual([1, 2, 3, 4]);
  });

  it('does nothing when the account does not exist', async () => {
    await expect(completeCollections()).resolves.toBeUndefined();
    expect(await UserCollection.countDocuments()).toBe(0);
  });
});
