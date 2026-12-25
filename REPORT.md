# CipherBounty — Build Report (Phase 1: local smart-contract core)

**Date:** 2026-12-25
**Workspace:** `/private/var/folders/wq/h65r98655tz83wp028101vlc0000gn/T/opencode/cipherbounty/`
**Deadline context:** BNB Chain Privacy Hackathon, Zama track — submissions by 2027-01-15, 23:59 UTC.
**Scope of this phase:** local smart-contract development only. No testnet/mainnet deployment, no faucets, no accounts, no wallet actions, no browser. Everything below ran offline against the in-process FHEVM mock.

---

## 1. TL;DR

- **Delivered:** a working Hardhat 3 project (started from `zama-ai/fhevm-hardhat-template`) with `CipherBounty.sol`, the ERC-7984 interfaces it needs, a local-only `MockConfidentialToken`, 13 passing tests, an `npx hardhat demo` task that runs the whole story on the in-process FHEVM network, Ignition modules for local and BSC-testnet deployment, and docs (`README.md`, this report).
- **Core flows working:** create program with encrypted reward table → fund via `confidentialTransferAndCall` receiver hook → submit report commitment → triager submits encrypted severity → FHE `select` + `min(reward, escrow)` → confidential transfer to researcher → escrow updated from the token's returned handle → report `Settled`. Double settle, unauthorized triage, unauthorized funding, spoofed hook calls, input-proof replay, wrong reveal preimages and unauthorized decryption all fail as intended.
- **Evidence:** `npm test` → 14 passing test files/entries (13 CipherBounty tests + helpers file); `contracts/CipherBounty.sol` line coverage 99.28%, statement coverage 99.35%; `npm run lint` and `npm run build:ts` clean; `npm run demo` prints the full flow and reconciles refunds; both Ignition modules were executed against a local `hardhat node`.
- **Not done (by design or blocked on browser):** BSC testnet deployment and live E2E against real `cUSDCMock`/relayer/KMS, frontend app, verification on BscScan, video, X post, HackQuest submission. Operator steps are in §7.

---

## 2. What was built

```
contracts/
  CipherBounty.sol                              core escrow + triage contract (Solidity 0.8.27, FHEVM)
  interfaces/IConfidentialToken.sol             ERC-7984 subset matching deployed cUSDCMock ABI
  interfaces/IConfidentialTransferReceiver.sol  receiver hook (returns ebool, OZ confidential-contracts 0.5.x)
  mocks/MockConfidentialToken.sol               local-only confidential token mock
test/
  CipherBounty.ts                               13 node:test cases
  helpers.ts                                    typed helpers (batched encrypt, fund, decrypt, revert/ACL assertions)
tasks/
  index.ts, actions/demo.ts                     `npx hardhat demo`
ignition/modules/
  CipherBounty.ts                               local: MockConfidentialToken + CipherBounty
  CipherBountyTestnet.ts                        BSC testnet: CipherBounty wired to canonical cUSDCMock
hardhat.config.ts                               Hardhat 3 + FHEVM plugin, hardhatMainnet, localhost, bscTestnet, sepolia
README.md, REPORT.md, LICENSE (MIT)
```

Removed from the template: `FHECounter.sol`, its test, its tasks and its Ignition module.

### Contract surface (`CipherBounty.sol`)

