import type { AuthIdentity } from "../services/auth.js";

declare global {
  namespace Express {
    interface Request {
      identity?: AuthIdentity;
    }
  }
}
export {};
