jest.mock('../../services/sendgrid', () => jest.fn().mockResolvedValue());

const supertest = require('supertest');
const { bootstrapApp } = require('../../bootstrap');
const { disconnectDB, connectDB } = require('../../mongo/connection');
const { Expansion } = require('../../data/Schema/expansion');
const expansions = require('../../data/seed/expansions_final.json');
const cards = require('../../data/seed/cards_final.json');
const products = require('../../data/seed/store_products_final.json');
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
    expect(res.body[0]).toEqual({ code: 'AdB', name: 'Majestuosidad de Bestias', order: 1, special: false });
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
