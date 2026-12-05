-- Made-up warehouse stock for the bookshop. All data is fictional.

CREATE TABLE warehouses (
  id        INT AUTO_INCREMENT PRIMARY KEY,
  code      VARCHAR(8)  NOT NULL UNIQUE,
  city      VARCHAR(40) NOT NULL
);

CREATE TABLE stock (
  warehouse_id INT NOT NULL,
  sku          VARCHAR(16) NOT NULL,
  quantity     INT NOT NULL,
  updated_at   DATETIME NOT NULL,
  PRIMARY KEY (warehouse_id, sku),
  FOREIGN KEY (warehouse_id) REFERENCES warehouses(id)
);

CREATE TABLE shipments (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  warehouse_id INT NOT NULL,
  carrier      VARCHAR(20) NOT NULL,
  shipped_at   DATETIME NOT NULL,
  parcels      INT NOT NULL,
  FOREIGN KEY (warehouse_id) REFERENCES warehouses(id)
);

INSERT INTO warehouses (code, city) VALUES
  ('HYD-1', 'Hyderabad'), ('LIS-1', 'Lisbon'), ('OSL-1', 'Oslo'), ('TOR-1', 'Toronto');

INSERT INTO stock (warehouse_id, sku, quantity, updated_at)
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
SELECT 1 + (i % 4), CONCAT('BK-', LPAD(1 + (i % 200), 5, '0')), (i * 37) % 120,
       TIMESTAMP '2026-11-01 08:00:00' + INTERVAL i * 47 MINUTE
FROM n
ON DUPLICATE KEY UPDATE quantity = VALUES(quantity);

INSERT INTO shipments (warehouse_id, carrier, shipped_at, parcels)
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
SELECT 1 + (i % 4), ELT(1 + (i % 4), 'Swiftline', 'Parcelo', 'NorthPost', 'BlueCart'),
       TIMESTAMP '2026-06-01 06:00:00' + INTERVAL i * 5 HOUR, 1 + (i * 7) % 30
FROM n;
