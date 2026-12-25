import { Router } from "express";
import type { Db } from "../db/client.js";
import { CancelOrderInput, PlaceOrderInput } from "../schemas.js";
import type { SimConfig } from "../services/simulator.js";
import { cancelOrder, listOrders, placeOrder, previewOrder, trackOrder } from "../services/orders.js";
import { actorOf, parse, requireAuth } from "./middleware.js";

export function orderRoutes(db: Db, sim: SimConfig): Router {
  const r = Router();
  r.use(requireAuth(db));

  r.post("/orders/preview", async (req, res) => {
    res.json(await previewOrder(db, actorOf(req)));
  });

  r.post("/orders", async (req, res) => {
    res.status(201).json(await placeOrder(db, actorOf(req), parse(PlaceOrderInput, req.body), sim));
  });

  r.get("/orders", async (req, res) => {
    res.json({ orders: await listOrders(db, req.identity!.userId, sim) });
  });

  r.get("/orders/:id", async (req, res) => {
    const id = req.params.id === "latest" ? undefined : String(req.params.id);
    res.json(await trackOrder(db, req.identity!.userId, { order_id: id }, sim));
  });

  r.post("/orders/:id/cancel", async (req, res) => {
    const input = parse(CancelOrderInput, { order_id: req.params.id, reason: req.body?.reason });
    res.json(await cancelOrder(db, actorOf(req), input, sim));
  });

  return r;
}