| Function                                                                                 | Who                    | Purpose                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createProgram(scopeHash, triager, encCritical, encHigh, encMedium, encLow, inputProof)` | anyone (becomes owner) | Stores 4 encrypted reward handles; `FHE.allowThis` + `FHE.allow(owner)`; escrow initialized to encrypted zero; emits `ProgramCreated` with handles only.                                                                                                                                                                   |
| `onConfidentialTransferReceived(operator, from, amount, data)`                           | token contract only    | Credits `escrow += amount` for `programId = abi.decode(data, uint256)` when `from == program.owner`; returns encrypted `true` allowed to the contract and transiently to the token; emits `ProgramFunded`.                                                                                                                 |
| `submitReport(programId, commitment)`                                                    | anyone (researcher)    | Registers Pending report; rejects zero/duplicate commitment, closed/paused/unknown program; emits `ReportSubmitted`.                                                                                                                                                                                                       |
| `triage(reportId, encryptedSeverity, inputProof)`                                        | program triager only   | `select(severity, table)` → `min(reward, escrow)` → `confidentialTransfer(researcher, payout)` → escrow reduced by returned handle; marks Settled before the external call; ACL-allows payout to researcher; emits `ReportSettled` with the payout handle only. `0=Critical, 1=High, 2=Medium, 3=Low`, other values → Low. |
| `revealReport(reportId, reportHash, salt)`                                               | anyone with preimage   | Checks `keccak256(abi.encode(reportHash, salt)) == commitment`, stores `revealedReportHash`; emits `ReportRevealed`. Optional; not needed to settle.                                                                                                                                                                       |
| `setTriager(programId, newTriager)`                                                      | program owner          | Rotates triager (new triager can settle pending reports).                                                                                                                                                                                                                                                                  |
| `setPaused(programId, paused)`                                                           | program owner          | Blocks new reports only; settlement of pending reports continues.                                                                                                                                                                                                                                                          |
| `closeProgram(programId)`                                                                | program owner          | Only when `pendingCount == 0`; sends remaining escrow to owner confidentially and closes the program.                                                                                                                                                                                                                      |
| `getProgram`, `getReport`, `isCommitmentUsed`, `programCount`, `reportCount`, `token`    | view                   | Public metadata plus ciphertext handles.                                                                                                                                                                                                                                                                                   |

Events: `ProgramCreated`, `ProgramFunded`, `TriagerUpdated`, `ProgramPausedSet`, `ProgramClosed`, `ReportSubmitted`, `ReportRevealed`, `ReportSettled` — all carry handles and public metadata only. Custom errors are granular (`NotTriager`, `ReportNotPending`, `NotProgramOwner`, `ProgramIsClosed`, `ProgramIsPaused`, `DuplicateCommitment`, `InvalidReveal`, `AlreadyRevealed`, `PendingReportsRemain`, `TransferNotAccounted`, …) so failures are diagnosable without an encrypted-state revert oracle.

### ACL summary

- Reward table: contract + owner.
- Escrow: contract only (never decryptable by owner/triager/researcher/observer while the program is open).
- Settled payout: contract + report researcher.
- Severity: encrypted input only, never stored/emitted.
- `closeProgram` refund is a confidential transfer to the owner; observers still see only handles.

### Token integration decisions

The real `cUSDCMock` on BSC testnet (`0xbD875FBC6048461f703691793049Da082CeF9e78`) is an ERC-1967 proxy whose implementation (`0xc2200Ccdb8900A7678F0223528536332C2496795`) is verified on Sourcify. I pulled its verified sources and derived the exact interface and hook semantics from OpenZeppelin confidential-contracts 0.5.3 as deployed (not just from the newer docs):

- `confidentialTransfer(address to, euint64 amount) → euint64 transferred`
- `confidentialTransferAndCall(address to, externalEuint64, bytes proof, bytes data) → euint64`
- receiver hook `onConfidentialTransferReceived(address operator, address from, euint64 amount, bytes data) returns (ebool)`
- token checks `!FHE.isInitialized(retval) || FHE.isAllowed(retval, to)` and then uses `retval` in `FHE.select`; the receiver must therefore return an `ebool` it has **`allowThis`**'d and **transiently allowed to the token** (`FHE.allowTransient(accepted, msg.sender)`), as OpenZeppelin's `ERC7984ReceiverMock` does.
- token requires `FHE.isAllowed(amount, msg.sender)` on the `euint64` overload, **and** the token itself computes on `amount`, so the caller must also call `FHE.allowTransient(amount, address(token))` before transferring. CipherBounty does this in `triage` and `closeProgram`.
- `confidentialTransfer` returns `transferred` and `_update` grants `FHE.allow(transferred, from)` / `FHE.allow(transferred, to)`. CipherBounty asserts `FHE.isAllowed(transferred, address(this))` and reduces escrow by that returned handle with a saturating `FHE.select`.

`MockConfidentialToken` mirrors those semantics (encrypted balances, open `mint`, `confidentialTransfer` overloads, `confidentialTransferAndCall` with `ebool` success/refund, ACL grants, `ConfidentialTransfer` events) and is clearly marked test-only. It is not meant for public deployment.

---

## 3. Verification: commands and results

Environment: macOS, Node v22.22.2 (template asks >= 22.23.4; only an npm `EBADENGINE` warning), npm 10.9.7, Hardhat 3.20, `@fhevm/solidity` 0.14.9, `@fhevm/hardhat-plugin-v3` 0.14.1, viem 2.55.19. No Node upgrade was needed.

| Command                                                                                                                          | Result                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `npm ci` / `npm install`                                                                                                         | Works; `package-lock.json` updated for rename to `cipherbounty@0.1.0`.                                      |
| `npm run compile`                                                                                                                | `Compiled 4 Solidity files with solc 0.8.27 (evm target: cancun)`.                                          |
| `npm test`                                                                                                                       | `14 passing` (13 CipherBounty tests + helpers file), ~0.5 s per FHE-heavy test, whole suite ~4 s.           |
| `npm run test:coverage`                                                                                                          | Passes; coverage table below.                                                                               |
| `npm run build:ts`                                                                                                               | Clean.                                                                                                      |
| `npm run lint`                                                                                                                   | Clean (ESLint strict type-checked + Prettier).                                                              |
| `npm run demo`                                                                                                                   | Runs end-to-end on the in-process FHEVM network; refund `6000` reconciles.                                  |
| `npx hardhat node --network hardhatMainnet` + `npx hardhat ignition deploy --network localhost ignition/modules/CipherBounty.ts` | Deploys MockConfidentialToken + CipherBounty on localhost.                                                  |
| `npx hardhat ignition deploy --network localhost ignition/modules/CipherBountyTestnet.ts`                                        | Deploys `CipherBounty` wired to the default parameter `cUSDCMock` address (module smoke test on localhost). |

### `npm test` output (trimmed)

```
  CipherBounty
    ✔ happy path: HIGH report settles 2,000 cUSDC, researcher decrypts payout, observers cannot (537ms)
    ✔ reward table: Critical/High/Medium/Low select correctly, out-of-range severity falls back to Low, close refunds remainder (318ms)
    ✔ escrow cap: reward above escrow pays exactly the escrow, no revert (107ms)
    ✔ zero escrow: report still settles with zero payout and no revert (78ms)
    ✔ double settle reverts and never pays twice (132ms)
    ✔ only the program triager can submit a severity (142ms)
    ✔ only a program owner can fund their program; spoofed hooks and bad funding data revert (192ms)
    ✔ owner-only administration: setTriager, setPaused, closeProgram (259ms)
    ✔ report commitments: validation, duplicates, and optional reveal/verify step (125ms)
    ✔ programs have isolated encrypted escrows (141ms)
    ✔ invariant: across many reports total paid never exceeds funded and refund reconciles (476ms)
    ✔ encrypted inputs are bound to the submitting account and contract (138ms)
    ✔ rejects unknown programs/reports and zero addresses

  ✔ …/test/helpers.ts

