import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class ProfileRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByOwner(ownerEoa: string) {
    return this.prisma.userProfile.findUnique({ where: { ownerEoa } });
  }

  findByKey(usernameKey: string) {
    return this.prisma.userProfile.findUnique({ where: { usernameKey } });
  }

  /** Throws Prisma P2002 when the owner already has a profile or the name key is taken; the unique indexes decide, not a prior read. */
  create(input: { ownerEoa: string; username: string; usernameKey: string }) {
    return this.prisma.userProfile.create({ data: input });
  }
}
