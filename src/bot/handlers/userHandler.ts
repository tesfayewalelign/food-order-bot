import { Telegraf, Context, Markup } from "telegraf";
import { db } from "../../config/db.js";
import { Client } from "@libsql/client";
import { userState, resetUserState, initUserState, UserState } from "../../helpers/state.js";
import {
  getMainMenuKeyboard,
  customerMenuKeyboard,
  riderMenuKeyboard,
  adminReplyKeyboard,
  getHelpMenuKeyboard,
  campusKeyboard,
  getRestaurantKeyboard,
  getFoodKeyboard,
  mealTypeKeyboard,
  restaurantContractKeyboard,
  deliveryContractKeyboard,
  quantityKeyboard,
  confirmKeyboard,
} from "../../helpers/keyboards.js";
import { COMPANY_CONTACT } from "../../config/company.js";
import { checkRestaurantContract, checkDeliveryContract } from "../../helpers/contracts.js";
import { getUserRole } from "../../helpers/roles.js";
import { getApplicableDeliveryPrice } from "../../helpers/deliveryPricing.js";
import { isValidCustomerName, isValidPhoneNumber, normalizePhoneNumber } from "../../helpers/utils.js";
import {
  getSpecialRestaurantKeyboard,
  getSpecialLocationKeyboard,
  specialOrderItemsKeyboard,
  specialOrderPriceKnowledgeKeyboard,
  specialOrderReviewKeyboard,
  getSpecialOrderCustomerFinalConfirmKeyboard,
} from "../../helpers/specialOrderKeyboards.js";
import {
  notifyAdminsNewSpecialOrder,
  broadcastSpecialOrderToRiders,
} from "../../helpers/specialOrderNotify.js";

function isTextMessage(msg: any): msg is { text: string } {
  return msg && typeof msg.text === "string";
}

function isContactMessage(msg: any): msg is { contact: { phone_number: string } } {
  return msg && msg.contact && typeof msg.contact.phone_number === "string";
}

const getCallbackData = (ctx: Context) =>
  (ctx.callbackQuery as { data?: string } | undefined)?.data ?? null;