14 passing (14 nodejs)
```

### Coverage (`npm run test:coverage`)

```
║ contracts/CipherBounty.sol                 │ 99.28 % lines │ 99.35 % statements │ uncovered: 374 (defensive TransferNotAccounted) │
║ contracts/mocks/MockConfidentialToken.sol  │ 78.26 % lines │ 78.57 % statements │ uncovered: refund/rejection and burn-ish mock paths not used by CipherBounty │
║ Total                                      │ 92.27 %       │ 92.02 %            │
```

The single uncovered line in `CipherBounty.sol` is the defensive revert for a non-compliant token that returns a handle not ACL-allowed to the contract; exercising it would need a deliberately malicious token mock.

### Test-by-test evidence highlights

- **Happy path** — researcher decrypts `report.payout` = `2000n` and own token balance = `2000n`; owner decrypts reward handles `[5000, 2000, 500, 100]`; observer, triager, owner fail to decrypt payout/escrow/reward handles they are not allowed on with `AclUserDecryptionError: User 0x… is not authorized to decrypt handle 0x…`; `ReportSettled` args are exactly `{reportId, programId, researcher, payout}` and the payout handle is a 32-byte ciphertext; token and CipherBounty logs contain no 32-byte word equal to 2000, 5000 or 8000. (Note: the local cleartext FHEVM coprocessor emits its own debug logs containing values; the test filters to logs emitted by CipherBounty and the token, which is what a real chain would expose from the app.)
- **Reward table matrix** — Critical 5000, High 2000, Medium 500, Low 100, severity 7 → 100, severity 255 → 100; six sequential payouts; closing refunds `200` from `8000`; observer cannot decrypt the owner's post-close balance.
- **Escrow cap** — 1500 escrow + critical report → payout `1500n`, no revert; closing refunds `0n`.
- **Zero escrow** — unfunded program → critical report settles with `0n`, no revert.
- **Double settle** — second/third `triage` calls revert `ReportNotPending(1)`; researcher balance stays `2000n`.
- **Unauthorized triage** — owner, researcher, observer, outsider, auditor all revert `NotTriager(reportId, caller)`; report stays Pending with zero payout; real triager later settles at Medium (500).
- **Owner-only funding/admin** — outsider with 5000 tokens cannot fund → `NotProgramOwner`, balance unchanged; malformed funding data → `InvalidFundingData`; unknown program → `ProgramNotFound`; direct hook call → `OnlyToken`; outsider can create their own program; non-owner `setTriager`/`setPaused`/`closeProgram` → `NotProgramOwner`; `closeProgram` with a pending report → `PendingReportsRemain`; paused blocks new reports but not triage; triager rotation works; closed program rejects `submitReport` (incl. after unpause attempt), funding, pause, rotation, close.
- **Commitments/reveal** — zero commitment → `InvalidCommitment`; duplicate on same program → `DuplicateCommitment` (allowed on another program); wrong hash/salt → `InvalidReveal`; correct reveal stores `revealedReportHash`; second reveal → `AlreadyRevealed`; reveal is not needed for settlement.
- **Isolation** — unfunded program's critical report pays `0n`; funded program still pays `5000n`.
- **Invariant** — 8 reports, severities `[0,0,1,3,2,1,0,3]`, 6000 funded → payouts `[5000, 1000, 0, 0, 0, 0, 0, 0]`; total paid never exceeds funded; every re-settle reverts `ReportNotPending`; close refunds `0n`.
- **Input binding** — reward ciphertexts encrypted for `outsider` are rejected when `owner` calls `createProgram` (`InvalidSigner(address)` = `0xbf18af43` in the cleartext input verifier); after rotating the triager, the old triager's encrypted severity is rejected when the new triager submits it, while the new triager's own ciphertext works.
- **Unknown ids / zero args** — `getProgram(1)` / `getReport(1)` revert `ProgramNotFound` / `ReportNotFound`; `setPaused(999, …)` → `ProgramNotFound`; `CipherBounty` deployed with zero token → `ZeroAddress`; zero triager → `ZeroAddress`; zero scope hash → `InvalidScopeHash`.

### `npm run demo` (trimmed output)

```
=== Deploy MockConfidentialToken + CipherBounty ===
cUSDCMock (local mock) 0x5fbdb2315678afecb367f032d93f642f64180aa3
CipherBounty           0xe7f1725e7734ce288f8367e1bb143e90bb3f0512

