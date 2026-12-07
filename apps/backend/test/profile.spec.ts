import { BadRequestException, ConflictException, HttpException } from "@nestjs/common";
import { ProfileController } from "../src/profile/profile.controller";
import { ProfileService } from "../src/profile/profile.service";
import { checkUsername, RESERVED_USERNAMES } from "../src/profile/username";

const ALICE = "0x00000000000000000000000000000000000000aa";
const BOB = "0x00000000000000000000000000000000000000bb";

/** In-memory stand-in for the repository that enforces the same two unique indexes as the table. */
function fakeRepo() {
  const rows: Array<{ ownerEoa: string; username: string; usernameKey: string }> = [];
  return {
    rows,
    findByOwner: jest.fn(async (owner: string) => rows.find((r) => r.ownerEoa === owner) ?? null),
    findByKey: jest.fn(async (key: string) => rows.find((r) => r.usernameKey === key) ?? null),
    create: jest.fn(async (input: { ownerEoa: string; username: string; usernameKey: string }) => {
      if (rows.some((r) => r.ownerEoa === input.ownerEoa || r.usernameKey === input.usernameKey)) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      }
      rows.push(input);
      return input;
    })
  };
}
const make = () => {
  const repo = fakeRepo();
  return { repo, svc: new ProfileService(repo as never) };
};

describe("username rules", () => {
  it.each(["abc", "Jatin_S", "a1_b2_c3", "a".repeat(20)])("accepts %s", (name) => {
    expect(checkUsername(name).ok).toBe(true);
  });
  it.each(["ab", "a".repeat(21), "1abc", "_abc", "has space", "dash-ed", "émile", "аdmin1", "a​bc", "", undefined, 42])(
    "rejects %p",
    (name) => {
      const r = checkUsername(name);
      expect(r.ok).toBe(false);
    }
  );
  it("rejects reserved names in any casing", () => {
    for (const name of ["admin", "Admin", "SUPPORT", "Nexus", "paymaster"]) {
      const r = checkUsername(name);
      expect(r).toMatchObject({ ok: false, reason: "reserved" });
    }
    for (const reserved of RESERVED_USERNAMES) expect(reserved).toBe(reserved.toLowerCase());
  });
  it("derives a lowercase key and keeps the display casing", () => {
    expect(checkUsername("Jatin_S")).toEqual({ ok: true, username: "Jatin_S", key: "jatin_s" });
  });
});

describe("ProfileService", () => {
  it("returns null before a username is set, then the stored display name", async () => {
    const { svc } = make();
    expect(await svc.getProfile(ALICE)).toEqual({ username: null });
    await svc.setUsername(ALICE, "Alice_W");
    expect(await svc.getProfile(ALICE)).toEqual({ username: "Alice_W" });
  });

  it("lowercases the owner address it stores and looks up", async () => {
    const { svc, repo } = make();
    await svc.setUsername(ALICE.toUpperCase().replace("0X", "0x"), "alice");
    expect(repo.rows[0].ownerEoa).toBe(ALICE);
  });

  it("is set-once: a second attempt by the same wallet is refused and changes nothing", async () => {
    const { svc, repo } = make();
    await svc.setUsername(ALICE, "first_name");
    await expect(svc.setUsername(ALICE, "second_name")).rejects.toBeInstanceOf(ConflictException);
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0].username).toBe("first_name");
  });

  it("refuses a name another wallet holds, ignoring case", async () => {
    const { svc } = make();
    await svc.setUsername(ALICE, "Shared_Name");
    await expect(svc.setUsername(BOB, "shared_name")).rejects.toBeInstanceOf(ConflictException);
  });

  it("turns a lost race (unique violation after both reads passed) into a conflict", async () => {
    const { svc, repo } = make();
    repo.findByOwner.mockResolvedValue(null);
    repo.rows.push({ ownerEoa: BOB, username: "Racer", usernameKey: "racer" });
    await expect(svc.setUsername(ALICE, "racer")).rejects.toThrow("taken");
  });

  it("rethrows unexpected repository errors", async () => {
    const { svc, repo } = make();
    repo.create.mockRejectedValueOnce(new Error("db down"));
    await expect(svc.setUsername(ALICE, "alice")).rejects.toThrow("db down");
  });

  it("rejects invalid and reserved names with 400 and never touches the repository", async () => {
    const { svc, repo } = make();
    await expect(svc.setUsername(ALICE, "no spaces")).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.setUsername(ALICE, "admin")).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it("reports availability: free, taken by someone else, own name, invalid, reserved", async () => {
    const { svc } = make();
    expect(await svc.checkAvailability(ALICE, "alice")).toEqual({ available: true });
    await svc.setUsername(ALICE, "Alice");
    expect(await svc.checkAvailability(BOB, "ALICE")).toMatchObject({ available: false, reason: "taken" });
    expect(await svc.checkAvailability(ALICE, "alice")).toEqual({ available: true });
    expect(await svc.checkAvailability(BOB, "x")).toMatchObject({ available: false, reason: "invalid" });
    expect(await svc.checkAvailability(BOB, "admin")).toMatchObject({ available: false, reason: "reserved" });
  });

  it("rate-limits availability checks per wallet", async () => {
    const { svc } = make();
    for (let i = 0; i < 30; i++) await svc.checkAvailability(ALICE, `name_${i}`);
    await expect(svc.checkAvailability(ALICE, "one_more")).rejects.toBeInstanceOf(HttpException);
    await expect(svc.checkAvailability(BOB, "one_more")).resolves.toEqual({ available: true });
  });
});

describe("ProfileController", () => {
  const req = (sub: string) => ({ auth: { sub } }) as never;

  it("always acts on the signed-in wallet, never on an address in the body", async () => {
    const { svc, repo } = make();
    const ctl = new ProfileController(svc);
    await ctl.setUsername({ username: "alice_w", ownerEoa: BOB, userId: BOB }, req(ALICE));
    expect(repo.rows).toEqual([{ ownerEoa: ALICE, username: "alice_w", usernameKey: "alice_w" }]);
    expect(await ctl.me(req(ALICE))).toEqual({ username: "alice_w" });
    expect(await ctl.me(req(BOB))).toEqual({ username: null });
  });

  it("tolerates a missing body", async () => {
    const ctl = new ProfileController(make().svc);
    await expect(ctl.setUsername(undefined as never, req(ALICE))).rejects.toBeInstanceOf(BadRequestException);
  });
});
