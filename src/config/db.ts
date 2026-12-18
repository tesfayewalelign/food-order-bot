import { createClient, Client } from "@libsql/client";
import dotenv from "dotenv";
import dns from "dns";

dns.setDefaultResultOrder("ipv4first");
dotenv.config();

export interface DbConfig {
  url: string;
  authToken?: string;
  isProduction: boolean;
}

export function validateDbConfig(env: NodeJS.ProcessEnv = process.env): DbConfig {
  const isProduction = env.NODE_ENV === "production";

  if (isProduction) {
    const rawUrl = env.TURSO_DATABASE_URL?.trim();
    const rawToken = env.TURSO_AUTH_TOKEN?.trim();

    if (!rawUrl) {
      throw new Error(
        "CRITICAL DATABASE CONFIGURATION ERROR: TURSO_DATABASE_URL is required when NODE_ENV=production. Silent fallback to local SQLite (file:dev.db) is strictly prohibited in production."
      );
    }

    if (rawUrl.startsWith("file:")) {
      throw new Error(
        "CRITICAL DATABASE CONFIGURATION ERROR: TURSO_DATABASE_URL cannot use a local file: URI when NODE_ENV=production. A remote Turso database URL (e.g. libsql://...) is required."
      );
    }

    if (!rawToken) {
      throw new Error(
        "CRITICAL DATABASE CONFIGURATION ERROR: TURSO_AUTH_TOKEN is required when NODE_ENV=production."
      );
    }

    return {
      url: rawUrl,
      authToken: rawToken,
      isProduction: true,
    };
  }

  // Development / test fallback
  return {
    url: env.TURSO_DATABASE_URL?.trim() || "file:dev.db",
    authToken: env.TURSO_AUTH_TOKEN?.trim() || undefined,
    isProduction: false,
  };
}

const dbConfig = validateDbConfig();

export const db = createClient({
  url: dbConfig.url,
  authToken: dbConfig.authToken,
});

export interface InitDbOptions {
  isProduction?: boolean;
}