=== 1) Owner creates "Acme Protocol" bounty program with encrypted rewards [5000, 2000, 500, 100] ===
programId 1n | escrow handle 0x39fe2fe82c…690500
reward handles 0x27ba5b1076…690500, 0x8e339b8799…690500, 0x4ae577c6b8…690500, 0x773a59b424…690500

=== 4) Triager submits encrypted severity HIGH (index 1) ===
report status Settled | payout handle 0x46d50daeb8…690500

=== 5) Researcher decrypts their payout ===
payout  = 2000 (expected HIGH = 2000)
balance = 2000

=== 6) Observer tries to decrypt the same payout handle ===
DENIED: User 0x90F79bf6EB2c4f870365E785982E1f101E93b906 is not authorized to decrypt handle 0x46d50daeb8…

=== 7) Escrow-cap path: second program funded with 1,500; Critical reward is 5,000 ===
Critical report on 1,500 escrow → payout 1500 (capped at escrow, no revert)

=== 8) Double-settle attempt on report 1 ===
REVERTED: ReportNotPending

=== 9) Owner closes both programs and receives remaining escrow ===
owner refund = 8,000 - 2,000 (program 1) + 1,500 - 1,500 (program 2) = 6000
```

### Engineering findings worth knowing

1. **Hook return must be allowed to the token.** First funding attempt failed with `ACLNotAllowed` inside the token's refund `select`. Fix: in the receiver hook, return `ebool` with `FHE.allowThis(accepted)` and `FHE.allowTransient(accepted, msg.sender)` (token). This matches OpenZeppelin's `ERC7984ReceiverMock` for confidential-contracts 0.5.x, i.e. what the deployed `cUSDCMock` expects.
2. **Caller must transiently allow the token on the amount handle.** `confidentialTransfer(to, euint64)` checks the caller's permission, then the token itself runs FHE ops on the amount. Fix: `FHE.allowTransient(payout, address(token))` (and same for `refund` in `closeProgram`).
3. **Insufficient token balance transfers 0, it does not revert.** ERC-7984's `_update` pays `min(balance, amount)`. The test helper therefore mints before funding; an unfunded owner would silently "fund" 0. This is a privacy feature (no balance oracle) but the frontend should check balances or watch `escrow` changes before announcing a funding.
4. **Input proofs are bound to `(contract, user)`.** Batching the four reward values under one proof works via `fhevm.client.encryptValues(...)` locally (the plugin's `fhevm.helpers` only exposes single-value inputs). Replays across accounts are rejected by the input verifier.
5. **Coverage instrumentation drops decoded custom-error names** in some cross-contract reverts; `expectBountyRevert` matches either the decoded name or the ABI-derived 4-byte selector, so tests are robust in both modes.
6. **Cleartext mock debug logs.** The local FHEVM coprocessor emits cleartext operand/result logs from its own addresses; the "no plaintext in logs" assertions intentionally inspect only logs emitted by CipherBounty and the token.

---

## 4. Known gaps and honest limitations

- **No live testnet run yet.** Local tests use the cleartext FHEVM mock and `MockConfidentialToken`. The real `cUSDCMock` integration was implemented from the verified deployed implementation but has not been exercised against the live token, relayer or KMS. The operator must confirm the first live create/fund/triage/settle/decrypt cycle (§7).
- **No frontend, no deployment artifacts, no video/X/submission.** These were out of scope for this subagent phase.
- **Privacy is not absolute.** Addresses, timing, report counts and statuses are public; only amounts, reward table, severity and escrow are encrypted. The 2:45 demo should state this.
- **Trust in triager and owner reward table.** No arbitration/challenge window; the researcher cannot cryptographically verify the encrypted reward table matches advertised values. The triager can refuse to settle (escrow then cannot be closed while the report is pending).
- **Owner can rotate triager and pause new reports.** Intended admin powers; a malicious owner could pause submissions or appoint a friendly triager, but cannot alter the reward table or claw back settled payouts.
- **`revealReport` is permissionless with the preimage** and publishes `reportHash` (hash of the URI, not the report). It is optional; the demo can skip it or mention it as a stretch.
- **Units.** Contract amounts are raw `uint64` base units; `cUSDCMock` has 6 decimals. Tests/demo use unscaled small numbers (5000/2000/1000/100); the frontend must encrypt `displayAmount * 1e6`.
- **`MockConfidentialToken` is not production code** (no operators/`transferFrom`, no burn/unwrap, open mint) and covers only what CipherBounty needs; some mock branches (receiver rejection/refund, zero-address paths) are not tested.
- **Gas/HCU not measured** on a real network; FHE ops are the cost driver (create ≈ 4 trivial inputs + trivial zero; triage ≈ 4 eq + 3 select + min + sub/le/select + ACL).
- **Node version** is 22.22.2 vs template's ">= 22.23.4" engine field; everything worked, but the operator may prefer Node 22.23.4+ for CI fidelity.

---

## 5. Repo hygiene, size and disk

- `df` before starting: 61 GiB available on the data volume; still ~61 GiB available.
- Repo size: **396 MB total**, of which `node_modules` is **384 MB** (needed to run tests/lint), `artifacts` 12 MB, `.git` **164 KB** (shallow clone, one commit), source + tests + docs < 150 KB.
- Cleaned: `coverage/`, `.coverage_*`, `ignition/deployments/`, scratch debug tests. `.gitignore` already ignores `node_modules`, `artifacts`, `cache`, `dist`, `deployments`, `coverage`, env/log files.
- The repo is still on the template's initial git commit with all CipherBounty files untracked/modified (no commits made, no remote added). The operator can create the GitHub repo and commit/push when ready; nothing secret is in the tree (no `.env`, no keys).
- `package-lock.json` is in sync with `package.json` (`npm install --package-lock-only` was run after renaming to `cipherbounty@0.1.0`).

---

## 6. Chain facts used (checked 2026-12-25)

| Item                        | Value                                                                                                                                                                                                                                                                                           | How verified                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BSC testnet chain id        | 97                                                                                                                                                                                                                                                                                              | `eth_chainId` → `0x61` on public RPC                                                                                                                                  |
| Public RPC                  | `https://data-seed-prebsc-1-s1.binance.org:8545`                                                                                                                                                                                                                                                | answered `eth_chainId`, `eth_getStorageAt`, `eth_call`                                                                                                                |
| `cUSDCMock`                 | `0xbD875FBC6048461f703691793049Da082CeF9e78`                                                                                                                                                                                                                                                    | docs page `addresses/testnet/apps`; contract code present; proxy → impl `0xc2200Ccdb8900A7678F0223528536332C2496795` via EIP-1967 slot                                |
| `cUSDCMock` implementation  | OpenZeppelin confidential-contracts 0.5.3, `@fhevm/solidity` 0.13.0, `ConfidentialWrapper`/`ERC7984Upgradeable`                                                                                                                                                                                 | Sourcify v2 `full/exact_match` sources (`sourcify.dev/server/v2/contract/97/0x…`)                                                                                     |
| `USDCMock` (underlying)     | `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`                                                                                                                                                                                                                                                    | docs + `eth_call`: name "USD Coin (Mock)", symbol "USDCMock", decimals 6; `eth_call` of `mint(address,uint256)` returns success with zero balance/no allowance needed |
| Wrappers Registry           | `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43`                                                                                                                                                                                                                                                    | docs                                                                                                                                                                  |
| `BNB_HANDLE_ALLOWER`        | `0x623BaB595de4493e0d3C9E5b18a16dD6C74A95aF`                                                                                                                                                                                                                                                    | docs (not needed by CipherBounty)                                                                                                                                     |
| Zama testnet relayer        | `https://relayer.testnet.zama.org`                                                                                                                                                                                                                                                              | Zama foundry chains/RPC reference                                                                                                                                     |
| FHEVM BSC testnet contracts | ACL `0x9Adac873Ae2f737AF011f0778305Cff0B220ac36`, FHEVMExecutor `0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08`, InputVerifier `0xDd378841F0125656b97818d9d371e1027Df4c424`, KMSVerifier `0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB`, ProtocolConfig `0xC320dd3d4e15D8E4c20dff42fE09Aa936A88b3ED` | `@fhevm/solidity` 0.14.9 `ZamaConfig.sol` (`_getBscTestnetConfig`)                                                                                                    |
| BSC mainnet (for roadmap)   | chain 56, supported by `ZamaMultiChainConfig`                                                                                                                                                                                                                                                   | `ZamaConfig.sol`                                                                                                                                                      |
| SDK v3                      | `@zama-fhe/sdk`, chain preset `bscTestnet`, `web()` relayer, `sdk.encrypt({ values, contractAddress, userAddress })`, `sdk.decryption.decryptValues([{ encryptedValue, contractAddress }])`                                                                                                     | docs `sdk/guides/configuration.md`, `sdk/guides/encrypt-decrypt.md`                                                                                                   |

