import { Controller, Get, Inject, MessageEvent, Req, Sse } from "@nestjs/common";
import { Observable } from "rxjs";
import type { AuthSession } from "../auth/auth.service";
import { EventBus } from "./event-bus";

const HEARTBEAT_MS = 20_000;

/**
 * Live UserOperation status for the signed-in wallet (Server-Sent Events). The global AuthGuard has already
 * authenticated the request; we only ever forward events whose owner is that wallet on the session's chain.
 * Browsers need a fetch-based SSE client because the session token goes in the Authorization header.
 */
@Controller("events")
export class EventsController {
  constructor(@Inject(EventBus) private readonly bus: EventBus) {}

  @Sse("stream")
  stream(@Req() req: { auth: AuthSession }): Observable<MessageEvent> {
    const { sub, chainId } = req.auth;
    return new Observable<MessageEvent>((subscriber) => {
      const unsubscribe = this.bus.subscribe((event) => {
        if (event.chainId !== chainId) return;
        // Market data is not private to anyone; everything else goes only to the account's owner.
        if (event.type !== "market.changed" && event.owner !== sub) return;
        subscriber.next({ id: event.id, type: event.type, data: event });
      });
      const heartbeat = setInterval(() => subscriber.next({ type: "ping", data: { at: new Date().toISOString() } }), HEARTBEAT_MS);
      heartbeat.unref?.();
      return () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
    });
  }
}

/** Admin-only (the global guard requires an admin session for everything under /admin). */
@Controller("admin/events")
export class EventsAdminController {
  constructor(@Inject(EventBus) private readonly bus: EventBus) {}

  @Get("status")
  status(): Promise<Record<string, unknown>> {
    return this.bus.status();
  }
}