export async function initDb(targetDb: Client = db, options: InitDbOptions = {}) {
  const isProduction = options.isProduction ?? (process.env.NODE_ENV === "production");

  await targetDb.batch([
    `CREATE TABLE IF NOT EXISTS profiles (
      telegram_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      campus TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS foods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      price REAL NOT NULL,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    );`,

    `CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      campus TEXT NOT NULL,
      restaurant TEXT NOT NULL,
      meal_type TEXT,
      restaurant_id INTEGER,
      foods_summary TEXT NOT NULL,
      has_restaurant_contract INTEGER DEFAULT 0,
      has_delivery_contract INTEGER DEFAULT 0,
      food_total REAL NOT NULL,
      delivery_fee REAL NOT NULL,
      total_price REAL NOT NULL,
      status TEXT DEFAULT 'pending',
      rider_id INTEGER,
      rider_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      food_id INTEGER,
      food_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      price_at_order REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );`,

    `CREATE TABLE IF NOT EXISTS riders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER UNIQUE,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      campus TEXT NOT NULL,
      secret_code TEXT UNIQUE,
      active INTEGER DEFAULT 1
    );`,

    `CREATE TABLE IF NOT EXISTS restaurant_contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      restaurant_id INTEGER,
      restaurant_name TEXT NOT NULL,
      remaining_meals INTEGER DEFAULT 30,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS delivery_contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      campus TEXT NOT NULL,
      remaining_deliveries INTEGER DEFAULT 30,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS contract_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      campus TEXT NOT NULL,
      request_type TEXT NOT NULL,
      restaurant_id INTEGER,
      restaurant_name TEXT,
      status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS complaints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      user_phone TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS delivery_pricing (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campus TEXT NOT NULL,
      restaurant_id INTEGER,
      price_per_food REAL NOT NULL,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    );`,

    `CREATE TABLE IF NOT EXISTS special_restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS special_restaurant_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      special_restaurant_id INTEGER NOT NULL,
      location_name TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (special_restaurant_id) REFERENCES special_restaurants(id) ON DELETE CASCADE
    );`,

    `CREATE TABLE IF NOT EXISTS special_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      campus TEXT NOT NULL,
      restaurant_name TEXT NOT NULL,
      restaurant_location TEXT NOT NULL,
      status TEXT DEFAULT 'submitted',
      food_subtotal REAL DEFAULT 0,
      delivery_distance REAL DEFAULT 0,
      minimum_delivery_fee REAL DEFAULT 50,
      price_per_km REAL DEFAULT 20,
      delivery_fee REAL DEFAULT 0,
      total_price REAL DEFAULT 0,
      rider_id INTEGER,
      rider_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,

    `CREATE TABLE IF NOT EXISTS special_order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      special_order_id INTEGER NOT NULL,
      item_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      customer_price REAL,
      admin_price REAL,
      final_unit_price REAL,
      subtotal REAL,
      FOREIGN KEY (special_order_id) REFERENCES special_orders(id) ON DELETE CASCADE
    );`,

    `CREATE TABLE IF NOT EXISTS special_order_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );`
  ]);

  try { await targetDb.execute("ALTER TABLE restaurants ADD COLUMN active INTEGER DEFAULT 1"); } catch(e) {}
  try { await targetDb.execute("ALTER TABLE foods ADD COLUMN active INTEGER DEFAULT 1"); } catch(e) {}
  try { await targetDb.execute("ALTER TABLE complaints ADD COLUMN status TEXT DEFAULT 'pending'"); } catch(e) {}
  try { await targetDb.execute("ALTER TABLE orders ADD COLUMN delivery_price_per_food REAL DEFAULT 0"); } catch(e) {}
  try { await targetDb.execute("ALTER TABLE contract_requests ADD COLUMN username TEXT"); } catch(e) {}
  // Heal any exhausted contracts that were left active before automatic deactivation was enforced
  try { await targetDb.execute("UPDATE restaurant_contracts SET is_active = 0 WHERE is_active = 1 AND remaining_meals <= 0"); } catch(e) {}
  try { await targetDb.execute("UPDATE delivery_contracts SET is_active = 0 WHERE is_active = 1 AND remaining_deliveries <= 0"); } catch(e) {}

  // 1. Seed operational configuration settings (required in all environments)
  await targetDb.execute("INSERT OR IGNORE INTO special_order_settings (key, value) VALUES ('min_delivery_fee', '50')");
  await targetDb.execute("INSERT OR IGNORE INTO special_order_settings (key, value) VALUES ('price_per_km', '20')");

  // Seed default campus delivery prices if empty (required baseline for pricing calculation)
  const dpCheck = await targetDb.execute("SELECT COUNT(*) as count FROM delivery_pricing");
  const dpCount = Number(dpCheck.rows[0]?.count ?? 0);
  if (dpCount === 0) {
    await targetDb.batch([
      { sql: "INSERT INTO delivery_pricing (campus, restaurant_id, price_per_food) VALUES (?, NULL, ?)", args: ["campus_main_boys_whites_house", 10] },
      { sql: "INSERT INTO delivery_pricing (campus, restaurant_id, price_per_food) VALUES (?, NULL, ?)", args: ["campus_main_boys_africa", 15] },
      { sql: "INSERT INTO delivery_pricing (campus, restaurant_id, price_per_food) VALUES (?, NULL, ?)", args: ["campus_main_girls_white_house", 10] },
      { sql: "INSERT INTO delivery_pricing (campus, restaurant_id, price_per_food) VALUES (?, NULL, ?)", args: ["campus_main_girls_africa_house", 15] },
      { sql: "INSERT INTO delivery_pricing (campus, restaurant_id, price_per_food) VALUES (?, NULL, ?)", args: ["campus_techno_boys", 20] },
      { sql: "INSERT INTO delivery_pricing (campus, restaurant_id, price_per_food) VALUES (?, NULL, ?)", args: ["campus_techno_girls", 25] },
      { sql: "INSERT INTO delivery_pricing (campus, restaurant_id, price_per_food) VALUES (?, NULL, ?)", args: ["campus_agri", 15] },
    ]);
  }

  // 2. Demo data seeding (Skipped in production)
  if (isProduction) {
    console.log("ℹ️ Production environment: Skipping demo restaurants and sample food items seeding.");
  } else {
    await seedDemoData(targetDb);
  }

  console.log("✅ Database initialized successfully (SQLite/Turso)");
}

export async function seedDemoData(targetDb: Client = db) {
  // Seed sample special restaurants if empty
  const specRestCheck = await targetDb.execute("SELECT COUNT(*) as count FROM special_restaurants");
  const specRestCount = Number(specRestCheck.rows[0]?.count ?? 0);
  if (specRestCount === 0) {
    await targetDb.execute("INSERT INTO special_restaurants (name) VALUES ('Mountain Restaurant')");
    await targetDb.execute("INSERT INTO special_restaurants (name) VALUES ('Pizza House')");
    await targetDb.execute("INSERT INTO special_restaurants (name) VALUES ('Burger House')");

    const mountainRes = await targetDb.execute("SELECT id FROM special_restaurants WHERE name = 'Mountain Restaurant'");
    const mountainId = Number(mountainRes.rows[0]?.id);
    if (mountainId) {
      await targetDb.batch([
        { sql: "INSERT INTO special_restaurant_locations (special_restaurant_id, location_name) VALUES (?, ?)", args: [mountainId, "Piassa"] },
        { sql: "INSERT INTO special_restaurant_locations (special_restaurant_id, location_name) VALUES (?, ?)", args: [mountainId, "Menahariya"] },
        { sql: "INSERT INTO special_restaurant_locations (special_restaurant_id, location_name) VALUES (?, ?)", args: [mountainId, "Hayk"] },
      ]);
    }

    const pizzaRes = await targetDb.execute("SELECT id FROM special_restaurants WHERE name = 'Pizza House'");
    const pizzaId = Number(pizzaRes.rows[0]?.id);
    if (pizzaId) {
      await targetDb.batch([
        { sql: "INSERT INTO special_restaurant_locations (special_restaurant_id, location_name) VALUES (?, ?)", args: [pizzaId, "Gibi Fit Lefit"] },
        { sql: "INSERT INTO special_restaurant_locations (special_restaurant_id, location_name) VALUES (?, ?)", args: [pizzaId, "Mobil Atote"] },
      ]);
    }

    const burgerRes = await targetDb.execute("SELECT id FROM special_restaurants WHERE name = 'Burger House'");
    const burgerId = Number(burgerRes.rows[0]?.id);
    if (burgerId) {
      await targetDb.batch([
        { sql: "INSERT INTO special_restaurant_locations (special_restaurant_id, location_name) VALUES (?, ?)", args: [burgerId, "Trufat"] },
        { sql: "INSERT INTO special_restaurant_locations (special_restaurant_id, location_name) VALUES (?, ?)", args: [burgerId, "Piassa"] },
      ]);
    }
  }

  // Seed sample restaurants if empty
  const restCheck = await targetDb.execute("SELECT COUNT(*) as count FROM restaurants");
  const count = Number(restCheck.rows[0]?.count ?? 0);
  if (count === 0) {
    await targetDb.batch([
      { sql: "INSERT INTO restaurants (name) VALUES (?)", args: ["Askuala"] },
      { sql: "INSERT INTO restaurants (name) VALUES (?)", args: ["Fike"] },
      { sql: "INSERT INTO restaurants (name) VALUES (?)", args: ["Mesi"] },
      { sql: "INSERT INTO restaurants (name) VALUES (?)", args: ["Pepsi"] },
      { sql: "INSERT INTO restaurants (name) VALUES (?)", args: ["Shewit"] },
    ]);

    const r1 = await targetDb.execute("SELECT id FROM restaurants WHERE name = 'Askuala'");
    const r1Id = Number(r1.rows[0]?.id);
    if (r1Id) {
      await targetDb.batch([
        { sql: "INSERT INTO foods (restaurant_id, name, price) VALUES (?, ?, ?)", args: [r1Id, "Special Shiro", 120] },
        { sql: "INSERT INTO foods (restaurant_id, name, price) VALUES (?, ?, ?)", args: [r1Id, "Beef Tibs", 250] },
        { sql: "INSERT INTO foods (restaurant_id, name, price) VALUES (?, ?, ?)", args: [r1Id, "Pasta with Meat", 150] },
      ]);
    }
  }
}