Read-only RPC queries (`eth_chainId`, `eth_getStorageAt`, `eth_call`) and Sourcify/GitHub/docs fetches were used for research; **no transactions were sent and no accounts were created**.

---

## 7. Operator runbook (when browser returns)

### 7.1 Wallets and faucet (owner clicks)

1. In MetaMask/Rabby add **BNB Smart Chain Testnet**: chain id `97`, RPC `https://data-seed-prebsc-1-s1.binance.org:8545`, symbol `tBNB`, explorer `https://testnet.bscscan.com`.
2. Create/use three fresh accounts: **Owner** (deploys, creates and funds programs), **Triager** (submits severity), **Researcher** (submits report, decrypts payout). A fourth read-only address can serve as **Observer** (no funds needed).
3. Faucet: send tBNB to Owner (~0.05–0.2 tBNB is plenty for deployment + demo txs) and small amounts (~0.02 tBNB each) to Triager and Researcher because they send their own triage/submit transactions. Options when browser is back: BNB Chain testnet faucet at `bnbchain.org/en/testnet-faucet`, QuickNode BNB testnet faucet (`faucet.quicknode.com/binance-smart-chain/bnb-testnet`), or the official BNB Chain Telegram faucet bot (`@bnbchain_official_bot`) as fallback. Captcha/wallet-connect is required; this is the only manual crypto step.
4. Export the **Owner burner private key only** into the Hardhat keystore (never commit it):
   ```bash
   cd /private/var/folders/wq/h65r98655tz83wp028101vlc0000gn/T/opencode/cipherbounty
   npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY
   # optional if the public RPC is throttled:
   # export BSC_TESTNET_RPC_URL=https://your-private-bsc-testnet-rpc
   ```

