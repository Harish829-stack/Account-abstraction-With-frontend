import type { Prisma } from "@prisma/client";

/**
 * Smart account addresses arrive checksummed from some clients and lowercase from others (the financial agent and
 * chatbot lowercase them). Rows are stored as first received, so exact matching made the same account "not found"
 * (or created a duplicate) depending on the caller. All lookups are therefore case-insensitive.
 */
export function accountWhere(address: string, chainId: number): Prisma.SmartAccountWhereInput {
  return { chainId, address: { equals: address, mode: "insensitive" } };
}

export function addressEquals(address: string): Prisma.StringFilter {
  return { equals: address, mode: "insensitive" };
}

/** Oldest row first, so a historical duplicate never shadows the original account. */
export const ACCOUNT_ORDER: Prisma.SmartAccountOrderByWithRelationInput = { id: "asc" };
