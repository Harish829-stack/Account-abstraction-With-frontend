import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { announceAccountCreated } from "../common/account-events";
import { AccountsRepository } from "./accounts.repository";
import type { SmartAccountResponse, UpsertSmartAccountInput, UserOperationHistoryItem } from "./accounts.types";

@Injectable()
export class AccountsService {
  constructor(private readonly accountsRepository: AccountsRepository) {}

  async upsertSmartAccount(input: UpsertSmartAccountInput): Promise<SmartAccountResponse> {
    await this.requireChain(input.chainId);
    const existing = await this.accountsRepository.findSmartAccount(input.address, input.chainId);
    // An account's owner is fixed at creation: its address is derived from the owner, and the owner check on every
    // read and sync endpoint relies on this row. Re-registering it under another owner would hand it over.
    if (existing && existing.ownerEoa.toLowerCase() !== input.ownerEoa.toLowerCase()) {
      throw new ForbiddenException("Smart account is registered to a different owner");
    }
    const account = await this.accountsRepository.upsertSmartAccount(input);
    if (!existing) announceAccountCreated({ address: account.address, chainId: account.chainId });
    return this.serializeSmartAccount(account);
  }

  async getSmartAccount(address: string, chainId?: number): Promise<SmartAccountResponse | SmartAccountResponse[]> {
    if (chainId) {
      const account = await this.accountsRepository.findSmartAccount(address, chainId);
      if (!account) throw new NotFoundException("Smart account not found");
      return this.serializeSmartAccount(account);
    }

    const accounts = await this.accountsRepository.listSmartAccounts(address);
    return accounts.map((account) => this.serializeSmartAccount(account));
  }

  async getHistory(address: string, chainId: number, limit = 10): Promise<UserOperationHistoryItem[]> {
    const ops = await this.accountsRepository.listHistory(address, chainId, Math.min(Math.max(limit, 1), 50));
    return ops.map((op) => ({
      userOpHash: op.hash,
      txHash: op.txHash || undefined,
      status: this.toDisplayStatus(op.status),
      label: op.label || undefined,
      timestamp: op.confirmedAt?.getTime() || op.droppedAt?.getTime() || op.createdAt.getTime(),
      details: this.toHistoryDetails(op.status, op.receipt),
      updatedAt: op.updatedAt.toISOString()
    }));
  }

  private async requireChain(chainId: number): Promise<void> {
    const chain = await this.accountsRepository.findChain(chainId);
    if (!chain) throw new NotFoundException(`Chain ${chainId} not found`);
  }

  private serializeSmartAccount(account: {
    address: string;
    ownerEoa: string;
    chainId: number;
    salt: string;
    deployedAt: Date;
  }): SmartAccountResponse {
    return {
      address: account.address,
      ownerEoa: account.ownerEoa,
      chainId: account.chainId,
      salt: account.salt,
      deployedAt: account.deployedAt.toISOString()
    };
  }

  private toDisplayStatus(status: string): UserOperationHistoryItem["status"] {
    switch (status) {
      case "confirmed":
      case "success":
      case "included":
        return "Success";
      case "reverted":
      case "failed":
        return "Reverted";
      case "dropped":
        return "Dropped";
      default:
        return "Pending";
    }
  }

  private toHistoryDetails(status: string, receipt: unknown): string | undefined {
    if (status === "dropped") return "No receipt was found before the backend stale-op window elapsed.";
    if (!receipt || typeof receipt !== "object") return undefined;

    const payload = receipt as Record<string, unknown>;
    if (typeof payload.reason === "string") return payload.reason;
    if (typeof payload.error === "string") return payload.error;
    if (typeof payload.source === "string") return `Indexed via ${payload.source}.`;
    if (status === "reverted") return "The EntryPoint reported this UserOperation as reverted.";
    return undefined;
  }
}
