import { BadRequestException } from "@nestjs/common";
import * as ss from "@aa/smart-sessions";
import { AdminService } from "../src/admin/admin.service";
import type { AdminRepository } from "../src/admin/admin.repository";
import type { ConfigService } from "../src/config/config.service";
import { CANONICAL_SHARED_CONTRACTS, withCanonicalSharedContracts } from "../src/config/nexus-contracts";
import { SHARED_CONTRACT_SEED } from "../src/config/static-config";

describe("Nexus 1.3.3 shared contracts", () => {
  it("are the official Biconomy / SmartSessions addresses", () => {
    expect(CANONICAL_SHARED_CONTRACTS).toEqual({
      ENTRY_POINT: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
      FACTORY: "0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53",
      NEXUS_IMPLEMENTATION: "0x0000B1c01cB3b5770D8806f0D214d50131a08a5B",
      NEXUS_BOOTSTRAP: "0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6",
      K1_VALIDATOR: "0x0000B1C0790E5a28293276C320d2B95D651dBaD6",
      SMART_SESSIONS: ss.ADDRESSES.SMART_SESSIONS
    });
    expect(SHARED_CONTRACT_SEED).toMatchObject(CANONICAL_SHARED_CONTRACTS);
  });

  it("override stale database rows and drop retired 1.2.1 keys", () => {
    const out = withCanonicalSharedContracts({ FACTORY: "0x20BdA3Dc6753650F495D982129B4DEbEb78C5ea1", CREATE3_FACTORY: "0x1", SESSION_KEY_VALIDATOR: "0x2", WEBAUTHN_VALIDATOR: "0x3" });
    expect(out.FACTORY).toBe(ss.NEXUS.FACTORY);
    expect(out).not.toHaveProperty("CREATE3_FACTORY");
    expect(out).not.toHaveProperty("SESSION_KEY_VALIDATOR");
    expect(out.WEBAUTHN_VALIDATOR).toBe("0x3");
  });

  it("cannot be changed through the admin API", async () => {
    const repo = { upsertSharedContracts: jest.fn() };
    const admin = new AdminService(repo as unknown as AdminRepository, { invalidateConfigCache: jest.fn() } as unknown as ConfigService);
    await expect(admin.updateSharedContracts({ FACTORY: "0x0000000000000000000000000000000000000009" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(admin.updateSharedContracts({ SESSION_KEY_VALIDATOR: "0x0000000000000000000000000000000000000009" })).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.upsertSharedContracts).not.toHaveBeenCalled();
  });
});