### 7.2 Deploy to BSC testnet (operator)

```bash
npm ci
npm run compile
npm run deploy:bscTestnet
# = npx hardhat ignition deploy --network bscTestnet ignition/modules/CipherBountyTestnet.ts
# default constructor arg: cUSDCMock 0xbD875FBC6048461f703691793049Da082CeF9e78
# override if Zama publishes a new cUSDCMock:
#   npx hardhat ignition deploy --network bscTestnet ignition/modules/CipherBountyTestnet.ts \
#     --parameters CipherBountyBscTestnetModule.tokenAddress=0x<newCUSDC>
```

Record the deployed `CipherBountyBscTestnetModule#CipherBounty` address from the output (also saved under `ignition/deployments/bscTestnet/`). If Ignition asks for confirmation on a first deploy, accept once; it only sends the two deployment transactions (no constructor args beyond the token address).

Post-deploy checks (read-only, BscScan or viem):

- `token()` returns `0xbD875FBC6048461f703691793049Da082CeF9e78`.
- `programCount()` = 0, `reportCount()` = 0.
- Verify source on BscScan ("Verify & Publish" with the three contract files, solc 0.8.27, optimizer settings as compiled; or Sourcify). Optional but valuable for judging.

### 7.3 Get cUSDC in the Owner wallet (browser, testnet only)

