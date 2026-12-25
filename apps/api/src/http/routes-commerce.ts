import { Router } from "express";
import type { Db } from "../db/client.js";
import { AddToCartInput, GetMenuInput, SearchRestaurantsInput } from "../schemas.js";
import { addToCart, clearCart, viewCart } from "../services/cart.js";
import { getMenu, searchRestaurants } from "../services/catalog.js";
import { listGuardrailEvents } from "../services/guardrails.js";
import { actorOf, coerceQuery, parse, requireAuth } from "./middleware.js";

export function commerceRoutes(db: Db): Router {
  const r = Router();
  r.use(requireAuth(db));

  r.get("/restaurants", async (req, res) => {
    const query = coerceQuery(req.query, {
      numbers: ["max_price", "min_rating", "max_eta_minutes", "min_spice", "max_spice", "limit"],
      booleans: ["veg_only", "include_closed"],
    });
    res.json(await searchRestaurants(db, req.identity!.userId, parse(SearchRestaurantsInput, query)));
  });

  r.get("/restaurants/:id/menu", async (req, res) => {
    const query = coerceQuery(req.query, { booleans: ["only_safe"] });
    const input = parse(GetMenuInput, { ...query, restaurant_id: req.params.id });
    res.json(await getMenu(db, req.identity!.userId, input));
  });

  r.get("/cart", async (req, res) => {
    res.json(await viewCart(db, req.identity!.userId));
  });

  r.post("/cart/items", async (req, res) => {
    res.json(await addToCart(db, actorOf(req), parse(AddToCartInput, req.body)));
  });

  r.delete("/cart/items/:dishId", async (req, res) => {
    const input = parse(AddToCartInput, { dish_id: req.params.dishId, mode: "set", quantity: 0 });
    res.json(await addToCart(db, actorOf(req), input));
  });

  r.delete("/cart", async (req, res) => {
    await clearCart(db, req.identity!.userId);
    res.json(await viewCart(db, req.identity!.userId));
  });

  r.get("/guardrail-events", async (req, res) => {
    res.json({ events: await listGuardrailEvents(db, req.identity!.userId) });
  });

  return r;
}
