import { Router } from "express";
import { CITIES } from "@twiggy/shared";
import type { Db } from "../db/client.js";
import { AppError } from "../errors.js";
import {
  CreateTokenInput,
  EvalTokenInput,
  LoginInput,
  SignupInput,
  UpdateProfileInput,
} from "../schemas.js";
import {
  createEvalUser,
  getProfile,
  issueToken,
  listMcpTokens,
  login,
  revokeToken,
  signup,
  updateProfile,
} from "../services/auth.js";
import { parse, requireAuth, type Limiters } from "./middleware.js";

export function authRoutes(db: Db, limiters: Limiters): Router {
  const r = Router();
  const anyToken = requireAuth(db);
  const sessionOnly = requireAuth(db, ["session"]);

  r.get("/cities", (_req, res) => {
    res.json({ cities: CITIES });
  });

  r.post("/auth/signup", limiters.auth, async (req, res) => {
    const input = parse(SignupInput, req.body);
    const { user_id, session } = await signup(db, input);
    res.status(201).json({ user_id, token: session.token, expires_at: session.expires_at, profile: await getProfile(db, user_id) });
  });

  r.post("/auth/login", limiters.auth, async (req, res) => {
    const { user_id, session } = await login(db, parse(LoginInput, req.body));
    res.json({ user_id, token: session.token, expires_at: session.expires_at, profile: await getProfile(db, user_id) });
  });

  r.post("/auth/logout", anyToken, async (req, res) => {
    await revokeToken(db, req.identity!.userId, req.identity!.tokenId);
    res.status(204).end();
  });

  r.get("/me", anyToken, async (req, res) => {
    res.json({ profile: await getProfile(db, req.identity!.userId) });
  });

  r.patch("/me/profile", anyToken, async (req, res) => {
    const input = parse(UpdateProfileInput, req.body);
    res.json({ profile: await updateProfile(db, req.identity!.userId, input) });
  });

  // MCP tokens: long-lived, one per client, shown once, revocable. Created from a logged-in session.
  r.get("/tokens", sessionOnly, async (req, res) => {
    res.json({ tokens: await listMcpTokens(db, req.identity!.userId) });
  });

  r.post("/tokens", sessionOnly, async (req, res) => {
    const { label } = parse(CreateTokenInput, req.body ?? {});
    const t = await issueToken(db, req.identity!.userId, "mcp", { label, ttlDays: null });
    res.status(201).json({ token: t.token, token_id: t.token_id, token_prefix: t.token_prefix, note: "Copy this token now. It is shown only once." });
  });

  r.delete("/tokens/:id", sessionOnly, async (req, res) => {
    const ok = await revokeToken(db, req.identity!.userId, String(req.params.id));
    if (!ok) throw new AppError("NOT_FOUND", "No such active token.");
    res.status(204).end();
  });

  // Contract for the organisers' automated tests (see README): creates a fresh user with this profile.
  r.post("/eval/token", limiters.eval, async (req, res) => {
    const input = parse(EvalTokenInput, req.body);
    const { token, expires_at } = await createEvalUser(db, input);
    res.status(201).json({ token, expires_at });
  });

  return r;
}