Underlying `USDCMock` is an open mock faucet; `cUSDCMock` is its confidential wrapper. For each amount the demo needs (e.g. 8,000 cUSDC for program 1 and 1,500 cUSDC for the cap demo; base units are 6 decimals):

1. On USDCMock (`0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`, verified implementation not needed for calls) call `mint(ownerAddress, amountBaseUnits)` — e.g. `8_000_000_000` for 8,000 cUSDC. This is an open mint on the mock (simulated via `eth_call` and confirmed to succeed from an arbitrary sender).
2. Call `approve(0xbD875FBC6048461f703691793049Da082CeF9e78, amountBaseUnits)` on USDCMock.
3. Call `wrap(ownerAddress, amountBaseUnits)` on `cUSDCMock` (`0xbD875…`). The Owner now holds that amount as an encrypted cUSDCMock balance.
4. Repeat the mint/approve/wrap sequence (or mint a larger amount once and wrap in parts) so the Owner has at least `8,000 + 1,500 = 9,500 cUSDC` for the demo flow. The mock mint is public, so judges can do the same later (the frontend "test faucet" should wrap this into one click).

The deployed `CipherBounty` is already wired to `cUSDCMock`; no further setup transaction is required.

### 7.4 Recommended live E2E rehearsal (script, manual or frontend)

Use the exact calls the tests make (see `test/helpers.ts`):

1. Owner encrypts `[5000, 2000, 500, 100] * 1e6` (one batched input, contract = CipherBounty, user = Owner) and calls `createProgram(keccak256("acme-protocol/scope-v1"), triagerAddress, c, h, m, l, proof)`.
2. Owner encrypts `8000e6` with **contract = cUSDCMock**, user = Owner; calls `cUSDCMock.confidentialTransferAndCall(cipherBounty, amountHandle, proof, abi.encode(1))`. Check `getProgram(1).escrow` changed to a new handle and the tx succeeded.
3. Researcher computes `reportHash = keccak256(reportUri)`, random salt, `commitment = keccak256(abi.encode(reportHash, salt))` and calls `submitReport(1, commitment)`.
4. Triager encrypts `{ type: 'euint8', value: 1 }` with contract = CipherBounty, user = Triager; calls `triage(1, severityHandle, proof)`.
5. Researcher decrypts `getReport(1).payout` (contract = CipherBounty) → expect `2000e6`; decrypts `cUSDCMock.confidentialBalanceOf(researcher)` → `2000e6`. Observer attempts to decrypt the same payout handle → must fail with an authorization error.
6. Repeat with program 2 funded `1500e6` and a Critical (index 0) report → payout `1500e6` capped, no revert.
7. Double-settle report 1 → revert `ReportNotPending`.
8. Owner calls `closeProgram(1)` (needs zero pending reports) → Owner's cUSDCMock balance grows by `6000e6`; `closeProgram(2)` → `0`. Record tx hashes for `REPORT.md`/submission evidence and BscScan links.

If step 2 or 4 fails on the live token, capture the revert data; the most likely integration points are the two ACL grants documented in §2 (hook return allowed to token; payout transiently allowed to token) — both are implemented and were required in the mock, so the expectation is they work as-is.

### 7.5 Frontend wiring (next build phase)

- Stack: Vite + React + viem/wagmi; add `@zama-fhe/sdk` and `@zama-fhe/sdk/web` for encryption/decryption, chain preset `bscTestnet`, `relayers: { [bscTestnet.id]: web() }`; shared testnet relayer needs no API key. App reads `VITE_CIPHER_BOUNTY_ADDRESS` and uses the canonical cUSDCMock address above.
- Calls and encryption:
  - `sdk.encrypt({ values: [4 × { type: 'euint64', value: baseUnits }], contractAddress: cipherBounty, userAddress: owner })` → `createProgram`.
  - `sdk.encrypt({ values: [{ type: 'euint64', value: baseUnits }], contractAddress: cUSDCMock, userAddress: owner })` → `cUSDCMock.confidentialTransferAndCall(cipherBounty, encryptedValues[0], inputProof, encodeAbiParameters([{ type: 'uint256' }], [programId]))`.
  - `sdk.encrypt({ values: [{ type: 'euint8', value: severity }], contractAddress: cipherBounty, userAddress: triager })` → `triage`.
  - `sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress }])` — Bounty for `getReport(id).payout` / reward handles; cUSDCMock for balances. Only the ACL-allowed wallet can decrypt; the wallet signs a permit prompt.
