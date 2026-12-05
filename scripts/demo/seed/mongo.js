// Made-up product catalogue for the bookshop. All data is fictional.
// Runs once in the mongo container (docker-entrypoint-initdb.d).
const cat = db.getSiblingDB("catalog");

const genres = ["Fiction", "Mystery", "Science", "History", "Poetry", "Travel", "Fantasy"];
const formats = ["paperback", "hardcover", "ebook", "audiobook"];
const publishers = [
  { _id: ObjectId("650000000000000000000001"), name: "Lantern House", city: "Lisbon" },
  { _id: ObjectId("650000000000000000000002"), name: "Northfold Press", city: "Oslo" },
  { _id: ObjectId("650000000000000000000003"), name: "Monsoon Books", city: "Hyderabad" },
];
cat.publishers.insertMany(publishers);

const products = [];
for (let i = 1; i <= 200; i++) {
  products.push({
    sku: "BK-" + String(i).padStart(5, "0"),
    title: ["The Quiet", "A Map of", "Letters from", "The Last", "Under the"][i % 5] + " " +
      ["Harbour", "River", "Lantern", "Orchard", "Mountain", "Archive", "Garden"][(i * 3) % 7],
    genre: genres[i % genres.length],
    publisher_id: publishers[i % 3]._id,
    price: { amount: NumberDecimal(((i * 37) % 3400 / 100 + 6).toFixed(2)), currency: "EUR" },
    formats: formats.slice(0, 1 + (i % 4)),
    tags: i % 4 === 0 ? ["staff-pick", "award"] : ["new"],
    dimensions: { pages: 120 + (i * 13) % 600, weight_g: 180 + (i * 7) % 700 },
    available: i % 9 !== 0,
    updated_at: new Date(Date.UTC(2026, 10, 1 + (i % 28), 8, i % 60)),
  });
}
cat.products.insertMany(products);
cat.products.createIndex({ sku: 1 }, { unique: true });
cat.products.createIndex({ genre: 1, "price.amount": 1 });

const reviews = [];
const ids = cat.products.find({}, { _id: 1 }).toArray().map((d) => d._id);
for (let i = 1; i <= 600; i++) {
  reviews.push({
    product_id: ids[i % ids.length],
    rating: 1 + (i * 7) % 5,
    author: ["anika", "ben", "chen", "dara", "emeka", "freya"][i % 6] + "@example.com",
    text: ["Could not put it down.", "Slow start, strong ending.", "Beautiful prose.", "Not for me."][i % 4],
    created_at: new Date(Date.UTC(2026, 9, 1 + (i % 30), i % 24)),
  });
}
cat.reviews.insertMany(reviews);
cat.reviews.createIndex({ product_id: 1 });
