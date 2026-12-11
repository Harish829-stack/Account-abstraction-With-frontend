import { Body, Controller, Get, Put, Query, Req } from "@nestjs/common";
import type { AuthRequest } from "../auth/auth.guard";
import { ProfileService } from "./profile.service";

/** Always about the signed-in wallet (`req.auth.sub`); the address is never taken from the request body. */
@Controller("profile")
export class ProfileController {
  constructor(private readonly profile: ProfileService) {}

  @Get("me")
  me(@Req() req: AuthRequest) {
    return this.profile.getProfile(req.auth.sub);
  }

  @Get("username-available")
  available(@Query("name") name: unknown, @Req() req: AuthRequest) {
    return this.profile.checkAvailability(req.auth.sub, name);
  }

  @Put("username")
  setUsername(@Body() body: Record<string, unknown>, @Req() req: AuthRequest) {
    return this.profile.setUsername(req.auth.sub, body?.username);
  }
}
