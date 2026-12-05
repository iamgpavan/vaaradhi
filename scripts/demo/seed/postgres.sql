-- Made-up bookshop. Every name, address and email is fictional (example.com).
-- Deterministic: setseed() makes every run produce the same rows.

SELECT setseed(0.42);

CREATE TABLE authors (
  id          serial PRIMARY KEY,
  name        text NOT NULL,
  country     text NOT NULL,
  born        int
);

CREATE TABLE books (
  id          serial PRIMARY KEY,
  author_id   int NOT NULL REFERENCES authors(id),
  title       text NOT NULL,
  genre       text NOT NULL,
  price       numeric(8,2) NOT NULL,
  published   date NOT NULL,
  in_stock    int NOT NULL DEFAULT 0
);

CREATE TABLE customers (
  id          serial PRIMARY KEY,
  name        text NOT NULL,
  email       text NOT NULL UNIQUE,
  city        text NOT NULL,
  joined_at   timestamptz NOT NULL,
  status      text NOT NULL DEFAULT 'active'
);

CREATE TABLE orders (
  id          serial PRIMARY KEY,
  customer_id int NOT NULL REFERENCES customers(id),
  placed_at   timestamptz NOT NULL,
  status      text NOT NULL,
  total       numeric(10,2) NOT NULL DEFAULT 0
);

CREATE TABLE order_items (
  order_id    int NOT NULL REFERENCES orders(id),
  book_id     int NOT NULL REFERENCES books(id),
  quantity    int NOT NULL,
  unit_price  numeric(8,2) NOT NULL,
  PRIMARY KEY (order_id, book_id)
);

CREATE TABLE reviews (
  id          serial PRIMARY KEY,
  book_id     int NOT NULL REFERENCES books(id),
  customer_id int NOT NULL REFERENCES customers(id),
  rating      int NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body        text,
  created_at  timestamptz NOT NULL
);

CREATE INDEX orders_customer_idx ON orders(customer_id);
CREATE INDEX orders_placed_idx ON orders(placed_at);
CREATE INDEX reviews_book_idx ON reviews(book_id);

INSERT INTO authors (name, country, born)
SELECT f || ' ' || l,
       (ARRAY['India','Kenya','Chile','Norway','Japan','Canada','Portugal','Vietnam'])[1 + (i % 8)],
       1940 + (i * 7) % 60
FROM generate_series(1, 40) AS i,
     LATERAL (SELECT (ARRAY['Asha','Bram','Celia','Dev','Elif','Farid','Greta','Hiro','Ines','Jonah'])[1 + (i % 10)] AS f,
                     (ARRAY['Rao','Okafor','Lindqvist','Moreau','Tanaka','Silva','Novak','Reyes'])[1 + (i % 8)] AS l) n;

INSERT INTO books (author_id, title, genre, price, published, in_stock)
SELECT 1 + (i % 40),
       (ARRAY['The Quiet','A Map of','Letters from','The Last','Under the','Songs of','The Glass','Beyond the'])[1 + (i % 8)]
         || ' ' ||
       (ARRAY['Harbour','River','Lantern','Orchard','Mountain','Archive','Garden','Bridge','Season','Signal'])[1 + ((i * 3) % 10)],
       (ARRAY['Fiction','Mystery','Science','History','Poetry','Travel','Fantasy'])[1 + (i % 7)],
       round((6 + random() * 34)::numeric, 2),
       date '1995-01-01' + (i * 37 % 10500),
       (random() * 60)::int
FROM generate_series(1, 200) AS i;

INSERT INTO customers (name, email, city, joined_at, status)
SELECT f || ' ' || l,
       lower(f) || '.' || lower(l) || i || '@example.com',
       (ARRAY['Hyderabad','Nairobi','Lisbon','Oslo','Osaka','Toronto','Santiago','Hanoi','Pune','Leeds'])[1 + (i % 10)],
       timestamptz '2023-01-01' + (i * interval '7 hours 13 minutes'),
       CASE WHEN i % 23 = 0 THEN 'suspended' WHEN i % 11 = 0 THEN 'inactive' ELSE 'active' END
FROM generate_series(1, 1500) AS i,
     LATERAL (SELECT (ARRAY['Anika','Ben','Chen','Dara','Emeka','Freya','Gabriel','Hana','Ivan','Jaya','Kofi','Lena'])[1 + (i % 12)] AS f,
                     (ARRAY['Patel','Mensah','Costa','Berg','Sato','Martin','Diaz','Nguyen','Kumar','Walsh','Haddad'])[1 + ((i * 7) % 11)] AS l) n;

INSERT INTO orders (customer_id, placed_at, status)
SELECT 1 + (random() * 1499)::int,
       timestamptz '2025-01-01' + (i * interval '41 minutes'),
       (ARRAY['delivered','delivered','delivered','shipped','processing','cancelled'])[1 + (i % 6)]
FROM generate_series(1, 12000) AS i;

INSERT INTO order_items (order_id, book_id, quantity, unit_price)
SELECT DISTINCT ON (o.id, b.book_id) o.id, b.book_id, 1 + (random() * 2)::int, bk.price
FROM orders o
CROSS JOIN LATERAL (SELECT 1 + ((o.id * k * 13) % 200) AS book_id FROM generate_series(1, 1 + o.id % 3) k) b
JOIN books bk ON bk.id = b.book_id;

UPDATE orders o SET total = s.sum
FROM (SELECT order_id, sum(quantity * unit_price) AS sum FROM order_items GROUP BY order_id) s
WHERE s.order_id = o.id;

INSERT INTO reviews (book_id, customer_id, rating, body, created_at)
SELECT 1 + (i % 200),
       1 + ((i * 17) % 1500),
       1 + (i * 7 % 5),
       (ARRAY['Could not put it down.','Slow start, strong ending.','Beautiful prose.','Not for me.','A gift that landed well.',NULL])[1 + (i % 6)],
       timestamptz '2025-02-01' + (i * interval '3 hours')
FROM generate_series(1, 3000) AS i;

CREATE SCHEMA reporting;

CREATE VIEW reporting.monthly_sales AS
SELECT date_trunc('month', placed_at)::date AS month,
       count(*)                            AS orders,
       sum(total)                          AS revenue
FROM orders
WHERE status <> 'cancelled'
GROUP BY 1
ORDER BY 1;

CREATE VIEW reporting.top_books AS
SELECT b.title, a.name AS author, sum(oi.quantity) AS sold, round(avg(r.rating), 2) AS avg_rating
FROM books b
JOIN authors a ON a.id = b.author_id
LEFT JOIN order_items oi ON oi.book_id = b.id
LEFT JOIN reviews r ON r.book_id = b.id
GROUP BY b.id, a.name
ORDER BY sold DESC NULLS LAST;

ANALYZE;