function escapeMarkdown(str?: string): string {
  if (!str) return "";
  return str.replace(/[_*`\[\]]/g, "\\$&");
}

function escapeHTML(str?: string): string {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatPhoneLink(phone?: string): string {
  if (!phone) return "N/A";
  return phone.trim();
}

function formatCampusName(campus?: string): string {
  if (!campus) return "N/A";
  return campus
    .replace(/^campus_/, "")
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

async function sendSpecialOrderCartSummary(ctx: Context, state: UserState) {
  const itemsText = (state.soItems || [])
    .map((item) => `• *${escapeMarkdown(item.name)}* × ${item.quantity}`)
    .join("\n");

  return ctx.reply(
    `📋 *Special Order Items Cart:*\n\n${itemsText}\n\nWould you like to add another item or finish?`,
    {
      parse_mode: "Markdown",
      reply_markup: specialOrderItemsKeyboard.reply_markup,
    }
  );
}

async function sendSpecialOrderPreliminaryReview(ctx: Context, state: UserState) {
  const itemsList = (state.soItems || [])
    .map((item) => {
      const p = (item.customerPrice !== null && item.customerPrice !== undefined)
        ? `${item.customerPrice} ETB`
        : "Price unknown";
      return `• *${escapeMarkdown(item.name)}* × ${item.quantity} — ${p}`;
    })
    .join("\n");

  const campusLabel = formatCampusName(state.soDeliveryCampus || state.campus);

  const summary =
    `⭐ *Special Order Request*\n\n` +
    `👤 *Name:* ${escapeMarkdown(state.name || "Customer")}\n` +
    `📞 *Phone:* ${escapeMarkdown(formatPhoneLink(state.phone))}\n` +
    `🏫 *Delivery:* ${escapeMarkdown(campusLabel)}\n\n` +
    `🏪 *Restaurant:* ${escapeMarkdown(state.soRestaurant || "N/A")}\n` +
    `📍 *Restaurant Location:* ${escapeMarkdown(state.soLocation || "N/A")}\n\n` +
    `🍔 *Items:*\n${itemsList}\n\n` +
    `Please review your request and click *📤 Submit Request* when ready.`;

  return ctx.reply(summary, {
    parse_mode: "Markdown",
    reply_markup: specialOrderReviewKeyboard.reply_markup,
  });
}

export interface PlaceNormalOrderParams {
  userId: number;
  name?: string;
  phone?: string;
  campus?: string;
  restaurant?: string;
  restaurantId?: number | string | null;
  mealType?: string;
  foods: Array<{ name: string; quantity: number; price: number }>;
  hasRestaurantContract?: boolean;
  hasDeliveryContract?: boolean;
  foodSubtotal: number;
  deliveryFee: number;
  deliveryPricePerFood: number;
  grandTotal: number;
  foodsSummary: string;
  client?: Client;
}

export interface PlaceNormalOrderResult {
  orderId: number;
  remainingDeliveries?: number;
  remainingMeals?: number;
}

export async function executeNormalOrderTransaction(
  params: PlaceNormalOrderParams
): Promise<PlaceNormalOrderResult> {
  const dbClient = params.client || db;
  const tx = await dbClient.transaction("write");

  try {
    // 1. Decrement restaurant contract meals if applicable
    let remainingMeals: number | undefined;
    if (params.hasRestaurantContract) {
      const totalMeals = params.foods.reduce((acc, f) => acc + f.quantity, 0);
      const hasRestId =
        params.restaurantId !== undefined &&
        params.restaurantId !== null &&
        !isNaN(Number(params.restaurantId)) &&
        Number(params.restaurantId) > 0;
      const restaurantName = params.restaurant?.trim();

      let restSql: string;
      let restArgs: any[];

      if (hasRestId) {
        restSql = `UPDATE restaurant_contracts
              SET remaining_meals = remaining_meals - ?,
                  is_active = CASE WHEN remaining_meals - ? <= 0 THEN 0 ELSE 1 END
              WHERE id = (
                SELECT id FROM restaurant_contracts
                WHERE telegram_id = ?
                  AND is_active = 1
                  AND (restaurant_id = ? OR LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?)))
                  AND remaining_meals >= ?
                ORDER BY id DESC
                LIMIT 1
              )`;
        restArgs = [
          totalMeals,
          totalMeals,
          params.userId,
          Number(params.restaurantId),
          restaurantName || "",
          totalMeals,
        ];
      } else if (restaurantName) {
        restSql = `UPDATE restaurant_contracts
              SET remaining_meals = remaining_meals - ?,
                  is_active = CASE WHEN remaining_meals - ? <= 0 THEN 0 ELSE 1 END
              WHERE id = (
                SELECT id FROM restaurant_contracts
                WHERE telegram_id = ?
                  AND is_active = 1
                  AND LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?))
                  AND remaining_meals >= ?
                ORDER BY id DESC
                LIMIT 1
              )`;
        restArgs = [totalMeals, totalMeals, params.userId, restaurantName, totalMeals];
      } else {
        throw new Error("Insufficient restaurant contract balance or no active contract found.");
      }

      const restRes = await tx.execute({
        sql: restSql,
        args: restArgs,
      });

      if (restRes.rowsAffected === 0) {
        throw new Error("Insufficient restaurant contract balance or no active contract found.");
      }

      const remMealsRes = await tx.execute({
        sql: hasRestId
          ? `SELECT remaining_meals FROM restaurant_contracts
             WHERE telegram_id = ? AND is_active = 1 AND remaining_meals > 0
               AND (restaurant_id = ? OR LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?)))
             ORDER BY id DESC LIMIT 1`
          : `SELECT remaining_meals FROM restaurant_contracts
             WHERE telegram_id = ? AND is_active = 1 AND remaining_meals > 0
               AND LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?))
             ORDER BY id DESC LIMIT 1`,
        args: hasRestId
          ? [params.userId, Number(params.restaurantId), restaurantName || ""]
          : [params.userId, restaurantName || ""],
      });
      remainingMeals = remMealsRes.rows[0] ? Number(remMealsRes.rows[0].remaining_meals) : 0;
    }

    // 2. Decrement delivery contract units if applicable
    let remainingDeliveries: number | undefined;
    if (params.hasDeliveryContract) {
      const totalItems = params.foods.reduce((acc, f) => acc + f.quantity, 0);
      const delRes = await tx.execute({
        sql: `UPDATE delivery_contracts
              SET remaining_deliveries = remaining_deliveries - ?,
                  is_active = CASE WHEN remaining_deliveries - ? <= 0 THEN 0 ELSE 1 END
              WHERE id = (
                SELECT id FROM delivery_contracts
                WHERE telegram_id = ? AND is_active = 1 AND remaining_deliveries >= ?
                ORDER BY id DESC
                LIMIT 1
              )`,
        args: [totalItems, totalItems, params.userId, totalItems],
      });

      if (delRes.rowsAffected === 0) {
        throw new Error("Insufficient delivery contract balance or no active contract found.");
      }

      const remRes = await tx.execute({
        sql: `SELECT remaining_deliveries FROM delivery_contracts
              WHERE telegram_id = ? AND is_active = 1 AND remaining_deliveries > 0
              ORDER BY id DESC LIMIT 1`,
        args: [params.userId],
      });
      remainingDeliveries = remRes.rows[0] ? Number(remRes.rows[0].remaining_deliveries) : 0;
    }

    // 3. Insert order record
    const orderRes = await tx.execute({
      sql: `INSERT INTO orders (telegram_id, user_name, phone, campus, restaurant, meal_type, restaurant_id, foods_summary, has_restaurant_contract, has_delivery_contract, food_total, delivery_fee, total_price, delivery_price_per_food, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
            RETURNING id;`,
      args: [
        params.userId,
        params.name || "Customer",
        params.phone || "",
        params.campus || "",
        params.restaurant || "",
        params.mealType || "",
        params.restaurantId ? Number(params.restaurantId) : null,
        params.foodsSummary,
        params.hasRestaurantContract ? 1 : 0,
        params.hasDeliveryContract ? 1 : 0,
        params.foodSubtotal,
        params.deliveryFee,
        params.grandTotal,
        params.deliveryPricePerFood,
      ],
    });

    const orderId = Number(orderRes.rows[0]?.id ?? orderRes.lastInsertRowid);
    if (!orderId || isNaN(orderId)) {
      throw new Error("Failed to retrieve order ID after insertion.");
    }

    // 4. Insert order items with price_at_order preservation
    for (const item of params.foods) {
      const itemRes = await tx.execute({
        sql: `INSERT INTO order_items (order_id, food_name, quantity, price_at_order)
              VALUES (?, ?, ?, ?)`,
        args: [orderId, item.name, item.quantity, item.price],
      });
      if (itemRes.rowsAffected === 0) {
        throw new Error(`Failed to insert order item: ${item.name}`);
      }
    }

    // 5. Commit transaction
    await tx.commit();
    return { orderId, remainingDeliveries, remainingMeals };
  } catch (txErr) {
    if (!tx.closed) {
      await tx.rollback().catch(() => {});
    }
    throw txErr;
  } finally {
    if (!tx.closed) {
      tx.close();
    }
  }
}

export function handleUserFlow(
  bot: Telegraf<Context>,
  ADMIN_IDS: number[],
  DRIVER_IDS: number[]
) {
  bot.on("message", async (ctx) => {
    try {
      const userId = ctx.from?.id;
      if (!userId) return;

      const role = await getUserRole(userId);
      const msg = ctx.message;
      if (!msg || !("text" in msg || "contact" in msg)) return;
      if ("text" in msg && msg.text.startsWith("/")) return;

      // Handle role-specific main menu button
      if ("text" in msg && msg.text === "🏠 Main Menu") {
        resetUserState(userId);
        if (role === "admin") {
          return ctx.reply("🏠 *Admin Main Menu*", {
            parse_mode: "Markdown",
            ...adminReplyKeyboard,
          });
        }
        if (role === "rider") {
          return ctx.reply("🏠 *Rider Main Menu*", {
            parse_mode: "Markdown",
            ...riderMenuKeyboard,
          });
        }
        return ctx.reply("🏠 *Main Menu*", {
          parse_mode: "Markdown",
          ...customerMenuKeyboard,
        });
      }

      // If user is Admin or Rider and sending text non-ordering messages, let their respective handlers deal with it
      if (role === "admin" || role === "rider") {
        return;
      }

      let state = userState.get(userId);
      if (!state || !state.phone || !state.name || !isValidCustomerName(state.name) || !isValidPhoneNumber(state.phone)) {
        const profRes = await db.execute({
          sql: "SELECT name, phone, campus FROM profiles WHERE telegram_id = ?",
          args: [userId],
        });
        const profile = profRes.rows[0];

        if (!profile || !profile.name || !profile.phone || !isValidPhoneNumber(String(profile.phone)) || !isValidCustomerName(String(profile.name))) {
          state = {
            step: "profile_ask_name",
            name: "",
            phone: "",
            campus: profile?.campus ? String(profile.campus) : "",
            foods: [],
            cartFoods: [],
          };
          userState.set(userId, state);
          return ctx.reply(
            "👤 *Welcome to Campus Food Delivery!*\n\nPlease enter your full name to get started:",
            { parse_mode: "Markdown" }
          );
        }

        if (!state) {
          state = {
            step: "idle",
            name: String(profile.name),
            phone: normalizePhoneNumber(String(profile.phone)),
            campus: String(profile.campus || ""),
            foods: [],
            cartFoods: [],
          };
          userState.set(userId, state);
        } else {
          state.name = String(profile.name);
          state.phone = normalizePhoneNumber(String(profile.phone));
          state.campus = state.campus || String(profile.campus || "");
        }
      }

      if (state.step === "profile_ask_name" && isTextMessage(msg)) {
        const inputName = msg.text.trim();
        if (!isValidCustomerName(inputName)) {
          return ctx.reply("⚠️ Please enter a valid full name (e.g., Abebe Kebede):");
        }
        state.name = inputName;
        state.step = "profile_ask_phone";
        userState.set(userId, state);

        return ctx.reply(
          `📞 Thank you, *${state.name}*! Please share your phone number to complete registration:`,
          {
            parse_mode: "Markdown",
            ...Markup.keyboard([
              Markup.button.contactRequest("📱 Share Phone"),
            ]).resize(),
          }
        );
      }

      if (
        state.step === "profile_ask_phone" &&
        (isContactMessage(msg) || isTextMessage(msg))
      ) {
        const rawPhone = isContactMessage(msg)
          ? msg.contact.phone_number
          : (msg as any).text.trim();

        if (!isValidPhoneNumber(rawPhone)) {
          return ctx.reply(
            "⚠️ Please provide a valid phone number (e.g., 0911223344 or tap 📱 Share Phone):"
          );
        }

        const phone = normalizePhoneNumber(rawPhone);
        state.phone = phone;
        state.step = "idle";
        userState.set(userId, state);

        await db.execute({
          sql: `INSERT INTO profiles (telegram_id, name, phone, campus)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(telegram_id) DO UPDATE SET name=excluded.name, phone=excluded.phone;`,
          args: [userId, state.name || "User", state.phone || "", state.campus || ""],
        });

        return ctx.reply(
          `👋 *Welcome to Campus Food Delivery, ${state.name}!*\n\n` +
            `🎉 Registration complete! You can now browse food, view past orders, or contact support using the buttons below.`,
          {
            parse_mode: "Markdown",
            ...customerMenuKeyboard,
          }
        );
      }

      if (state.step === "custom_restaurant_name" && isTextMessage(msg)) {
        state.restaurant = msg.text.trim();
        state.restaurantId = undefined;
        state.step = "ask_restaurant_contract";

        return applyOrPromptRestaurantContract(ctx, state, false);
      }

      if (state.step === "custom_food_name" && isTextMessage(msg)) {
        state.currentFood = msg.text.trim();
        state.step = "ask_custom_price";

        return ctx.reply(
          `💲 Enter the price for *${state.currentFood}* (e.g. 150):`,
          { parse_mode: "Markdown" }
        );
      }

      if (state.step === "ask_custom_price" && isTextMessage(msg)) {
        const price = Number(msg.text.trim());
        if (isNaN(price) || price < 0) {
          return ctx.reply("⚠️ Invalid price. Please enter a valid number (e.g. 150).");
        }

        state.currentFoodPrice = price;
        state.step = "waiting_for_quantity";

        return ctx.reply(
          `🔢 How many *${state.currentFood}* would you like?`,
          {
            parse_mode: "Markdown",
            reply_markup: quantityKeyboard.reply_markup,
          }
        );
      }

      if (state.step === "waiting_for_custom_quantity" && isTextMessage(msg)) {
        const quantity = Number(msg.text.trim());
        if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 50) {
          return ctx.reply("⚠️ Invalid quantity. Please enter a whole number between 1 and 50.");
        }

        state.foods.push({
          name: state.currentFood!,
          quantity,
          price: state.currentFoodPrice!,
        });

        state.currentFood = undefined;
        state.currentFoodPrice = undefined;
        state.step = "select_food";

        const foodKb = await getFoodKeyboard(state.restaurantId);
        return ctx.reply(
          `✅ Added! Select another food item or press ✅ Done Selecting Foods.`,
          { reply_markup: foodKb.reply_markup }
        );
      }

      if (state.step === "waiting_for_complaint" && isTextMessage(msg)) {
        const complaintText = msg.text.trim();
        state.step = "idle";
        userState.set(userId, state);

        try {
          const userName = state.name || ctx.from?.first_name || "Customer";
          const userPhone = state.phone || "N/A";

          await db.execute({
            sql: "INSERT INTO complaints (telegram_id, user_name, user_phone, message, status) VALUES (?, ?, ?, ?, 'pending')",
            args: [userId, userName, userPhone, complaintText],
          });

          const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map(id => Number(id.trim())).filter(id => !isNaN(id));
          for (const adminId of adminIds) {
            try {
              await bot.telegram.sendMessage(
                adminId,
                `⚠️ *New Complaint Received*\n\n` +
                  `👤 *User:* ${userName} (${userId})\n` +
                  `📞 *Phone:* ${formatPhoneLink(userPhone)}\n` +
                  `💬 *Complaint:* ${complaintText}`,
                { parse_mode: "Markdown" }
              );
            } catch (err) {
              console.error(`Failed to notify admin ${adminId}:`, err);
            }
          }

          return ctx.reply(
            "✅ Thank you! Your complaint has been submitted to the organization.",
            customerMenuKeyboard
          );
        } catch (err) {
          console.error("Complaint handling error:", err);
          return ctx.reply(
            "✅ Thank you! Your complaint has been submitted.",
            customerMenuKeyboard
          );
        }
      }

      if (state.step === "so_custom_restaurant" && isTextMessage(msg)) {
        const restName = msg.text.trim();
        if (!restName) {
          return ctx.reply("⚠️ Please enter a valid restaurant name.");
        }
        state.soRestaurant = restName;
        state.soRestaurantId = null;
        state.step = "so_choose_location";

        const locKb = await getSpecialLocationKeyboard(null);
        return ctx.reply(
          `📍 *Where is ${escapeMarkdown(state.soRestaurant)} located?*`,
          {
            parse_mode: "Markdown",
            reply_markup: locKb.reply_markup,
          }
        );
      }

      if (state.step === "so_custom_location" && isTextMessage(msg)) {
        const locName = msg.text.trim();
        if (!locName) {
          return ctx.reply("⚠️ Please enter a valid location.");
        }
        state.soLocation = locName;
        state.step = "so_ask_food_name";

        return ctx.reply(
          `🍔 *What food would you like to order?*\n\n(e.g., Burger, Pizza, Chicken Burger)`,
          { parse_mode: "Markdown" }
        );
      }

      if (state.step === "so_ask_food_name" && isTextMessage(msg)) {
        const foodName = msg.text.trim();
        if (!foodName) {
          return ctx.reply("⚠️ Please enter a valid food name.");
        }
        state.soCurrentFoodName = foodName;
        state.step = "so_ask_quantity";

        return ctx.reply(
          `🔢 How many *${escapeMarkdown(foodName)}* would you like?`,
          {
            parse_mode: "Markdown",
            reply_markup: quantityKeyboard.reply_markup,
          }
        );
      }

      if (state.step === "so_ask_custom_quantity" && isTextMessage(msg)) {
        const quantity = Number(msg.text.trim());
        if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 100) {
          return ctx.reply("⚠️ Invalid quantity. Please enter a whole number between 1 and 100.");
        }

        if (!state.soItems) state.soItems = [];
        state.soItems.push({
          name: state.soCurrentFoodName!,
          quantity,
          customerPrice: null,
        });
        state.soCurrentFoodName = undefined;
        state.step = "so_ask_quantity";

        return sendSpecialOrderCartSummary(ctx, state);
      }

      if (state.step === "so_ask_item_price" && isTextMessage(msg)) {
        const input = msg.text.trim();
        let price: number | null = null;
        if (input.toLowerCase() === "unknown" || input.toLowerCase() === "skip" || input === "0") {
          price = null;
        } else {
          price = Number(input);
          if (isNaN(price) || price <= 0) {
            return ctx.reply("⚠️ Invalid price. Please enter a valid positive number (e.g. 120) or 0/skip if unknown.");
          }
        }

        const idx = state.soCurrentItemIndex || 0;
        if (state.soItems && state.soItems[idx]) {
          state.soItems[idx].customerPrice = price;
        }

        state.soCurrentItemIndex = idx + 1;

        if (state.soItems && state.soCurrentItemIndex < state.soItems.length) {
          const nextItem = state.soItems[state.soCurrentItemIndex];
          return ctx.reply(
            `💰 Enter the price for *${escapeMarkdown(nextItem?.name || "item")}* (per unit in ETB):`,
            { parse_mode: "Markdown" }
          );
        } else {
          state.step = "so_confirm_review";
          return sendSpecialOrderPreliminaryReview(ctx, state);
        }
      }

      if (isTextMessage(msg)) {
        switch (msg.text) {
          case "🍽️ Order Food":
          case "🍔 Order Food": {
            if (!isValidCustomerName(state.name || "") || !isValidPhoneNumber(state.phone || "")) {
              const profRes = await db.execute({
                sql: "SELECT name, phone, campus FROM profiles WHERE telegram_id = ?",
                args: [userId],
              });
              const profile = profRes.rows[0];
              if (!profile || !isValidCustomerName(String(profile.name || "")) || !isValidPhoneNumber(String(profile.phone || ""))) {
                state.step = "profile_ask_name";
                userState.set(userId, state);
                return ctx.reply(
                  "👤 *Welcome to Campus Food Delivery!*\n\nPlease enter your full name to get started:",
                  { parse_mode: "Markdown" }
                );
              }
              state.name = String(profile.name);
              state.phone = normalizePhoneNumber(String(profile.phone));
              state.campus = state.campus || String(profile.campus || "");
            }

            state.step = "profile_ask_campus";
            state.foods = [];
            state.hasRestaurantContract = false;
            state.hasDeliveryContract = false;
            state.isSubmittingOrder = false;

            return ctx.reply("🏫 Select your campus:", campusKeyboard);
          }

          case "📦 My Orders": {
            const res = await db.execute({
              sql: "SELECT * FROM orders WHERE telegram_id = ? ORDER BY id DESC LIMIT 20",
              args: [userId],
            });
            const orders = res.rows;

            if (orders.length === 0) {
              return ctx.reply("📂 You have no past orders.");
            }

            const ordersList = orders
              .map(
                (o: any, index: number) =>
                  `*${index + 1}. 🆔 Order #${o.id}*\n` +
                  `🏢 ${o.restaurant}\n` +
                  `💰 Total: ${o.total_price} ETB\n` +
                  `📦 Status: *${o.status}*\n` +
                  `🕒 ${o.created_at ? new Date(o.created_at).toLocaleString() : "Recent"}`
              )
              .join("\n\n");

            return ctx.reply(
              `📂 *Your Order History*\n\n${ordersList}`,
              { parse_mode: "Markdown" }
            );
          }

          case "⭐ Special Order":
          case "⭐ Favorite Orders": {
            const profileRes = await db.execute({
              sql: "SELECT name, phone, campus FROM profiles WHERE telegram_id = ?",
              args: [userId],
            });
            const profile = profileRes.rows[0];

            if (!profile || !isValidCustomerName(String(profile.name || "")) || !isValidPhoneNumber(String(profile.phone || ""))) {
              state.step = "profile_ask_name";
              userState.set(userId, state);
              return ctx.reply(
                "👋 *Welcome to Campus Food Delivery!*\n\nBefore placing a Special Order, please enter your full name:",
                { parse_mode: "Markdown" }
              );
            }

            state.name = String(profile.name);
            state.phone = normalizePhoneNumber(String(profile.phone));
            state.step = "so_ask_campus";
            state.soItems = [];
            state.soRestaurant = undefined;
            state.soRestaurantId = undefined;
            state.soLocation = undefined;
            state.soDeliveryCampus = undefined;
            state.isSubmittingOrder = false;
            userState.set(userId, state);

            return ctx.reply(
              "🏫 *Where should we deliver your order?*\n\nPlease select your delivery campus below:",
              {
                parse_mode: "Markdown",
                reply_markup: campusKeyboard.reply_markup,
              }
            );
          }

          case "❓ Help":
          case "ℹ️ Help":
            return ctx.reply(
              "📝 *Help Menu*\n\nPlease select an option below:",
              getHelpMenuKeyboard()
            );

          case "👤 My Profile": {
            const res = await db.execute({
              sql: "SELECT name, phone, campus FROM profiles WHERE telegram_id = ?",
              args: [userId],
            });
            const profile = res.rows[0];

            const name = isValidCustomerName(String(profile?.name || ""))
              ? String(profile?.name)
              : (isValidCustomerName(state.name || "") ? state.name : "Not set");
            const rawPhone = isValidPhoneNumber(String(profile?.phone || ""))
              ? String(profile?.phone)
              : (isValidPhoneNumber(state.phone || "") ? state.phone : "");
            const phone = rawPhone ? normalizePhoneNumber(rawPhone) : "Not set";
            const campus = String(profile?.campus || state.campus || "Not set");

            const delContract = await checkDeliveryContract(userId);
            const foodContractsRes = await db.execute({
              sql: "SELECT restaurant_name, remaining_meals FROM restaurant_contracts WHERE telegram_id = ? AND is_active = 1 AND remaining_meals > 0",
              args: [userId],
            });

            let contractText = "🎫 *Active Contracts:*\n";
            if (delContract) {
              contractText += `• 🚚 *Delivery Contract:* *${delContract.remaining_deliveries} deliveries remaining*\n`;
            } else {
              contractText += `• 🚚 *Delivery Contract:* None / No active contract\n`;
            }

            if (foodContractsRes.rows.length > 0) {
              foodContractsRes.rows.forEach((fc: any) => {
                contractText += `• 🍽️ *Food Contract (${fc.restaurant_name}):* *${fc.remaining_meals} meals remaining*\n`;
              });
            } else {
              contractText += `• 🍽️ *Food Contract:* None / No active contract\n`;
            }

            return ctx.reply(
              `👤 *My Profile*\n\n` +
                `👤 *Name:* ${name}\n` +
                `📞 *Phone:* ${formatPhoneLink(phone)}\n` +
                `🏫 *Campus:* ${formatCampusName(campus)}\n\n` +
                `${contractText}`,
              { parse_mode: "Markdown" }
            );
          }

          case "📞 Contact Us":
            return ctx.reply(
              `📞 *Contact Us*\n\n` +
                `🏢 *${COMPANY_CONTACT.name}*\n` +
                `📱 *Phone:* ${COMPANY_CONTACT.phone}\n` +
                `💬 *Telegram:* ${COMPANY_CONTACT.telegram}\n\n` +
                `Feel free to reach out if you have any questions or need support!`,
              { parse_mode: "Markdown" }
            );

          case "💬 Complaint":
          case "Complian":
          case "Complaint":
            state.step = "waiting_for_complaint";
            userState.set(userId, state);
            return ctx.reply(
              "✍️ *Submit a Complaint*\n\nPlease type your complaint or feedback for the organization:",
              { parse_mode: "Markdown" }
            );

          default:
            return ctx.reply(
              "🤔 Command not recognized. Use the buttons below or /start to restart.",
              customerMenuKeyboard
            );
        }
      }
    } catch (err) {
      console.error("User message error:", err);
      return ctx.reply("⚠️ Something went wrong. Please try again.");
    }
  });

  // Campus selection callback
  bot.action(/^campus_(.+)/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;

    const userId = ctx.from!.id;
    let state = userState.get(userId);
    if (!state || !state.phone || !state.name || !isValidCustomerName(state.name) || !isValidPhoneNumber(state.phone)) {
      const profRes = await db.execute({
        sql: "SELECT name, phone, campus FROM profiles WHERE telegram_id = ?",
        args: [userId],
      });
      const profile = profRes.rows[0];
      if (profile && isValidCustomerName(String(profile.name || "")) && isValidPhoneNumber(String(profile.phone || ""))) {
        if (!state) {
          state = {
            step: "idle",
            name: String(profile.name),
            phone: normalizePhoneNumber(String(profile.phone)),
            campus: data,
            foods: [],
            cartFoods: [],
          };
          userState.set(userId, state);
        } else {
          state.name = String(profile.name);
          state.phone = normalizePhoneNumber(String(profile.phone));
          state.campus = data;
        }
      } else {
        const newState = await initUserState(userId);
        newState.step = "profile_ask_name";
        newState.campus = data;
        userState.set(userId, newState);
        return ctx.reply(
          "👤 *Welcome to Campus Food Delivery!*\n\nPlease enter your full name to get started:",
          { parse_mode: "Markdown" }
        );
      }
    }

    if (state.step === "so_ask_campus") {
      state.soDeliveryCampus = data;
      state.step = "so_choose_restaurant";

      const specialRestKb = await getSpecialRestaurantKeyboard();
      return ctx.editMessageText(
        "🏪 *What is the name of the restaurant?*\n\nYou can select from listed restaurants or type the restaurant name below.",
        {
          parse_mode: "Markdown",
          reply_markup: specialRestKb.reply_markup,
        }
      );
    }

    state.campus = data;
    state.step = "ask_restaurant";

    await db.execute({
      sql: `INSERT INTO profiles (telegram_id, name, phone, campus)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(telegram_id) DO UPDATE SET campus=excluded.campus;`,
      args: [userId, state.name || "User", state.phone || "", String(state.campus || "")],
    });

    const restaurantKeyboard = await getRestaurantKeyboard();

    await ctx.editMessageText("*Choose a restaurant:*", {
      parse_mode: "Markdown",
      reply_markup: restaurantKeyboard.reply_markup,
    });
  });

  // Special Order: Restaurant Callback Handlers
  bot.action(/^so_rest_(\d+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;

    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    const restId = Number(data.replace("so_rest_", ""));
    const res = await db.execute({
      sql: "SELECT id, name FROM special_restaurants WHERE id = ?",
      args: [restId],
    });
    const rest = res.rows[0];
    if (!rest) return ctx.reply("⚠️ Restaurant not found.");

    state.soRestaurant = String(rest.name);
    state.soRestaurantId = restId;
    state.step = "so_choose_location";

    const locKb = await getSpecialLocationKeyboard(restId);
    await ctx.editMessageText(
      `📍 *Where is ${escapeMarkdown(state.soRestaurant)} located?*`,
      {
        parse_mode: "Markdown",
        reply_markup: locKb.reply_markup,
      }
    );
  });

  bot.action("so_rest_custom", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.step = "so_custom_restaurant";
    await ctx.editMessageText("🏪 *Please type the restaurant name:*", {
      parse_mode: "Markdown",
    });
  });

  // Special Order: Location Callback Handlers
  bot.action(/^so_loc_(.+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;

    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    if (data === "so_loc_custom") {
      state.step = "so_custom_location";
      return ctx.editMessageText("📍 *Please type the restaurant location:*", {
        parse_mode: "Markdown",
      });
    }

    const locName = data.replace("so_loc_", "");
    state.soLocation = locName;
    state.step = "so_ask_food_name";

    await ctx.editMessageText(
      "🍔 *What food would you like to order?*\n\n(e.g., Burger, Pizza, Chicken Burger)",
      { parse_mode: "Markdown" }
    );
  });

  bot.action("back_to_campus", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (state) state.step = "profile_ask_campus";

    await ctx.editMessageText("🏫 *Select your campus:*", {
      parse_mode: "Markdown",
      reply_markup: campusKeyboard.reply_markup,
    });
  });

  // Restaurant selection
  bot.action(/^restaurant_(\d+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;

    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    const restaurantId = Number(data.replace("restaurant_", ""));
    state.restaurantId = String(restaurantId);

    const res = await db.execute({
      sql: "SELECT id, name FROM restaurants WHERE id = ?",
      args: [restaurantId],
    });
    const restaurant = res.rows[0];

    if (!restaurant) {
      return ctx.reply("⚠️ Restaurant not found.");
    }

    state.restaurant = String(restaurant.name);
    state.step = "ask_restaurant_contract";

    return applyOrPromptRestaurantContract(ctx, state, true);
  });

  // Custom restaurant
  bot.action("custom_restaurant", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.step = "custom_restaurant_name";
    state.restaurant = undefined;

    await ctx.reply("✏️ Please type the name of your restaurant:");
  });

  async function editOrReplyMarkdown(
    ctx: Context,
    text: string,
    replyMarkup: any,
    editExisting: boolean
  ) {
    if (editExisting && ctx.callbackQuery) {
      try {
        return await ctx.editMessageText(text, {
          parse_mode: "Markdown",
          reply_markup: replyMarkup,
        });
      } catch {
        return await ctx.reply(text, {
          parse_mode: "Markdown",
          reply_markup: replyMarkup,
        });
      }
    }
    return await ctx.reply(text, {
      parse_mode: "Markdown",
      reply_markup: replyMarkup,
    });
  }

  async function hasPendingFoodContractRequest(
    userId: number,
    restaurantId?: string | number,
    restaurantName?: string
  ): Promise<boolean> {
    const numericId =
      restaurantId !== undefined && restaurantId !== null && restaurantId !== ""
        ? Number(restaurantId)
        : NaN;
    const trimmedName = restaurantName ? restaurantName.trim() : "";

    let sql =
      "SELECT id FROM contract_requests WHERE telegram_id = ? AND request_type = 'food_contract' AND status = 'pending'";
    const args: any[] = [userId];

    if (!isNaN(numericId) && numericId > 0 && trimmedName) {
      sql += " AND (restaurant_id = ? OR LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?)))";
      args.push(numericId, trimmedName);
    } else if (!isNaN(numericId) && numericId > 0) {
      sql += " AND restaurant_id = ?";
      args.push(numericId);
    } else if (trimmedName) {
      sql += " AND LOWER(TRIM(restaurant_name)) = LOWER(TRIM(?))";
      args.push(trimmedName);
    }

    sql += " LIMIT 1";
    const res = await db.execute({ sql, args });
    return res.rows.length > 0;
  }

  async function applyOrPromptRestaurantContract(
    ctx: Context,
    state: UserState,
    editExisting: boolean
  ) {
    const userId = ctx.from!.id;
    const contract = await checkRestaurantContract(
      userId,
      state.restaurantId,
      state.restaurant
    );

    const totalItems = state.foods.reduce((acc, f) => acc + f.quantity, 0);
    const hasSelectedFoods = totalItems > 0;

    if (contract && (!hasSelectedFoods || Number(contract.remaining_meals) >= totalItems)) {
      state.hasRestaurantContract = true;

      if (hasSelectedFoods) {
        state.step = "ask_delivery_contract";
        return applyOrPromptDeliveryContract(ctx, state, editExisting);
      }

      state.step = "select_meal_type";
      return editOrReplyMarkdown(
        ctx,
        `✅ *Food Contract Active for ${escapeMarkdown(state.restaurant)}!*\n\n` +
          `📊 Balance: *${contract.remaining_meals} meals remaining*\n\n` +
          `Please select meal type:`,
        mealTypeKeyboard.reply_markup,
        editExisting
      );
    }

    state.hasRestaurantContract = false;
    const isPending = await hasPendingFoodContractRequest(
      userId,
      state.restaurantId,
      state.restaurant
    );

    if (isPending) {
      const kb = Markup.inlineKeyboard([
        [Markup.button.callback("🔄 Check Approval / Use Contract", "rest_contract_yes")],
        [Markup.button.callback("➡️ Continue without Contract", "continue_no_rest_contract")],
      ]);
      return editOrReplyMarkdown(
        ctx,
        `⏳ *Your food contract request for ${escapeMarkdown(state.restaurant || "this restaurant")} is pending admin approval.*\n\n` +
          `Once approved, tap *Check Approval / Use Contract* below, or continue without a contract.`,
        kb.reply_markup,
        editExisting
      );
    }

    if (contract && hasSelectedFoods) {
      const kb = Markup.inlineKeyboard([
        [Markup.button.callback("📩 Request New Food Contract", "req_rest_contract")],
        [Markup.button.callback("Continue without Food Contract", "continue_no_rest_contract")],
      ]);
      return editOrReplyMarkdown(
        ctx,
        `⚠️ *Insufficient food contract balance for ${escapeMarkdown(state.restaurant)}.*\n\n` +
          `Your contract has *${contract.remaining_meals} meals remaining*, but your order contains *${totalItems} items* (${totalItems} required).`,
        kb.reply_markup,
        editExisting
      );
    }

    if (!editExisting) {
      return ctx.reply(
        `*${escapeMarkdown(state.restaurant)}*\n\nDo you have a food contract with this restaurant?`,
        {
          parse_mode: "Markdown",
          reply_markup: restaurantContractKeyboard.reply_markup,
        }
      );
    }

    if (ctx.callbackQuery && (getCallbackData(ctx) || "").startsWith("restaurant_")) {
      return editOrReplyMarkdown(
        ctx,
        `*${escapeMarkdown(state.restaurant)}*\n\nDo you have a food contract with this restaurant?`,
        restaurantContractKeyboard.reply_markup,
        true
      );
    }

    const kb = Markup.inlineKeyboard([
      [Markup.button.callback("📩 Request Food Contract", "req_rest_contract")],
      [Markup.button.callback("Continue without Contract", "continue_no_rest_contract")],
    ]);
    return editOrReplyMarkdown(
      ctx,
      `⚠️ *You do not have an active food contract with ${escapeMarkdown(state.restaurant || "this restaurant")} (0 meals remaining).*`,
      kb.reply_markup,
      editExisting
    );
  }

  // Restaurant Food Contract choice
  bot.action("rest_contract_yes", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) {
      return ctx.reply(
        "⚠️ Session expired. Please tap *🍽️ Order Food* to start a new order (any approved contract is saved in your account).",
        { parse_mode: "Markdown" }
      );
    }

    return applyOrPromptRestaurantContract(ctx, state, true);
  });

  bot.action("rest_contract_no", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.hasRestaurantContract = false;
    state.step = "select_meal_type";

    await ctx.editMessageText(
      `*${state.restaurant || "Selected Restaurant"}*\n\nPlease select meal type:`,
      {
        parse_mode: "Markdown",
        reply_markup: mealTypeKeyboard.reply_markup,
      }
    );
  });

  bot.action("continue_no_rest_contract", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.hasRestaurantContract = false;
    if (state.foods.length > 0) {
      state.step = "ask_delivery_contract";
      return applyOrPromptDeliveryContract(ctx, state, true);
    }

    state.step = "select_meal_type";
    await editOrReplyMarkdown(
      ctx,
      `*${escapeMarkdown(state.restaurant || "Selected Restaurant")}*\n\nPlease select meal type:`,
      mealTypeKeyboard.reply_markup,
      true
    );
  });

  bot.action("req_rest_contract", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) {
      return ctx.reply(
        "⚠️ Session expired. Please tap *🍽️ Order Food* to start a new order.",
        { parse_mode: "Markdown" }
      );
    }

    try {
      const kb = Markup.inlineKeyboard([
        [Markup.button.callback("🔄 Check Approval / Use Contract", "rest_contract_yes")],
        [Markup.button.callback("➡️ Continue without Contract", "continue_no_rest_contract")],
      ]);

      const existingPending = await hasPendingFoodContractRequest(
        userId,
        state.restaurantId,
        state.restaurant
      );
      if (existingPending) {
        return editOrReplyMarkdown(
          ctx,
          `⏳ *Your food contract request for ${escapeMarkdown(state.restaurant || "this restaurant")} is already pending admin approval.*\n\n` +
            `Once approved, tap *Check Approval / Use Contract* below, or continue without a contract.`,
          kb.reply_markup,
          true
        );
      }

      const usernameTag = ctx.from?.username ? `@${ctx.from.username}` : "N/A";

      const insertRes = await db.execute({
        sql: `INSERT INTO contract_requests (telegram_id, user_name, username, phone, campus, request_type, restaurant_id, restaurant_name, status)
              VALUES (?, ?, ?, ?, ?, 'food_contract', ?, ?, 'pending')
              RETURNING id`,
        args: [
          userId,
          state.name || ctx.from?.first_name || "User",
          usernameTag,
          state.phone || "",
          state.campus || "",
          state.restaurantId ? Number(state.restaurantId) : null,
          state.restaurant || "Custom Restaurant",
        ],
      });

      const reqId = Number(insertRes.rows[0]?.id);

      const adminMsgText =
        `📥 *New Food Contract Request*\n\n` +
        `👤 *Name:* ${escapeMarkdown(state.name || "User")}\n` +
        `📞 *Phone:* ${escapeMarkdown(formatPhoneLink(state.phone))}\n` +
        `🏫 *Campus:* ${escapeMarkdown(formatCampusName(state.campus))}\n` +
        `🏢 *Restaurant:* ${escapeMarkdown(state.restaurant || "N/A")}\n` +
        `🆔 *Telegram ID:* \`${userId}\`\n` +
        `👤 *Username:* ${escapeMarkdown(usernameTag)}`;

      const adminKeyboard = Markup.inlineKeyboard([
        [
          Markup.button.callback("✅ Confirm / Approve", `admin_req_approve_${reqId}`),
          Markup.button.callback("❌ Cancel / Reject", `admin_req_reject_${reqId}`),
        ],
      ]);

      const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map(id => Number(id.trim())).filter(id => !isNaN(id));
      for (const adminId of adminIds) {
        try {
          await bot.telegram.sendMessage(adminId, adminMsgText, {
            parse_mode: "Markdown",
            reply_markup: adminKeyboard.reply_markup,
          });
        } catch (e) {}
      }

      state.hasRestaurantContract = false;

      return editOrReplyMarkdown(
        ctx,
        `📩 *Your Food Contract Request for ${escapeMarkdown(state.restaurant)} has been submitted!*\n\n` +
          `Once admin approves it (30 meals), tap *Check Approval / Use Contract* below, or continue without a contract.`,
        kb.reply_markup,
        true
      );
    } catch (err) {
      console.error("Request food contract error:", err);
      ctx.reply("❌ Failed to submit contract request.");
    }
  });

  // Meal Type Selection (Lunch / Dinner only)
  bot.action(/^meal_(.+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;

    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    const mealType = data.replace("meal_", "");
    state.mealType = mealType;
    state.step = "select_food";

    const foodKb = await getFoodKeyboard(state.restaurantId);

    await ctx.editMessageText(
      `🍱 *${state.restaurant} (${mealType === "lunch" ? "🥗 Lunch" : "🌙 Dinner"})*\n\nSelect a food item:`,
      {
        parse_mode: "Markdown",
        reply_markup: foodKb.reply_markup,
      }
    );
  });

  bot.action("back_to_restaurants", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (state) state.step = "ask_restaurant";

    const restaurantKeyboard = await getRestaurantKeyboard();
    await ctx.editMessageText("*Choose a restaurant:*", {
      parse_mode: "Markdown",
      reply_markup: restaurantKeyboard.reply_markup,
    });
  });

  // Food Item Click
  bot.action(/^food_(\d+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;

    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    const foodId = Number(data.replace("food_", ""));
    const res = await db.execute({
      sql: "SELECT id, name, price FROM foods WHERE id = ?",
      args: [foodId],
    });
    const food = res.rows[0];

    if (!food) {
      return ctx.reply("⚠️ Food item not found.");
    }

    state.currentFood = String(food.name);
    state.currentFoodPrice = Number(food.price);
    state.step = "waiting_for_quantity";

    await ctx.reply(
      `🍽 You selected *${food.name}* (${food.price} ETB).\n\n*How many would you like?*`,
      {
        parse_mode: "Markdown",
        reply_markup: quantityKeyboard.reply_markup,
      }
    );
  });

  bot.action("custom_food", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.step = "custom_food_name";
    await ctx.reply("✏️ Type the name of your custom food item:");
  });

  // Quick Quantity Buttons (1 - 5)
  bot.action(/^qty_([1-5])$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;

    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    const quantity = Number(data.replace("qty_", ""));

    if (state.step === "so_ask_quantity") {
      if (!state.soCurrentFoodName) return;
      if (!state.soItems) state.soItems = [];
      state.soItems.push({
        name: state.soCurrentFoodName,
        quantity,
        customerPrice: null,
      });
      state.soCurrentFoodName = undefined;
      return sendSpecialOrderCartSummary(ctx, state);
    }

    if (!state.currentFood || state.currentFoodPrice === undefined) return;

    state.foods.push({
      name: state.currentFood,
      quantity,
      price: state.currentFoodPrice,
    });

    const addedName = state.currentFood;
    state.currentFood = undefined;
    state.currentFoodPrice = undefined;
    state.step = "select_food";

    const foodKb = await getFoodKeyboard(state.restaurantId);

    await ctx.reply(
      `✅ Added *${quantity}x ${addedName}* to your order!\n\nSelect another food or press ✅ Done Selecting Foods.`,
      {
        parse_mode: "Markdown",
        reply_markup: foodKb.reply_markup,
      }
    );
  });

  bot.action("qty_more", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    if (state.step === "so_ask_quantity") {
      state.step = "so_ask_custom_quantity";
      return ctx.reply(`🔢 Enter quantity needed for *${escapeMarkdown(state.soCurrentFoodName)}* (1-100):`, {
        parse_mode: "Markdown",
      });
    }

    state.step = "waiting_for_custom_quantity";
    await ctx.reply(`🔢 Enter custom quantity for *${state.currentFood}* (1-50):`, {
      parse_mode: "Markdown",
    });
  });

  // Special Order Cart Actions
  bot.action("so_add_item", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.step = "so_ask_food_name";
    await ctx.reply("🍔 *What is the next food item you would like to order?*", {
      parse_mode: "Markdown",
    });
  });

  bot.action("so_done_items", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    if (!state.soItems || state.soItems.length === 0) {
      return ctx.answerCbQuery("⚠️ Please add at least one item first.", { show_alert: true });
    }

    state.step = "so_ask_price_knowledge";
    await ctx.reply(
      "💰 *Do you know the price of the food at the restaurant?*",
      {
        parse_mode: "Markdown",
        reply_markup: specialOrderPriceKnowledgeKeyboard.reply_markup,
      }
    );
  });

  bot.action("so_price_no", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    if (state.soItems) {
      state.soItems.forEach((i) => (i.customerPrice = null));
    }
    state.step = "so_confirm_review";
    await sendSpecialOrderPreliminaryReview(ctx, state);
  });

  bot.action("so_price_yes", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state || !state.soItems || state.soItems.length === 0) return;

    state.soCurrentItemIndex = 0;
    state.step = "so_ask_item_price";
    const firstItem = state.soItems[0];
    await ctx.reply(
      `💰 Enter the price for *${escapeMarkdown(firstItem?.name || "item")}* (per unit in ETB):`,
      { parse_mode: "Markdown" }
    );
  });

  bot.action("so_cancel_request", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    resetUserState(userId);
    await ctx.reply("❌ *Special Order request cancelled.*", {
      parse_mode: "Markdown",
    });
  });

  bot.action("so_submit_request", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from?.id;
    if (!userId) return;
    const state = userState.get(userId);
    if (!state || state.step !== "so_confirm_review") return;

    if (state.isSubmittingOrder) return;
    state.isSubmittingOrder = true;

    try {
      if (!state.soItems || state.soItems.length === 0) {
        return ctx.reply("⚠️ No items in Special Order.");
      }

      const userName = state.name || ctx.from?.first_name || "Customer";
      const userPhone = state.phone || "N/A";
      const campus = state.soDeliveryCampus || state.campus || "N/A";
      const restaurantName = state.soRestaurant || "N/A";
      const restaurantLocation = state.soLocation || "N/A";

      let foodSubtotal = 0;
      for (const item of state.soItems) {
        if (item.customerPrice && item.customerPrice > 0) {
          foodSubtotal += item.customerPrice * item.quantity;
        }
      }

      const insertOrderRes = await db.execute({
        sql: `INSERT INTO special_orders (
          telegram_id, user_name, phone, campus, restaurant_name, restaurant_location,
          status, food_subtotal, delivery_distance, minimum_delivery_fee, price_per_km,
          delivery_fee, total_price
        ) VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, 0, 50, 20, 0, ?)`,
        args: [
          userId,
          userName,
          userPhone,
          campus,
          restaurantName,
          restaurantLocation,
          foodSubtotal,
          foodSubtotal,
        ],
      });

      const orderId = Number(insertOrderRes.lastInsertRowid || insertOrderRes.rows[0]?.id);

      for (const item of state.soItems) {
        const unitPrice = (item.customerPrice !== undefined && item.customerPrice !== null && item.customerPrice > 0)
          ? item.customerPrice
          : null;
        const subtotal = unitPrice ? unitPrice * item.quantity : null;
        await db.execute({
          sql: `INSERT INTO special_order_items (
            special_order_id, item_name, quantity, customer_price, admin_price, final_unit_price, subtotal
          ) VALUES (?, ?, ?, ?, NULL, ?, ?)`,
          args: [orderId, item.name, item.quantity, item.customerPrice ?? null, unitPrice, subtotal],
        });
      }

      resetUserState(userId);

      await ctx.reply(
        `📤 *Your Special Order request #${orderId} has been sent for review.*\n\n` +
          `Admin will review your request, calculate the delivery fee, and confirm any missing prices. You will receive a final confirmation message shortly.`,
        { parse_mode: "Markdown" }
      );

      await notifyAdminsNewSpecialOrder(bot, ADMIN_IDS, orderId);
    } catch (err) {
      console.error("[SpecialOrder] Error submitting order:", err);
      state.isSubmittingOrder = false;
      await ctx.reply("⚠️ Failed to submit Special Order. Please try again.");
    }
  });

  bot.action(/^so_customer_confirm_(\d+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;
    const match = data.match(/^so_customer_confirm_(\d+)$/);
    if (!match) return;
    const orderId = Number(match[1]);

    try {
      const updateRes = await db.execute({
        sql: "UPDATE special_orders SET status = 'ready_for_delivery', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'admin_confirmed'",
        args: [orderId],
      });

      if (updateRes.rowsAffected === 1) {
        await ctx.reply(
          `✅ *Your Special Order #${orderId} is confirmed and sent to our riders!*`,
          { parse_mode: "Markdown" }
        );
        await broadcastSpecialOrderToRiders(bot, orderId);
      } else {
        await ctx.answerCbQuery("⚠️ Order has already been confirmed or cancelled.", { show_alert: true });
      }
    } catch (err) {
      console.error("[SpecialOrder] Customer confirm error:", err);
      await ctx.reply("⚠️ Unexpected error during order confirmation.");
    }
  });

  bot.action(/^so_customer_cancel_(\d+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const data = getCallbackData(ctx);
    if (!data) return;
    const match = data.match(/^so_customer_cancel_(\d+)$/);
    if (!match) return;
    const orderId = Number(match[1]);

    try {
      const updateRes = await db.execute({
        sql: "UPDATE special_orders SET status = 'customer_cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'admin_confirmed'",
        args: [orderId],
      });

      if (updateRes.rowsAffected === 1) {
        await ctx.reply(
          `❌ *Your Special Order #${orderId} has been cancelled.*`,
          { parse_mode: "Markdown" }
        );
      } else {
        await ctx.answerCbQuery("⚠️ Order has already been processed or cancelled.", { show_alert: true });
      }
    } catch (err) {
      console.error("[SpecialOrder] Customer cancel error:", err);
    }
  });

  async function hasPendingDeliveryContractRequest(userId: number): Promise<boolean> {
    const res = await db.execute({
      sql: `SELECT id FROM contract_requests
            WHERE telegram_id = ? AND request_type = 'delivery_contract' AND status = 'pending'
            LIMIT 1`,
      args: [userId],
    });
    return res.rows.length > 0;
  }

  async function applyOrPromptDeliveryContract(ctx: Context, state: UserState, editExisting: boolean) {
    const userId = ctx.from!.id;
    const totalItems = state.foods.reduce((acc, f) => acc + f.quantity, 0);
    const contract = await checkDeliveryContract(userId);

    if (contract && Number(contract.remaining_deliveries) >= totalItems) {
      state.hasDeliveryContract = true;
      return showOrderSummary(ctx, state, editExisting);
    }

    state.hasDeliveryContract = false;
    const isPending = await hasPendingDeliveryContractRequest(userId);

    if (isPending) {
      const kb = Markup.inlineKeyboard([
        [Markup.button.callback("🔄 Check Approval / Use Contract", "del_contract_yes")],
        [Markup.button.callback("➡️ Continue without Contract", "continue_no_del_contract")],
      ]);
      return editOrReplyMarkdown(
        ctx,
        "⏳ *Your delivery contract request is pending admin approval.*\n\nOnce approved, tap *Check Approval / Use Contract* below, or continue with normal delivery.",
        kb.reply_markup,
        editExisting
      );
    }

    if (contract) {
      const kb = Markup.inlineKeyboard([
        [Markup.button.callback("📩 Request New Contract", "req_del_contract")],
        [Markup.button.callback("Continue with Normal Delivery", "continue_no_del_contract")],
      ]);
      return editOrReplyMarkdown(
        ctx,
        `⚠️ *Insufficient delivery contract balance.*\n\nYour contract has *${contract.remaining_deliveries} deliveries remaining*, but your order contains *${totalItems} food items* (${totalItems} required).`,
        kb.reply_markup,
        editExisting
      );
    }

    if (!editExisting) {
      return ctx.reply("🚚 *Do you have a delivery contract?*", {
        parse_mode: "Markdown",
        reply_markup: deliveryContractKeyboard.reply_markup,
      });
    }

    const kb = Markup.inlineKeyboard([
      [Markup.button.callback("📩 Request Delivery Contract", "req_del_contract")],
      [Markup.button.callback("Continue without Contract", "continue_no_del_contract")],
    ]);
    return editOrReplyMarkdown(
      ctx,
      "⚠️ *You do not have an active delivery contract (0 remaining).*",
      kb.reply_markup,
      editExisting
    );
  }

  // Done Selecting Foods -> Verify food contract balance (if used) & auto-apply delivery contract or ask
  bot.action("done_food", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);

    if (!state || state.foods.length === 0) {
      return ctx.reply("⚠️ Please select at least one food item before continuing.");
    }

    if (state.hasRestaurantContract) {
      const totalItems = state.foods.reduce((acc, f) => acc + f.quantity, 0);
      const restContract = await checkRestaurantContract(
        userId,
        state.restaurantId,
        state.restaurant
      );
      if (!restContract || Number(restContract.remaining_meals) < totalItems) {
        state.step = "ask_restaurant_contract";
        return applyOrPromptRestaurantContract(ctx, state, true);
      }
    }

    state.step = "ask_delivery_contract";
    return applyOrPromptDeliveryContract(ctx, state, false);
  });

  // Delivery Contract Choice Handlers
  bot.action("del_contract_yes", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) {
      return ctx.reply(
        "⚠️ Session expired. Please tap *🍽️ Order Food* to start a new order (any approved contract is saved in your account).",
        { parse_mode: "Markdown" }
      );
    }

    return applyOrPromptDeliveryContract(ctx, state, true);
  });

  bot.action("del_contract_no", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.hasDeliveryContract = false;
    return showOrderSummary(ctx, state, true);
  });

  bot.action("continue_no_del_contract", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) return;

    state.hasDeliveryContract = false;
    return showOrderSummary(ctx, state, true);
  });

  bot.action("req_del_contract", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);
    if (!state) {
      return ctx.reply(
        "⚠️ Session expired. Please tap *🍽️ Order Food* to start a new order.",
        { parse_mode: "Markdown" }
      );
    }

    try {
      const existingPending = await hasPendingDeliveryContractRequest(userId);
      const kb = Markup.inlineKeyboard([
        [Markup.button.callback("🔄 Check Approval / Use Contract", "del_contract_yes")],
        [Markup.button.callback("➡️ Continue without Contract", "continue_no_del_contract")],
      ]);

      if (existingPending) {
        return editOrReplyMarkdown(
          ctx,
          "⏳ *Your delivery contract request is already pending admin approval.*\n\nOnce approved, tap *Check Approval / Use Contract* below, or continue with normal delivery.",
          kb.reply_markup,
          true
        );
      }

      const usernameTag = ctx.from?.username ? `@${ctx.from.username}` : "N/A";

      const insertRes = await db.execute({
        sql: `INSERT INTO contract_requests (telegram_id, user_name, username, phone, campus, request_type, status)
              VALUES (?, ?, ?, ?, ?, 'delivery_contract', 'pending')
              RETURNING id`,
        args: [
          userId,
          state.name || ctx.from?.first_name || "User",
          usernameTag,
          state.phone || "",
          state.campus || "",
        ],
      });

      const reqId = Number(insertRes.rows[0]?.id);

      const adminMsgText =
        `📥 *New Delivery Contract Request*\n\n` +
        `👤 *Name:* ${escapeMarkdown(state.name || "User")}\n` +
        `📞 *Phone:* ${escapeMarkdown(formatPhoneLink(state.phone))}\n` +
        `🏫 *Campus:* ${escapeMarkdown(formatCampusName(state.campus))}\n` +
        `🆔 *Telegram ID:* \`${userId}\`\n` +
        `👤 *Username:* ${escapeMarkdown(usernameTag)}`;

      const adminKeyboard = Markup.inlineKeyboard([
        [
          Markup.button.callback("✅ Confirm / Approve", `admin_req_approve_${reqId}`),
          Markup.button.callback("❌ Cancel / Reject", `admin_req_reject_${reqId}`),
        ],
      ]);

      const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map(id => Number(id.trim())).filter(id => !isNaN(id));
      for (const adminId of adminIds) {
        try {
          await bot.telegram.sendMessage(adminId, adminMsgText, {
            parse_mode: "Markdown",
            reply_markup: adminKeyboard.reply_markup,
          });
        } catch (e) {}
      }

      state.hasDeliveryContract = false;
      return editOrReplyMarkdown(
        ctx,
        "📩 *Your Delivery Contract Request has been submitted!*\n\nOnce admin approves it (30 deliveries), tap *Check Approval / Use Contract* below, or continue without a contract.",
        kb.reply_markup,
        true
      );
    } catch (err) {
      console.error("Request delivery contract error:", err);
      return showOrderSummary(ctx, state);
    }
  });

  // Display Order Summary
  async function showOrderSummary(ctx: Context, state: UserState, editExisting = false) {
    const userId = ctx.from!.id;
    if (!state.name || !state.phone || !isValidPhoneNumber(state.phone) || !isValidCustomerName(state.name)) {
      const profRes = await db.execute({
        sql: "SELECT name, phone, campus FROM profiles WHERE telegram_id = ?",
        args: [userId],
      });
      const profile = profRes.rows[0];
      if (profile && isValidCustomerName(String(profile.name || "")) && isValidPhoneNumber(String(profile.phone || ""))) {
        state.name = String(profile.name);
        state.phone = normalizePhoneNumber(String(profile.phone));
        state.campus = state.campus || String(profile.campus || "");
      }
    }
    state.step = "confirm_order";

    const totalItems = state.foods.reduce((acc, f) => acc + f.quantity, 0);
    const foodSubtotal = state.hasRestaurantContract
      ? 0
      : state.foods.reduce((acc, f) => acc + f.price * f.quantity, 0);

    let foodContractLine = `${foodSubtotal} ETB`;
    if (state.hasRestaurantContract) {
      const restContract = await checkRestaurantContract(userId, state.restaurantId, state.restaurant);
      const remMeals = restContract ? Number(restContract.remaining_meals) : 0;
      foodContractLine = `🎫 Contract Food (0 ETB)\n📊 Balance: *${remMeals} meals* (${totalItems} items = -${totalItems} meals → *${remMeals - totalItems} remaining after order*)`;
    }

    let deliveryFee = 0;
    let deliveryPricePerFood = 0;
    let deliveryFormatted = "";

    if (state.hasDeliveryContract) {
      const delContract = await checkDeliveryContract(userId);
      const rem = delContract ? Number(delContract.remaining_deliveries) : 0;
      deliveryFee = 0;
      deliveryPricePerFood = 0;
      deliveryFormatted = `🎫 Contract Delivery (0 ETB)\n📊 Balance: *${rem} deliveries* (${totalItems} items = -${totalItems} deliveries → *${rem - totalItems} remaining after order*)`;
    } else {
      const priceInfo = await getApplicableDeliveryPrice(state.campus, state.restaurantId);
      if (!priceInfo) {
        const msg = "⚠️ Normal delivery pricing has not been configured for your selected campus/restaurant. Please contact Admin or support.";
        return editOrReplyMarkdown(ctx, msg, undefined, editExisting);
      }
      deliveryPricePerFood = priceInfo.pricePerFood;
      deliveryFee = totalItems * deliveryPricePerFood;
      deliveryFormatted = `${totalItems} food × ${deliveryPricePerFood} ETB\n= ${deliveryFee} ETB`;
    }

    const grandTotal = foodSubtotal + deliveryFee;

    const foodItemsFormatted = state.foods
      .map((f) => `• *${f.name}* × ${f.quantity} — ${f.price * f.quantity} ETB`)
      .join("\n");

    const summaryText =
      `📋 *Order Summary*\n\n` +
      `👤 *Name:* ${state.name || "N/A"}\n` +
      `📞 *Phone:* ${formatPhoneLink(state.phone)}\n` +
      `🏫 *Campus:* ${formatCampusName(state.campus)}\n` +
      `🏢 *Restaurant:* ${state.restaurant || "N/A"}\n\n` +
      `🍱 *Food Items:*\n${foodItemsFormatted}\n\n` +
      `🍽️ *Food Total:* ${foodContractLine}\n\n` +
      `🚚 *Delivery:*\n${deliveryFormatted}\n\n` +
      `💵 *Grand Total:* ${grandTotal} ETB\n\n` +
      `Please review and confirm your order:`;

    return editOrReplyMarkdown(ctx, summaryText, confirmKeyboard.reply_markup, editExisting);
  }

  // Confirm Order Action (with double-click protection)
  bot.action("confirm_order", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    const state = userState.get(userId);

    if (!state || state.foods.length === 0) {
      return ctx.reply("⚠️ Session expired or order empty. Please start again with /start.");
    }

    if (!state.name || !state.phone || !isValidPhoneNumber(state.phone) || !isValidCustomerName(state.name)) {
      const profRes = await db.execute({
        sql: "SELECT name, phone, campus FROM profiles WHERE telegram_id = ?",
        args: [userId],
      });
      const profile = profRes.rows[0];
      if (profile && isValidCustomerName(String(profile.name || "")) && isValidPhoneNumber(String(profile.phone || ""))) {
        state.name = String(profile.name);
        state.phone = normalizePhoneNumber(String(profile.phone));
        state.campus = state.campus || String(profile.campus || "");
      }
    }

    if (!state.name || !state.phone || !isValidCustomerName(state.name) || !isValidPhoneNumber(state.phone)) {
      state.step = "profile_ask_name";
      userState.set(userId, state);
      return ctx.reply(
        "👤 *Welcome to Campus Food Delivery!*\n\nPlease enter your full name to complete your profile before placing an order:",
        { parse_mode: "Markdown" }
      );
    }

    if (state.isSubmittingOrder) {
      return; // Double-submit guard!
    }
    state.isSubmittingOrder = true;

    let orderCommitted = false;
    let orderId = 0;
    let deliveryContractNote = "";

    try {
      const totalItems = state.foods.reduce((acc, f) => acc + f.quantity, 0);
      const foodSubtotal = state.hasRestaurantContract
        ? 0
        : state.foods.reduce((acc, f) => acc + f.price * f.quantity, 0);

      let deliveryFee = 0;
      let deliveryPricePerFood = 0;

      if (state.hasDeliveryContract) {
        deliveryFee = 0;
        deliveryPricePerFood = 0;
      } else {
        const priceInfo = await getApplicableDeliveryPrice(state.campus, state.restaurantId);
        if (!priceInfo) {
          state.isSubmittingOrder = false;
          return ctx.reply("⚠️ Delivery pricing is not configured for this campus/restaurant. Order cannot be submitted.");
        }
        deliveryPricePerFood = priceInfo.pricePerFood;
        deliveryFee = totalItems * deliveryPricePerFood;
      }

      const grandTotal = foodSubtotal + deliveryFee;

      const foodsSummary = state.foods
        .map((f) => `${f.name} x${f.quantity}`)
        .join(", ");

      const txResult = await executeNormalOrderTransaction({
        userId,
        name: state.name || "Customer",
        phone: state.phone || "",
        campus: state.campus || "",
        restaurant: state.restaurant || "",
        restaurantId: state.restaurantId ? Number(state.restaurantId) : null,
        mealType: state.mealType || "",
        foods: state.foods,
        hasRestaurantContract: state.hasRestaurantContract,
        hasDeliveryContract: state.hasDeliveryContract,
        foodSubtotal,
        deliveryFee,
        deliveryPricePerFood,
        grandTotal,
        foodsSummary,
      });

      const itemsListFormatted = state.foods
        .map((f) => `• ${escapeHTML(f.name)} × ${f.quantity}`)
        .join("\n");

      orderCommitted = true;
      orderId = txResult.orderId;

      // Order has committed safely. Clear in-flight items and mark submission complete immediately
      // to protect against duplicate submission even if notification dispatch encounters network/Telegram errors.
      state.foods = [];
      state.cartFoods = [];
      state.isSubmittingOrder = false;

      let contractNotes = "";
      if (state.hasRestaurantContract) {
        const remMealsAfter = txResult.remainingMeals ?? 0;
        contractNotes += `\n\n🍽️ *Food Contract Used:* ${totalItems} meal units consumed (*${remMealsAfter} meals remaining*).`;
      }
      if (state.hasDeliveryContract) {
        const remAfter = txResult.remainingDeliveries ?? 0;
        contractNotes += `\n\n🚚 *Delivery Contract Used:* ${totalItems} delivery units consumed (*${remAfter} deliveries remaining*).`;
      }
      deliveryContractNote = contractNotes;

      try {
        // 4. Notify active campus riders with normalized matching & fallback (Requirement 6 & 7)
        const allActiveRiders = await db.execute({
          sql: "SELECT id, telegram_id, name, phone, campus FROM riders WHERE (active IS NULL OR active = 1 OR active = '1') AND telegram_id IS NOT NULL AND telegram_id != 0 AND telegram_id != '0'",
          args: [],
        });

        console.log(`🔍 Order #${orderId} - Found ${allActiveRiders.rows.length} total activated rider(s) in DB.`);

        const normOrderCampus = (state.campus || "").replace(/^campus_/, "").toLowerCase().replace(/[^a-z0-9]/g, "");

        let targetRiders = allActiveRiders.rows.filter((r) => {
          const rNorm = String(r.campus || "").replace(/^campus_/, "").toLowerCase().replace(/[^a-z0-9]/g, "");
          return rNorm === normOrderCampus || rNorm.includes(normOrderCampus) || normOrderCampus.includes(rNorm);
        });

        if (targetRiders.length === 0) {
          console.log(`ℹ️ No rider matched campus '${state.campus}' specifically. Broadcasting to all ${allActiveRiders.rows.length} active riders.`);
          targetRiders = allActiveRiders.rows;
        } else {
          console.log(`🎯 Matched ${targetRiders.length} rider(s) for campus '${state.campus}'.`);
        }

        const telLink = formatPhoneLink(state.phone);

        const riderMsgHTML =
          `🛵 <b>New Order #${orderId}</b>\n\n` +
          `👤 <b>Customer:</b> ${escapeHTML(state.name || "User")}\n` +
          `📞 <b>Phone:</b> ${escapeHTML(telLink)}\n` +
          `🏫 <b>Campus:</b> ${escapeHTML(formatCampusName(state.campus))}\n` +
          `🍴 <b>Restaurant:</b> ${escapeHTML(state.restaurant || "N/A")}\n\n` +
          `🍱 <b>Order Summary:</b>\n${itemsListFormatted}\n\n` +
          `🍽️ <b>Food Contract:</b> ${state.hasRestaurantContract ? "Yes" : "No"}\n` +
          `🚚 <b>Delivery Contract:</b> ${state.hasDeliveryContract ? "Yes" : "No"}\n\n` +
          `💰 <b>Total Price:</b> ${grandTotal} ETB`;

        const riderKeyboard = Markup.inlineKeyboard([
          [
            Markup.button.callback("✅ Accept Order", `accept_order_${orderId}`),
            Markup.button.callback("❌ Reject", `reject_order_${orderId}`),
          ],
        ]);

        for (const r of targetRiders) {
          const tid = Number(r.telegram_id);
          if (tid && !isNaN(tid)) {
            try {
              console.log(`📡 Sending order #${orderId} notification to rider ${r.name} (Telegram ID: ${tid})...`);
              await bot.telegram.sendMessage(tid, riderMsgHTML, {
                parse_mode: "HTML",
                reply_markup: riderKeyboard.reply_markup,
              });
              console.log(`✅ Successfully sent order #${orderId} notification to rider ${r.name} (${tid})!`);
            } catch (e) {
              console.error(`⚠️ Failed HTML notification to rider ${r.name} (${tid}), attempting plain text fallback:`, e);
              try {
                const plainMsg = riderMsgHTML.replace(/<[^>]+>/g, "");
                await bot.telegram.sendMessage(tid, plainMsg, {
                  reply_markup: riderKeyboard.reply_markup,
                });
                console.log(`✅ Successfully sent fallback order #${orderId} notification to rider ${r.name} (${tid})!`);
              } catch (err2) {
                console.error(`❌ Failed plain text notification to rider ${r.name} (${tid}):`, err2);
              }
            }
          }
        }

        // 4B. Notify Admins about the new normal order
        const foodContractLabel = state.hasRestaurantContract
          ? `Yes (${txResult.remainingMeals ?? 0} remaining)`
          : "No";
        const deliveryContractLabel = state.hasDeliveryContract
          ? `Yes (${txResult.remainingDeliveries ?? 0} remaining)`
          : "No";
        const adminMsgHTML =
          `📋 <b>New Normal Order #${orderId}</b>\n\n` +
          `👤 <b>Customer:</b> ${escapeHTML(state.name || "Customer")}\n` +
          `📞 <b>Phone:</b> ${escapeHTML(telLink)}\n` +
          `🏫 <b>Campus:</b> ${escapeHTML(formatCampusName(state.campus))}\n` +
          `🍴 <b>Restaurant:</b> ${escapeHTML(state.restaurant || "N/A")}\n\n` +
          `🍱 <b>Order Summary:</b>\n${itemsListFormatted}\n\n` +
          `🍽️ <b>Food Contract:</b> ${foodContractLabel}\n` +
          `🚚 <b>Delivery Contract:</b> ${deliveryContractLabel}\n\n` +
          `💰 <b>Total Price:</b> ${grandTotal} ETB`;

        for (const adminId of ADMIN_IDS) {
          try {
            await bot.telegram.sendMessage(adminId, adminMsgHTML, {
              parse_mode: "HTML",
            });
          } catch (adminErr) {
            console.error(`⚠️ Failed to notify admin ${adminId} of order #${orderId}:`, adminErr);
          }
        }

        // 5. Respond to user
        try {
          await ctx.editMessageText(
            `✅ *Order #${orderId} Placed Successfully!*\n\n` +
              `Your order has been sent to our campus riders. We will notify you as soon as a rider accepts your order!${deliveryContractNote}`,
            { parse_mode: "Markdown" }
          );
        } catch (editErr) {
          console.error("⚠️ Failed editing message, sending fallback reply:", editErr);
          await ctx.reply(
            `✅ *Order #${orderId} Placed Successfully!*\n\n` +
              `Your order has been sent to our campus riders. We will notify you as soon as a rider accepts your order!${deliveryContractNote}`,
            { parse_mode: "Markdown" }
          );
        }
      } catch (notifyErr) {
        console.error(`⚠️ Post-commit notification error for order #${orderId}:`, notifyErr);
      } finally {
        resetUserState(userId);
      }
    } catch (err: any) {
      console.error("Confirm order error:", err);
      state.isSubmittingOrder = false;
      if (!orderCommitted) {
        const errorMsg = err?.message && err.message.includes("contract balance")
          ? `❌ Order failed: ${err.message}`
          : "❌ Order submission failed. Please try again.";
        await ctx.reply(errorMsg);
      } else {
        resetUserState(userId);
      }
    }
  });

  bot.action("cancel_order", async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    resetUserState(userId);

    await ctx.editMessageText("❌ *Order cancelled.*", {
      parse_mode: "Markdown",
    });
  });
}
