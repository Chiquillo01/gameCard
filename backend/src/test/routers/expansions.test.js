jest.mock('../../services/sendgrid', () => jest.fn().mockResolvedValue());

const supertest = require('supertest');
const { bootstrapApp } = require('../../bootstrap');
const { disconnectDB, connectDB } = require('../../mongo/connection');
const { Expansion } = require('../../data/Schema/expansion');
const expansions = require('../../data/seed/expansions_final.json');
const cards = require('../../data/seed/cards_final.json');
const products = require('../../data/seed/store_products_final.json');
const { StoreProduct } = require('../../data/Schema/storeProducts');
const { catalog } = require('../../data/seed/seedStoreProducts');

const fakeRequest = supertest(bootstrapApp());

beforeAll(async () => {
  await connectDB();
  await Expansion.insertMany(expansions);
});

afterAll(async () => {
  await Expansion.deleteMany({});
  await disconnectDB();
});

describe('GET /card/expansions', () => {
  it('lists the editions from the database, in their order', async () => {
    const res = await fakeRequest.get('/card/expansions');
    expect(res.status).toBe(200);
    expect(res.body.map((e) => e.code)).toEqual([...expansions].sort((a, b) => a.order - b.order).map((e) => e.code));
    expect(res.body[0]).toEqual({ code: 'AdB', name: 'Majestuosidad de Bestias', order: 1, special: false, visible: true });
  });
});

describe('visible editions', () => {
  const VISIBLE = ['AdB', 'IdL', 'CdG', 'DAI', 'EdC', 'SBE'];

  it('are these six, in this order', () => {
    expect([...expansions].sort((a, b) => a.order - b.order).filter((e) => e.visible).map((e) => e.code)).toEqual(VISIBLE);
  });

  it('are the only ones whose products the store lists and sells; currency packs stay', async () => {
    await StoreProduct.insertMany(catalog());
    const listed = (await fakeRequest.get('/store/products')).body;
    const chests = listed.filter((p) => ['chest', 'spEdition'].includes(p.category));
    expect(chests.map((p) => p.expansion).sort()).toEqual([...VISIBLE].sort());
    chests.forEach((p) => {
      expect(p.price).toEqual({ pixelcoins: 100, pixelgems: 10 });
      expect(p.reward.cards).toBe(6);
      expect(p.dropTable.map((d) => [d.count, d.odds.legendary])).toEqual([[3, 0], [2, 0], [1, 0.02]]);
    });
    expect(listed.length - chests.length).toBe(catalog().filter((p) => ['pixelcoins', 'pixelgems'].includes(p.category)).length);

    const user = await fakeRequest.post('/auth/register').send({ userName: 'Chest Buyer', email: 'chest.buyer@example.com', password: '123456Ab!' });
    for (const [expansion, route] of [['PAO', 'buy-chest'], ['TP', 'buy-structure'], ['CE', 'buy-structure']]) {
      const hidden = await StoreProduct.findOne({ expansion });
      const res = await fakeRequest.post(`/store/products/${hidden._id}/${route}`).set('Authorization', `Bearer ${user.body.token}`).send({ paymentMethod: 'pixelcoins' });
      expect(res.status).toBe(404);
      expect(res.body.error).toMatch(/no está disponible/);
    }
    await StoreProduct.deleteMany({});
  });
});

describe('editions in the seed data', () => {
  const codes = new Set(expansions.map((e) => e.code));

  it('have unique codes and names', () => {
    expect(codes.size).toBe(expansions.length);
    expect(new Set(expansions.map((e) => e.name)).size).toBe(expansions.length);
  });

  it('cover every card and every edition product', () => {
    expect(cards.map((c) => c.expansion).filter((code) => !codes.has(code))).toEqual([]);
    expect(products.filter((p) => p.expansion && !codes.has(p.expansion)).map((p) => p.expansion)).toEqual([]);
  });

  it('name the store product of each edition', () => {
    const named = catalog().filter((p) => p.expansion);
    named.forEach((p) => expect(p.name).toBe(expansions.find((e) => e.code === p.expansion).name));
    expect(catalog().every((p) => p.name)).toBe(true);
  });
});
