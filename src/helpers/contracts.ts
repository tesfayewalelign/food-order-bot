import { Client } from "@libsql/client";
import { db } from "../config/db.js";

export const DEFAULT_MEAL_ALLOWANCE = 30;
export const DEFAULT_DELIVERY_ALLOWANCE = 30;

function buildRestaurantContractFilter(
  restaurantId?: string | number | null,
  restaurantName?: string | null
): { clause: string; args: any[] } | null {
  const numericId =
    restaurantId !== undefined && restaurantId !== null && restaurantId !== ""
      ? Number(restaurantId)
      : NaN;
  const trimmedName = restaurantName ? restaurantName.trim() : "";

  if (!isNaN(numericId) && numericId > 0 && trimmedName) {
    return {
      clause: " AND (restaurant_id = ? OR LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?)))",
      args: [numericId, trimmedName],
    };
  }
  if (!isNaN(numericId) && numericId > 0) {
    return {
      clause: " AND restaurant_id = ?",
      args: [numericId],
    };
  }
  if (trimmedName) {
    return {
      clause: " AND LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?))",
      args: [trimmedName],
    };
  }
  return null;
}

export async function checkRestaurantContract(
  userId: number,
  restaurantId?: string | number,
  restaurantName?: string,
  dbClient: Client = db
) {
  try {
    const filter = buildRestaurantContractFilter(restaurantId, restaurantName);
    if (!filter) return null;

    const sql =
      "SELECT * FROM restaurant_contracts WHERE telegram_id = ? AND is_active = 1 AND remaining_meals > 0" +
      filter.clause +
      " ORDER BY id DESC LIMIT 1";
    const result = await dbClient.execute({ sql, args: [userId, ...filter.args] });
    return result.rows.length > 0 ? result.rows[0] : null;
  } catch (err) {
    console.error("checkRestaurantContract error:", err);
    return null;
  }
}

export async function checkDeliveryContract(userId: number, dbClient: Client = db) {
  try {
    const result = await dbClient.execute({
      sql: "SELECT * FROM delivery_contracts WHERE telegram_id = ? AND is_active = 1 AND remaining_deliveries > 0 ORDER BY id DESC LIMIT 1",
      args: [userId],
    });
    return result.rows.length > 0 ? result.rows[0] : null;
  } catch (err) {
    console.error("checkDeliveryContract error:", err);
    return null;
  }
}

export async function getUserContract(userId: number, dbClient: Client = db) {
  return checkDeliveryContract(userId, dbClient);
}

export async function hasActiveRestaurantContract(
  userId: number,
  restaurantId?: number | null,
  restaurantName?: string | null,
  dbClient: Client = db
): Promise<boolean> {
  try {
    let sql = "SELECT id FROM restaurant_contracts WHERE telegram_id = ? AND is_active = 1 AND remaining_meals > 0";
    let args: any[] = [userId];
    const filter = buildRestaurantContractFilter(restaurantId, restaurantName);
    if (filter) {
      sql += filter.clause;
      args.push(...filter.args);
    }
    const result = await dbClient.execute({ sql, args });
    return result.rows.length > 0;
  } catch (err) {
    console.error("hasActiveRestaurantContract error:", err);
    return false;
  }
}

export async function hasActiveDeliveryContract(userId: number, dbClient: Client = db): Promise<boolean> {
  try {
    const result = await dbClient.execute({
      sql: "SELECT id FROM delivery_contracts WHERE telegram_id = ? AND is_active = 1 AND remaining_deliveries > 0",
      args: [userId],
    });
    return result.rows.length > 0;
  } catch (err) {
    console.error("hasActiveDeliveryContract error:", err);
    return false;
  }
}

export type ApproveContractResult =
  | { status: "not_found" }
  | { status: "already_approved" }
  | { status: "already_rejected" }
  | { status: "already_active_request" }
  | { status: "already_processed"; existingStatus: string }
  | {
      status: "already_active";
      requestType: "food_contract" | "delivery_contract";
      telegramId: number;
      restaurantName?: string;
      remaining: number;
    }
  | {
      status: "approved";
      requestType: "food_contract" | "delivery_contract";
      telegramId: number;
      restaurantName?: string;
      allowance: number;
    };

/**
 * Atomically approves a pending contract request, closes any exhausted or superseded
 * contracts of the same scope, and activates a fresh 30-unit contract.
 */
