import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable } from "@nestjs/common";
import { ProfileRepository } from "./profile.repository";
import { checkUsername } from "./username";

export interface ProfileResponse {
  username: string | null;
}

export interface UsernameAvailability {
  available: boolean;
  reason?: "invalid" | "reserved" | "taken";
  message?: string;
}

const WINDOW_MS = 60_000;
const AVAILABILITY_PER_WINDOW = 30;
const SET_PER_WINDOW = 10;

@Injectable()
export class ProfileService {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly repository: ProfileRepository) {}

  async getProfile(ownerEoa: string): Promise<ProfileResponse> {
    const profile = await this.repository.findByOwner(ownerEoa.toLowerCase());
    return { username: profile?.username ?? null };
  }

  /** Availability for the signed-in wallet. Rate-limited so it cannot be used to enumerate every taken name. */
  async checkAvailability(ownerEoa: string, name: unknown): Promise<UsernameAvailability> {
    this.limit(`avail:${ownerEoa.toLowerCase()}`, AVAILABILITY_PER_WINDOW);
    const check = checkUsername(name);
    if (!check.ok) return { available: false, reason: check.reason, message: check.message };
    const existing = await this.repository.findByKey(check.key);
    if (existing && existing.ownerEoa !== ownerEoa.toLowerCase()) return { available: false, reason: "taken", message: "That username is taken" };
    return { available: true };
  }

  /** Set once: a wallet that already has a username cannot change it (no renames, so names cannot be swapped to impersonate). */
  async setUsername(ownerEoa: string, name: unknown): Promise<ProfileResponse> {
    const owner = ownerEoa.toLowerCase();
    this.limit(`set:${owner}`, SET_PER_WINDOW);
    const check = checkUsername(name);
    if (!check.ok) throw new BadRequestException(check.message);
    const existing = await this.repository.findByOwner(owner);
    if (existing) throw new ConflictException("Username is already set for this wallet");
    try {
      const created = await this.repository.create({ ownerEoa: owner, username: check.username, usernameKey: check.key });
      return { username: created.username };
    } catch (error) {
      // Two requests can pass the reads above together; the unique indexes are the real guard.
      if ((error as { code?: string })?.code === "P2002") {
        const mine = await this.repository.findByOwner(owner);
        throw new ConflictException(mine ? "Username is already set for this wallet" : "That username is taken");
      }
      throw error;
    }
  }

  private limit(key: string, max: number): void {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
    if (recent.length >= max) throw new HttpException("Too many requests, try again shortly", HttpStatus.TOO_MANY_REQUESTS);
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.every((at) => now - at >= WINDOW_MS)) this.hits.delete(k);
  }
}
