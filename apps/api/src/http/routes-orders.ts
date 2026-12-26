import { Router } from "express";
import type { Db } from "../db/client.js";
import { CancelOrderInput, PlaceOrderInput } from "../schemas.js";
import type { SimConfig } from "../services/simulator.js";
import { cancelOrder, listOrders, placeOrder, previewOrder, trackOrder, watchOrder } from "../services/orders.js";
import { openSse } from "./sse.js";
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

  // Live tracking (README G3): `status` on every stage change, `tick` about every 15 s, then the stream ends.
  r.get("/orders/:id/events", async (req, res) => {
    const userId = req.identity!.userId;
    const id = req.params.id === "latest" ? undefined : String(req.params.id);
    await trackOrder(db, userId, { order_id: id }, sim); // plain JSON 404 before the stream starts
    const sse = openSse(res);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      for await (const { view, changed } of watchOrder(db, userId, id, sim, abort.signal)) sse.send(changed ? "status" : "tick", view);
      sse.send("end", { reason: "finished" });
    } catch (err) {
      sse.send("error", { code: "STREAM_ERROR", message: err instanceof Error ? err.message : "stream failed" });
    } finally {
      sse.end();
    }
  });

  r.post("/orders/:id/cancel", async (req, res) => {
    const input = parse(CancelOrderInput, { order_id: req.params.id, reason: req.body?.reason });
    res.json(await cancelOrder(db, actorOf(req), input, sim));
  });

  return r;
}