export async function approveContractRequestTransaction(
  reqId: number,
  dbClient: Client = db
): Promise<ApproveContractResult> {
  const tx = await dbClient.transaction("write");
  try {
    const res = await tx.execute({
      sql: "SELECT * FROM contract_requests WHERE id = ?",
      args: [reqId],
    });
    const r = res.rows[0];

    if (!r) {
      await tx.rollback();
      return { status: "not_found" };
    }
    if (r.status === "approved") {
      await tx.rollback();
      return { status: "already_approved" };
    }
    if (r.status === "rejected") {
      await tx.rollback();
      return { status: "already_rejected" };
    }
    if (r.status === "already_active") {
      await tx.rollback();
      return { status: "already_active_request" };
    }
    if (r.status !== "pending") {
      await tx.rollback();
      return { status: "already_processed", existingStatus: String(r.status) };
    }

    const telegramId = Number(r.telegram_id);

    if (r.request_type === "food_contract") {
      const restId = r.restaurant_id ? Number(r.restaurant_id) : null;
      const restName = String(r.restaurant_name || "Custom Restaurant");
      const filter = buildRestaurantContractFilter(restId, restName);

      // Check if an active, unused full contract already exists (e.g. from duplicate request)
      const activeSql =
        "SELECT id, remaining_meals FROM restaurant_contracts WHERE telegram_id = ? AND is_active = 1 AND remaining_meals > 0" +
        (filter ? filter.clause : "") +
        " ORDER BY id DESC LIMIT 1";
      const activeRes = await tx.execute({
        sql: activeSql,
        args: [telegramId, ...(filter ? filter.args : [])],
      });
      const existing = activeRes.rows[0];

      if (existing && Number(existing.remaining_meals) >= DEFAULT_MEAL_ALLOWANCE) {
        await tx.execute({
          sql: "UPDATE contract_requests SET status = 'already_active' WHERE id = ?",
          args: [reqId],
        });
        await tx.commit();
        return {
          status: "already_active",
          requestType: "food_contract",
          telegramId,
          restaurantName: restName,
          remaining: Number(existing.remaining_meals),
        };
      }

      // Close any exhausted or superseded contracts for this user & restaurant before activating 30 meals
      const closeSql =
        "UPDATE restaurant_contracts SET is_active = 0 WHERE telegram_id = ? AND is_active = 1" +
        (filter ? filter.clause : "");
      await tx.execute({
        sql: closeSql,
        args: [telegramId, ...(filter ? filter.args : [])],
      });

      await tx.execute({
        sql: `INSERT INTO restaurant_contracts (telegram_id, restaurant_id, restaurant_name, remaining_meals, is_active)
              VALUES (?, ?, ?, ?, 1)`,
        args: [telegramId, restId, restName, DEFAULT_MEAL_ALLOWANCE],
      });

      await tx.execute({
        sql: "UPDATE contract_requests SET status = 'approved' WHERE id = ?",
        args: [reqId],
      });

      // Mark any older duplicate pending food contract requests for the same restaurant as superseded
      const supersedeSql =
        "UPDATE contract_requests SET status = 'superseded' WHERE telegram_id = ? AND request_type = 'food_contract' AND status = 'pending' AND id != ?" +
        (filter ? filter.clause : "");
      await tx.execute({
        sql: supersedeSql,
        args: [telegramId, reqId, ...(filter ? filter.args : [])],
      });

      await tx.commit();
      return {
        status: "approved",
        requestType: "food_contract",
        telegramId,
        restaurantName: restName,
        allowance: DEFAULT_MEAL_ALLOWANCE,
      };
    } else {
      const activeRes = await tx.execute({
        sql: `SELECT id, remaining_deliveries FROM delivery_contracts
              WHERE telegram_id = ? AND is_active = 1 AND remaining_deliveries > 0
              ORDER BY id DESC LIMIT 1`,
        args: [telegramId],
      });
      const existing = activeRes.rows[0];

      if (existing && Number(existing.remaining_deliveries) >= DEFAULT_DELIVERY_ALLOWANCE) {
        await tx.execute({
          sql: "UPDATE contract_requests SET status = 'already_active' WHERE id = ?",
          args: [reqId],
        });
        await tx.commit();
        return {
          status: "already_active",
          requestType: "delivery_contract",
          telegramId,
          remaining: Number(existing.remaining_deliveries),
        };
      }

      // Close any exhausted or superseded active delivery contracts before activating 30 deliveries
      await tx.execute({
        sql: "UPDATE delivery_contracts SET is_active = 0 WHERE telegram_id = ? AND is_active = 1",
        args: [telegramId],
      });

      await tx.execute({
        sql: `INSERT INTO delivery_contracts (telegram_id, campus, remaining_deliveries, is_active)
              VALUES (?, ?, ?, 1)`,
        args: [telegramId, String(r.campus || ""), DEFAULT_DELIVERY_ALLOWANCE],
      });

      await tx.execute({
        sql: "UPDATE contract_requests SET status = 'approved' WHERE id = ?",
        args: [reqId],
      });

      // Mark any older duplicate pending delivery contract requests as superseded
      await tx.execute({
        sql: `UPDATE contract_requests SET status = 'superseded'
              WHERE telegram_id = ? AND request_type = 'delivery_contract' AND status = 'pending' AND id != ?`,
        args: [telegramId, reqId],
      });

      await tx.commit();
      return {
        status: "approved",
        requestType: "delivery_contract",
        telegramId,
        allowance: DEFAULT_DELIVERY_ALLOWANCE,
      };
    }
  } catch (err) {
    try {
      await tx.rollback();
    } catch {}
    throw err;
  }
}
