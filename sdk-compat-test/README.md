# Biconomy SDK vs our Nexus: compatibility test

Local test (hardhat node, chainId 11155111) using the project's own compiled Nexus 1.2.1 artifacts,
wired like scripts/deployNexusCreate3.ts, plus EntryPoint v0.7 at its canonical address.

## Results (@biconomy/abstractjs 2.0.3, 2026-11-27)
| Test | Result |
|---|---|
| SDK computes account address on its own | FAILS: it calls Biconomy's factory ABI; our K1ValidatorFactory reverts |
| SDK initCode for a new account | FAILS: selector 0xea6d13ac vs our createAccount 0x0d51f0b7 |
| Existing account + `accountAddress` override: send 0.01 ETH | WORKS (nonce key, ERC-7579 calldata, K1 signature all accepted) |
| SDK `signMessage` (ERC-1271) verified by our account | WORKS |
| `ourNexusAccount.mjs` adapter: new account deploy + transfer, then a 2nd op | WORKS |

Note: SDK 2.x marks Nexus 1.2.x as legacy (`getLegacyMEEVersion`), it refuses `getMEEVersion("2.1.0")`.

## Run
```
npm i @biconomy/abstractjs@2 viem@2 @account-abstraction/contracts@0.7.0 hardhat@2
npx hardhat --config hardhat.config.cjs node &
node setup.mjs && node sdk-test.mjs && node adapter-test.mjs
```
`setup.mjs` reads artifacts from the `ARTIFACTS` env var (defaults to `../artifacts/contracts`).
Keys in setup.mjs are hardhat's public test keys (local only).
