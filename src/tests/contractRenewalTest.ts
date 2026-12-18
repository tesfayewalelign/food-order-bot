import { createClient } from "@libsql/client";
import fs from "fs";
import {
  DEFAULT_DELIVERY_ALLOWANCE,
  DEFAULT_MEAL_ALLOWANCE,
  approveContractRequestTransaction,
  checkDeliveryContract,
  checkRestaurantContract,
  hasActiveDeliveryContract,
  hasActiveRestaurantContract,
} from "../helpers/contracts.js";
import { executeNormalOrderTransaction } from "../bot/handlers/userHandler.js";

const TEST_DB_PATH = "test_contract_renewal.db";

async function runContractRenewalTests() {
  console.log("🧪 Starting Food & Delivery Contract Renewal Test Suite...\n");

  if (fs.existsSync(TEST_DB_PATH)) {
    fs.unlinkSync(TEST_DB_PATH);
  }

  const testDb = createClient({ url: `file:${TEST_DB_PATH}` });

  await testDb.batch([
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
      delivery_price_per_food REAL DEFAULT 0,
      status TEXT DEFAULT 'pending',
      rider_id INTEGER,
      rider_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,
    `CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      food_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      price_at_order REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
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
      username TEXT,
      phone TEXT NOT NULL,
      campus TEXT NOT NULL,
      request_type TEXT NOT NULL,
      restaurant_id INTEGER,
      restaurant_name TEXT,
      status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );`,
  ]);

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, details?: string) {
    if (condition) {
      console.log(`✅ [PASS] ${testName}`);
      passed++;
    } else {
      console.error(`❌ [FAIL] ${testName}${details ? " - " + details : ""}`);
      failed++;
    }
  }

  try {
    // =========================================================================
    // SCENARIO 1: Food Contract full lifecycle (1st approve -> 30 to 0 -> 2nd approve -> 30)
    // =========================================================================
    const userA = 70001;
    const reqFood1 = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, restaurant_id, restaurant_name, status)
            VALUES (?, 'User A', '+251911000001', 'campus_techno_boys', 'food_contract', 10, 'Askuala', 'pending')
            RETURNING id`,
      args: [userA],
    });
    const reqFood1Id = Number(reqFood1.rows[0]?.id);

    const approveFood1 = await approveContractRequestTransaction(reqFood1Id, testDb);
    assert(
      approveFood1.status === "approved" && approveFood1.allowance === DEFAULT_MEAL_ALLOWANCE,
      "1A: First food contract approval succeeds with 30 meals"
    );

    const activeFood1 = await checkRestaurantContract(userA, 10, "Askuala", testDb);
    assert(
      Number(activeFood1?.remaining_meals) === 30,
      "1B: Active food contract starts at 30 remaining meals"
    );

    // Exhaust all 30 meals across orders
    const orderFood1 = await executeNormalOrderTransaction({
      userId: userA,
      restaurant: "Askuala",
      restaurantId: 10,
      foods: [{ name: "Tibs", quantity: 30, price: 150 }],
      hasRestaurantContract: true,
      hasDeliveryContract: false,
      foodSubtotal: 0,
      deliveryFee: 300,
      deliveryPricePerFood: 10,
      grandTotal: 300,
      foodsSummary: "Tibs x30",
      client: testDb,
    });
    assert(
      orderFood1.remainingMeals === 0,
      "1C: Exhausting 30 meals reports 0 remaining meals"
    );

    const foodRowAfterExhaust = await testDb.execute({
      sql: "SELECT remaining_meals, is_active FROM restaurant_contracts WHERE telegram_id = ? AND restaurant_id = 10",
      args: [userA],
    });
    assert(
      Number(foodRowAfterExhaust.rows[0]?.remaining_meals) === 0 &&
        Number(foodRowAfterExhaust.rows[0]?.is_active) === 0,
      "1D: Exhausted food contract automatically sets is_active = 0"
    );

    assert(
      !(await hasActiveRestaurantContract(userA, 10, "Askuala", testDb)),
      "1E: hasActiveRestaurantContract returns false when remaining_meals is 0"
    );

    // Second Food Contract request & approval
    const reqFood2 = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, restaurant_id, restaurant_name, status)
            VALUES (?, 'User A', '+251911000001', 'campus_techno_boys', 'food_contract', 10, 'Askuala', 'pending')
            RETURNING id`,
      args: [userA],
    });
    const reqFood2Id = Number(reqFood2.rows[0]?.id);

    const approveFood2 = await approveContractRequestTransaction(reqFood2Id, testDb);
    assert(
      approveFood2.status === "approved" && approveFood2.allowance === 30,
      "1F: Second food contract approval after exhaustion succeeds with 30 meals"
    );

    const activeFood2 = await checkRestaurantContract(userA, 10, "Askuala", testDb);
    assert(
      Number(activeFood2?.remaining_meals) === 30 && Number(activeFood2?.is_active) === 1,
      "1G: Second food contract starts fresh at 30 remaining meals"
    );

    // =========================================================================
    // SCENARIO 2: Legacy exhausted row (is_active = 1, remaining_meals = 0) does NOT block 2nd approval
    // =========================================================================
    const userB = 70002;
    await testDb.execute({
      sql: `INSERT INTO restaurant_contracts (telegram_id, restaurant_id, restaurant_name, remaining_meals, is_active)
            VALUES (?, 20, 'Fike', 0, 1)`,
      args: [userB],
    });

    assert(
      !(await hasActiveRestaurantContract(userB, 20, "Fike", testDb)),
      "2A: Legacy exhausted food contract (is_active=1, remaining=0) is treated as inactive"
    );

    const reqFoodLegacy = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, restaurant_id, restaurant_name, status)
            VALUES (?, 'User B', '+251911000002', 'campus_techno_boys', 'food_contract', 20, 'Fike', 'pending')
            RETURNING id`,
      args: [userB],
    });
    const approveFoodLegacy = await approveContractRequestTransaction(
      Number(reqFoodLegacy.rows[0]?.id),
      testDb
    );
    assert(
      approveFoodLegacy.status === "approved",
      "2B: Approving food contract succeeds even when legacy exhausted row had is_active=1"
    );
    const activeFoodB = await checkRestaurantContract(userB, 20, "Fike", testDb);
    assert(
      Number(activeFoodB?.remaining_meals) === 30,
      "2C: User B receives fresh 30 meals after legacy exhausted row is closed"
    );

    // =========================================================================
    // SCENARIO 3: Delivery Contract full lifecycle (1st -> 30 to 0 -> 2nd -> 30) & partial renewal
    // =========================================================================
    const userC = 70003;
    const reqDel1 = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, status)
            VALUES (?, 'User C', '+251911000003', 'campus_techno_boys', 'delivery_contract', 'pending')
            RETURNING id`,
      args: [userC],
    });
    const approveDel1 = await approveContractRequestTransaction(
      Number(reqDel1.rows[0]?.id),
      testDb
    );
    assert(
      approveDel1.status === "approved" && approveDel1.allowance === DEFAULT_DELIVERY_ALLOWANCE,
      "3A: First delivery contract approval succeeds with 30 deliveries"
    );

    // Use 29 deliveries, leaving 1 remaining
    const orderDel1 = await executeNormalOrderTransaction({
      userId: userC,
      restaurant: "Askuala",
      restaurantId: 10,
      foods: [{ name: "Shiro", quantity: 29, price: 100 }],
      hasRestaurantContract: false,
      hasDeliveryContract: true,
      foodSubtotal: 2900,
      deliveryFee: 0,
      deliveryPricePerFood: 0,
      grandTotal: 2900,
      foodsSummary: "Shiro x29",
      client: testDb,
    });
    assert(orderDel1.remainingDeliveries === 1, "3B: 29 items leaves 1 delivery remaining");

    // Exhaust final 1 delivery
    const orderDel2 = await executeNormalOrderTransaction({
      userId: userC,
      restaurant: "Askuala",
      restaurantId: 10,
      foods: [{ name: "Shiro", quantity: 1, price: 100 }],
      hasRestaurantContract: false,
      hasDeliveryContract: true,
      foodSubtotal: 100,
      deliveryFee: 0,
      deliveryPricePerFood: 0,
      grandTotal: 100,
      foodsSummary: "Shiro x1",
      client: testDb,
    });
    assert(orderDel2.remainingDeliveries === 0, "3C: Exhausting final delivery reports 0 remaining");
    assert(
      !(await hasActiveDeliveryContract(userC, testDb)),
      "3D: hasActiveDeliveryContract is false after reaching 0"
    );

    // Second Delivery Contract request & approval
    const reqDel2 = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, status)
            VALUES (?, 'User C', '+251911000003', 'campus_techno_boys', 'delivery_contract', 'pending')
            RETURNING id`,
      args: [userC],
    });
    const approveDel2 = await approveContractRequestTransaction(
      Number(reqDel2.rows[0]?.id),
      testDb
    );
    assert(
      approveDel2.status === "approved",
      "3E: Second delivery contract approval succeeds after reaching 0"
    );
    const activeDel2 = await checkDeliveryContract(userC, testDb);
    assert(
      Number(activeDel2?.remaining_deliveries) === 30,
      "3F: Second delivery contract starts at 30 remaining deliveries"
    );

    // =========================================================================
    // SCENARIO 4: Duplicate pending request while already at 30 is blocked as already_active,
    // while partial balance (< 30) renewal succeeds when approved by admin
    // =========================================================================
    const reqDelDup = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, status)
            VALUES (?, 'User C', '+251911000003', 'campus_techno_boys', 'delivery_contract', 'pending')
            RETURNING id`,
      args: [userC],
    });
    const approveDelDup = await approveContractRequestTransaction(
      Number(reqDelDup.rows[0]?.id),
      testDb
    );
    assert(
      approveDelDup.status === "already_active",
      "4A: Duplicate approval while contract is still at 30 is blocked as already_active"
    );

    // Consume 29 deliveries so userC has 1 left, then requests renewal for a 2-item order
    await executeNormalOrderTransaction({
      userId: userC,
      restaurant: "Askuala",
      restaurantId: 10,
      foods: [{ name: "Shiro", quantity: 29, price: 100 }],
      hasRestaurantContract: false,
      hasDeliveryContract: true,
      foodSubtotal: 2900,
      deliveryFee: 0,
      deliveryPricePerFood: 0,
      grandTotal: 2900,
      foodsSummary: "Shiro x29",
      client: testDb,
    });
    const reqDelRenew = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, status)
            VALUES (?, 'User C', '+251911000003', 'campus_techno_boys', 'delivery_contract', 'pending')
            RETURNING id`,
      args: [userC],
    });
    const approveDelRenew = await approveContractRequestTransaction(
      Number(reqDelRenew.rows[0]?.id),
      testDb
    );
    assert(
      approveDelRenew.status === "approved",
      "4B: Admin approval of renewal request when user has 1 (< 30) remaining activates fresh 30"
    );
    const activeDelRenew = await checkDeliveryContract(userC, testDb);
    assert(
      Number(activeDelRenew?.remaining_deliveries) === 30,
      "4C: Renewed delivery contract starts at 30 remaining deliveries"
    );

    // =========================================================================
    // SCENARIO 5: Custom restaurant contract isolation (no restaurant_id)
    // =========================================================================
    const userD = 70004;
    const reqCustom1 = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, restaurant_id, restaurant_name, status)
            VALUES (?, 'User D', '+251911000004', 'campus_agri', 'food_contract', NULL, 'Campus Cafe', 'pending')
            RETURNING id`,
      args: [userD],
    });
    const reqCustom2 = await testDb.execute({
      sql: `INSERT INTO contract_requests (telegram_id, user_name, phone, campus, request_type, restaurant_id, restaurant_name, status)
            VALUES (?, 'User D', '+251911000004', 'campus_agri', 'food_contract', NULL, 'Green Lounge', 'pending')
            RETURNING id`,
      args: [userD],
    });
    const resC1 = await approveContractRequestTransaction(Number(reqCustom1.rows[0]?.id), testDb);
    const resC2 = await approveContractRequestTransaction(Number(reqCustom2.rows[0]?.id), testDb);
    assert(
      resC1.status === "approved" && resC2.status === "approved",
      "5A: Approving custom restaurant contracts for two different restaurants does not collide"
    );
    const cafeContract = await checkRestaurantContract(userD, undefined, "campus cafe", testDb);
    assert(
      Number(cafeContract?.remaining_meals) === 30,
      "5B: Custom restaurant contract lookup matches case-insensitively"
    );
  } finally {
    testDb.close();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  }

  console.log(`\n📊 Contract Renewal Test Summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runContractRenewalTests().catch((err) => {
  console.error("❌ Test runner crashed:", err);
  process.exit(1);
});
