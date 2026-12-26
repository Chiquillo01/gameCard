// Loads the store catalog (chests, special editions, structure decks, pixelgem packs) into
// MongoDB. Safe to re-run: products are upserted and the ones no longer in the file removed.
//
// A product sold for an edition (it has an `expansion` code) is named after that edition, from
// expansions_final.json, and is matched by its code — so renaming an edition renames its product in
// place (same _id, so past orders still point at it). Other products are matched by `name`.
//
// Usage:
//   node src/data/seed/seedStoreProducts.js
//
// Reads MONGO_URL from .env same as the rest of the app. Run with NODE_ENV=test to seed a
// throwaway in-memory database instead (useful for a dry run).

require('dotenv').config();
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { StoreProduct } = require('../Schema/storeProducts');

const products = require('./store_products_final.json');
const expansions = require('./expansions_final.json');

// The catalog as it goes into the database: edition products get their edition's name.
function catalog() {
  const names = new Map(expansions.map((e) => [e.code, e.name]));
  return products.map((product) => {
    if (!product.expansion) return product;
    if (!names.has(product.expansion)) {
      throw new Error(`Product for unknown edition "${product.expansion}": add it to expansions_final.json.`);
    }
    return { name: names.get(product.expansion), ...product };
  });
}

// How a product is found in the database: by its edition, or by name when it has none.
const keyOf = (product) => (product.expansion ? { expansion: product.expansion } : { name: product.name, expansion: { $in: [null, ''] } });

async function seed() {
  const items = catalog();
  await connectDB();

  console.log(`Seeding ${items.length} store products...`);
  for (const product of items) {
    // eslint-disable-next-line no-await-in-loop
    await StoreProduct.findOneAndUpdate(keyOf(product), product, {
      upsert: true,
      setDefaultsOnInsert: true,
    });
  }

  // The file is the whole catalog: a product no longer in it (retired) leaves the store.
  // Past orders keep their own copy of the name and price, so nothing else depends on it.
  const editions = items.filter((p) => p.expansion).map((p) => p.expansion);
  const others = items.filter((p) => !p.expansion).map((p) => p.name);
  const removed = await StoreProduct.deleteMany({
    $or: [
      { expansion: { $nin: [...editions, null, ''] } },
      { expansion: { $in: [null, ''] }, name: { $nin: others } },
    ],
  });
  if (removed.deletedCount) console.log(`Removed ${removed.deletedCount} products no longer in the catalog.`);

  const count = await StoreProduct.countDocuments();
  console.log(`Done. StoreProduct collection now has ${count} documents.`);

  await disconnectDB();
}

if (require.main === module) {
  seed().catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  });
}

module.exports = { catalog };