- Views/tabs: Owner (create program, fund, close, decrypt reward table/refund), Triager (list pending reports, encrypt severity 0–3, submit), Whitehat (submit commitment, reveal, decrypt own payout & balance), Observer ("what the chain sees": handles, addresses, statuses, events; attempts to decrypt fail). Show amounts scaled by `1e6`.
- In-app faucet (one click): `USDCMock.mint(owner, X)` → `approve(cUSDCMock, X)` → `cUSDCMock.wrap(owner, X)`.
- Demo mode fallback for judges without a wallet: seeded local data mirroring the same four tabs.
- Hosting: Vercel or GitHub Pages; submission needs a public live URL.

### 7.6 Submission checklist status

- [x] Local contract core + tests + docs (this phase).
- [ ] Deploy `CipherBounty` to BSC testnet, record address + tx hashes (§7.2, §7.4).
- [ ] Fund Owner with tBNB and wrap cUSDC (§7.1, §7.3).
- [ ] Frontend app live at public URL (§7.5).
- [ ] BscScan/Sourcify verification.
- [ ] README updated with deployed addresses and live evidence; threat model/limitations sections already drafted here.
- [ ] 2–3 minute demo video recorded from the live app (script mapped in README; `npm run demo` gives the local timing).
- [ ] X post/thread from the operator account; HackQuest submission before 2027-01-15 23:59 UTC (target early submission by Jan 10 per scout plan).

---

## 8. Sources consulted

- Scout report: `/private/var/folders/wq/h65r98655tz83wp028101vlc0000gn/T/opencode/hackathon-skout/REPORT.md` (§3–§4: CipherBounty design, demo script, asset checklist).
- Zama docs: testnet apps & tokens (`addresses/testnet/apps`), foundry chains & RPC, native confidential token guidelines, SDK v3 configuration and encrypt/decrypt guides.
- `zama-ai/fhevm-hardhat-template` (cloned at commit `6243e61`, Hardhat 3 + FHEVM plugin).
- Verified `cUSDCMock` implementation source via Sourcify v2 (`0xc2200Ccdb8900A7678F0223528536332C2496795`, chain 97) and `@openzeppelin/confidential-contracts` v0.5.3 (`ERC7984`, `ERC7984Utils`, `ERC7984ReceiverMock`, wrapper sources).
- On-chain read-only checks against BSC testnet RPC listed in §6.

---

## 9. Live BSC testnet deployment + E2E evidence (2026-12-25)

- **CipherBounty:** `0xcD68922D229C2222ef872233FED7675F1cf593B3` on BNB Smart Chain testnet (chain 97), wired to
  canonical `cUSDCMock` `0xbD875FBC6048461f703691793049Da082CeF9e78`. Deployed via Ignition
  (`ignition/deployments/chain-97/deployed_addresses.json`); post-deploy reads: `token()` = cUSDCMock,
  `programCount()` = 0, `reportCount()` = 0 at deploy time. Owner funded with 0.1 tBNB via the official
  `@bnbchain_official_bot` Telegram faucet (ticket `b060b946-a6c2-497f-814e-7fc819fc3f94`); Triager/Researcher
  funded with 0.02 tBNB each from Owner.
- **Frontend:** `cipherbounty-ui` repo (Vite/React + viem + `@zama-fhe/sdk` 3.10.0), deployed to GitHub Pages.
- **Live rehearsal:** `cipherbounty-ui/scripts/rehearse-testnet.ts` (UI flow layer + SDK `node()` transport)
  passed end-to-end against the real token/relayer/KMS: owner decrypted reward table
  5,000/2,000/500/100; funding 8,000 + 1,500 cUSDC via mint→approve→wrap→`confidentialTransferAndCall`;
  HIGH report settled and decrypted by researcher as 2,000 cUSDC; Critical report on 1,500 escrow paid 1,500
  (capped, no revert); owner triage reverted `NotTriager`, double-settle reverted `ReportNotPending`;
  observer/owner/triager decryption of payout/escrow/reward handles denied by ACL; both programs closed and
  owner refund decrypted as 6,000 cUSDC. Full hashes are in the script output (`rehearse-testnet.log` in the UI
  repo working tree; key txs: create `0xf3739573…`, fund `0xc804222f…`, triage `0xc8b4cd43…`, cap triage
  `0xe10497ed…`, closes `0x2ebc85a0…` / `0xdf3255d7…`).
- **Remaining submission assets:** demo video, X post, HackQuest submission form (by 2027-01-15 23:59 UTC).
