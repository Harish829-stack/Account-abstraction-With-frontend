import { ethers } from "ethers";
import { ActionTag } from "../src/common/action-tags";
import { deriveReceiptEffects, type ReceiptLog } from "../src/actions/action-verifiers";
import * as ss from "@aa/smart-sessions";

const account = "0x1111111111111111111111111111111111111111";
const usdc = "0x2222222222222222222222222222222222222222";
const pool = "0x3333333333333333333333333333333333333333";
const smartSessions = ss.ADDRESSES.SMART_SESSIONS;
const permissionId = `0x${"ab".repeat(32)}`;
const addressTopic = (address: string) => `0x${address.slice(2).padStart(64, "0")}`;

const log = (address: string, signature: string, topics: string[] = []): ReceiptLog => ({
  address,
  topics: [ethers.id(signature), ...topics],
  data: "0x"
});

describe("receipt-derived action effects", () => {
  it("derives USDC balance and allowance only from matching logs", () => {
    const effects = deriveReceiptEffects({
      account,
      code: "0x1234",
      logs: [
        log(usdc, "Transfer(address,address,uint256)", [addressTopic(account), addressTopic(pool)]),
        log(usdc, "Approval(address,address,uint256)", [addressTopic(account), addressTopic(pool)])
      ],
      contracts: { usdcToken: usdc }
    });

    expect(effects).toEqual(expect.arrayContaining([
      ActionTag.ETH_BALANCE,
      ActionTag.USDC_BALANCE,
      ActionTag.APPROVAL
    ]));
    expect(effects).not.toContain(ActionTag.DEPLOYMENT);
  });

  it("derives Aave and session-key effects from protocol logs", () => {
    const effects = deriveReceiptEffects({
      account,
      code: "0x1234",
      logs: [
        log(pool, "Deposited(address,uint256)", [addressTopic(account)]),
        { address: smartSessions, topics: [ethers.id("SessionRemoved(bytes32,address)")], data: ethers.concat([permissionId, addressTopic(account)]) }
      ],
      contracts: { aavePool: pool }
    });

    expect(effects).toEqual(expect.arrayContaining([ActionTag.AAVE_POSITION, ActionTag.SESSION_KEY]));
  });

  it("ignores SmartSessions events for another account or from another contract", () => {
    const other = "0x5555555555555555555555555555555555555555";
    const effects = deriveReceiptEffects({
      account,
      code: "0x1234",
      logs: [
        { address: smartSessions, topics: [ethers.id("SessionCreated(bytes32,address)")], data: ethers.concat([permissionId, addressTopic(other)]) },
        { address: other, topics: [ethers.id("SessionCreated(bytes32,address)")], data: ethers.concat([permissionId, addressTopic(account)]) }
      ],
      contracts: {}
    });
    expect(effects).not.toContain(ActionTag.SESSION_KEY);
  });
});
