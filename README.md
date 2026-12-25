# CipherBounty

**Confidential bug-bounty escrow and triage payouts on BNB Chain, built with Zama FHEVM.**

Public proof that a bounty was funded and a report was settled — without revealing what the bug was worth.
Reward tables, severity verdicts, payouts and remaining escrow all stay encrypted on-chain; the contract
computes payouts homomorphically and only the researcher can decrypt their own payout.

> **Status (2026-12-25):** deployed to BNB Smart Chain testnet at
> [`0xcD68922D229C2222ef872233FED7675F1cf593B3`](https://testnet.bscscan.com/address/0xcD68922D229C2222ef872233FED7675F1cf593B3)
> and verified end-to-end live (encrypted program creation, confidential funding, HIGH settlement of
> 2,000 cUSDC, escrow-capped Critical settlement of 1,500 cUSDC, ACL-denied observer decryption, double-settle
> revert, and 6,000 cUSDC refund reconciliation). See [`REPORT.md`](./REPORT.md) §9 for the live evidence and
> transaction hashes. Frontend: [`cipherbounty-ui`](https://github.com/vedantdadhich21/cipherbounty-ui) ·
> live app: <https://vedantdadhich21.github.io/cipherbounty-ui/> · source verified on
> [Sourcify](https://sourcify.dev/server/repo-ui/97/0xcD68922D229C2222ef872233FED7675F1cf593B3).

---

## Why FHE is essential

A transparent escrow leaks the thing bug bounties are supposed to protect. A public payout reveals exploit
economics (a $5,000 payout on a Critical signals a live, valuable flaw), invites copycats, and exposes researcher
earnings. A custodian fixes privacy but reintroduces a trusted middleman.

CipherBounty enforces the escrow and payout rules on-chain while keeping the numbers encrypted end-to-end. The
payout is computed **inside FHE** — `select(severity, rewardTable)` then `min(reward, escrow)` — so the triager's
severity and the reward table never meet in cleartext anywhere, not even in a transaction simulation.

### What stays private

| Data                                                          | Public observer | Program owner                   | Triager     | Researcher    | Contract    |
| ------------------------------------------------------------- | --------------- | ------------------------------- | ----------- | ------------- | ----------- |
| Scope hash, program/owner/triager addresses, counts, status   | Yes             | Yes                             | Yes         | Yes           | Yes         |
| Report commitment `keccak256(abi.encode(reportHash, salt))`   | Yes             | Yes                             | Yes         | Yes           | Yes         |
| Report content / PoC (kept off-chain, only its hash revealed) | No              | Off-chain                       | Off-chain   | Yes           | No          |
| Reward table `[Critical, High, Medium, Low]`                  | No              | Yes (decrypt)                   | No          | No            | Can compute |
| Triager's severity choice                                     | No              | No\*                            | Yes (input) | No            | Can compute |
| Payout of a settled report                                    | No              | No                              | No          | Yes (decrypt) | Can compute |
| Remaining escrow while the program is open                    | No              | No                              | No          | No            | Can compute |
| Remaining escrow refunded on `closeProgram`                   | No              | Yes (via confidential transfer) | No          | No            | Can compute |

\* Unless the owner and triager are the same address (allowed for demos).

The only on-chain traces of value are ciphertext handles. `ProgramCreated` carries the four reward handles,
`ProgramFunded` the new escrow handle, `ReportSettled` the payout handle, `ProgramClosed` the refund handle. The
token's own `ConfidentialTransfer` event carries a handle too. No event, storage slot or getter contains a
severity, a cleartext amount or a cleartext escrow balance.

---

## Architecture

```
 Owner                    CipherBounty (BSC / FHEVM)                     cUSDCMock (ERC-7984)
   │  createProgram(scopeHash, triager, enc[C,H,M,L], proof) ──► reward table handles (euint64[4])
   │  cUSDC.confidentialTransferAndCall(bounty, encAmount, proof, abi.encode(pid))
   │        ──► onConfidentialTransferReceived(from=owner, amount, data) ──► escrow = escrow + amount
   │
 Researcher
   │  submitReport(pid, commitment = keccak256(abi.encode(reportHash, salt))) ──► Pending
   │  (optional) revealReport(reportId, reportHash, salt) ──► proves the report was not swapped
   │
 Triager
   │  triage(reportId, encSeverity, proof)
   │        reward  = select(severity, [C, H, M, L])
   │        payout  = min(reward, escrow)
   │        paid    = token.confidentialTransfer(researcher, payout)   ──► researcher balance += paid
   │        escrow  = escrow - paid
   │        report.status = Settled, report.payout = paid
   │
 Owner
   │  closeProgram(pid)  [only when pendingCount == 0] ──► escrow refunded confidentially to owner
```

### Contracts

| File                                                     | Role                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts/CipherBounty.sol`                             | Core logic: programs, encrypted reward tables and escrow, report commitments, triage + confidential settlement, owner admin, optional reveal, receiver hook for funding.                                                                                                         |
| `contracts/interfaces/IConfidentialToken.sol`            | Minimal ERC-7984 surface CipherBounty depends on (`confidentialTransfer` overloads, `confidentialTransferAndCall`, `confidentialBalanceOf`). Matches Zama's deployed `cUSDCMock` ABI.                                                                                            |
| `contracts/interfaces/IConfidentialTransferReceiver.sol` | ERC-7984 transfer-and-call receiver hook (`onConfidentialTransferReceived` returning `ebool`), as used by OpenZeppelin confidential-contracts 0.5.x / `cUSDCMock`.                                                                                                               |
| `contracts/mocks/MockConfidentialToken.sol`              | **Local/test only.** A small confidential ERC-7984 subset (encrypted balances, open mint, transfer + transferAndCall with receiver hook, `ebool` success check and refund path) that mirrors the semantics of the real `cUSDCMock` for escrow accounting. Never deploy publicly. |

`CipherBounty` inherits `ZamaMultiChainConfig`, so the same bytecode resolves the FHEVM coprocessor addresses for
the local Hardhat network (chain id 31337), BNB Smart Chain testnet (97) and BNB Smart Chain mainnet (56). The token
address is the only constructor argument.

### Program lifecycle

1. **`createProgram(scopeHash, triager, encCritical, encHigh, encMedium, encLow, inputProof)`** — any address may
   create a program and becomes its owner. The four `euint64` reward handles must be produced by one batched
   encrypted input bound to `(CipherBounty, msg.sender)`. The contract stores them with `FHE.allowThis` and also
   `FHE.allow`s them to the owner. Escrow is initialized to an encrypted zero that only the contract can use.
2. **Funding** — the owner calls `cUSDCMock.confidentialTransferAndCall(cipherBounty, encAmount, proof, abi.encode(programId))`.
   The token moves the encrypted amount to CipherBounty and calls `onConfidentialTransferReceived`. The hook checks
   `msg.sender == token`, `data.length == 32`, program exists, is open, and `from == program.owner`; then
   `escrow = FHE.add(escrow, amount)`. It returns an encrypted `true` (ACL-allowed to the contract and transiently to
   the token, as ERC-7984 requires). Any rejection reverts the whole transfer.
3. **`submitReport(programId, commitment)`** — anyone (the researcher) registers a report for a program that is
   open and not paused. `commitment = keccak256(abi.encode(keccak256(reportURI bytes), salt))`. The pair
   `(programId, commitment)` can only be used once. The report starts `Pending` with an uninitialized payout handle.
4. **`triage(reportId, encryptedSeverity, inputProof)`** — only the program's current triager, only once per
   report. `encryptedSeverity` is an encrypted `euint8` where `0=Critical, 1=High, 2=Medium, 3=Low`; any other
   value deterministically falls back to Low. Under FHE:
   `reward = select(severity, table)`, `payout = min(reward, escrow)`, then
   `transferred = token.confidentialTransfer(researcher, payout)`. The contract marks the report `Settled` before
   the token call, credits `escrow = escrow - transferred` (saturating via `FHE.select`, so it can never wrap), ACL-allows
   `transferred` to the researcher and stores it as the report's payout handle. There is **no revert path** for a
   small escrow or zero reward: shortfalls simply cap at escrow or pay zero. A second call reverts with
   `ReportNotPending`.
5. **`revealReport(reportId, reportHash, salt)`** (optional) — anyone holding the preimage can publish
   `reportHash`; the contract checks `keccak256(abi.encode(reportHash, salt)) == commitment`. Useful for proving
   the report content was not swapped after submission. Not required for settlement.
6. **Owner administration** — `setTriager(programId, newTriager)` (new triager can settle reports still pending),
   `setPaused(programId, bool)` (pausing blocks new reports, not settlement), `closeProgram(programId)` (only with
   zero pending reports; sends the remaining escrow to the owner via confidential transfer and permanently closes
   the program to funding and new reports).

### ACL model (who can decrypt what)

- **Reward table handles** — `FHE.allowThis` + `FHE.allow(handle, owner)`.
- **Escrow handle** — `FHE.allowThis` only. Not the owner, not the triager, not the researcher, never publicly
  decryptable while the program runs. It only reaches the owner through the confidential refund in `closeProgram`.
- **Payout handle (`transferred`)** — `FHE.allowThis` + `FHE.allow(transferred, researcher)` (the token also
  grants it to the researcher and the contract as `to`/`from`). Stored on the report as `payout`.
- **Severity** — encrypted input consumed inside the transaction; never stored, never emitted, never allowed.
- Encrypted inputs are verified by FHEVM against `(CipherBounty, msg.sender)`; a ciphertext encrypted by another
  account (or replayed after a triager rotation) is rejected by the input verifier.

### Token interop notes (real `cUSDCMock`, BSC testnet)

`CipherBounty` was written against the verified source of the deployed `cUSDCMock` implementation
(`0xc2200Ccdb8900A7678F0223528536332C2496795`, OpenZeppelin confidential-contracts 0.5.3 on `@fhevm/solidity` 0.13.0,
verified on Sourcify). Three ERC-7984 details matter and are implemented and tested locally:

1. A transfer-and-call receiver must return an `ebool` that is ACL-allowed to the receiver (`FHE.allowThis`) **and
   transiently allowed to the token** (`FHE.allowTransient(accepted, msg.sender)`), because the token uses it in its
   refund `select`. This mirrors OpenZeppelin's `ERC7984ReceiverMock`.
2. `confidentialTransfer(address, euint64)` returns the handle actually transferred, with ACL permission granted to
   `from` (CipherBounty) and `to` (researcher). CipherBounty checks `FHE.isAllowed(transferred, address(this))` and
   uses that handle — not the requested `payout` — to reduce escrow.
3. The token computes on the `amount` handle it receives, so the caller must grant it transient permission:
   `FHE.allowTransient(payout, address(token))` before `confidentialTransfer`. The same is done for the refund in
   `closeProgram`.

`MockConfidentialToken` reproduces all three semantics (and was what surfaced them in local testing), so a
BSC-testnet deployment against the real token should behave the same. That still needs to be confirmed live by the
operator.

### Trust assumptions and limitations (MVP)

- **Triager honesty.** The triager is trusted to grade reports honestly and to keep report contents off-chain. There
  is no on-chain appeal or challenge window in the MVP. The owner can rotate the triager, which also lets a new
  triager settle reports that were submitted earlier.
- **Owner honesty about the reward table.** The owner encrypts the reward table; the chain cannot verify that the
  ciphertexts match advertised amounts. Researchers must trust the owner's advertised terms (a future version can
  add auditor/attestor disclosure).
- **Owner powers.** The owner can pause new reports, rotate the triager, and close a program once nothing is
  pending. Closing refunds remaining escrow to the owner and reveals that remainder to them (and total paid by
  implication). The owner cannot change an existing program's reward table, move escrow while reports are pending,
  or claw back a settled payout.
- **Public metadata.** Addresses, program scope hashes, report counts, timestamps, statuses and commitments are
  public. Researchers wanting payout unlinkability should use fresh claim addresses; no address-privacy guarantee
  is made.
- **Stuck escrow.** If the triager never settles pending reports, the owner cannot close the program and escrow
  stays locked. This is deliberate (no owner rug on pending reports) but is a liveness dependency on the triager.
- **Token-level controls.** `cUSDCMock` is an upgradeable wrapper with owner-controlled pause/blocklist features;
  those are outside CipherBounty's trust model.
- **Out of scope for the MVP:** report content storage (IPFS/URI), arbitrator escalation, multi-triage quorum,
  partial payouts, duplicate-report detection beyond exact commitment reuse, delegated/auditor decryption,
  frontend, mainnet deployment.

---

## Repository layout

```
contracts/
  CipherBounty.sol                       core escrow + triage contract
  interfaces/IConfidentialToken.sol      ERC-7984 subset used by CipherBounty
  interfaces/IConfidentialTransferReceiver.sol
  mocks/MockConfidentialToken.sol        local-only confidential token mock
test/
  CipherBounty.ts                        13 node:test cases on the in-process FHEVM mock
  helpers.ts                             typed test helpers (encrypt, fund, decrypt, revert/ACL assertions)
tasks/
  index.ts, actions/demo.ts              `npx hardhat demo`: full flow on the in-process FHEVM network
ignition/modules/
  CipherBounty.ts                        local deploy: MockConfidentialToken + CipherBounty
  CipherBountyTestnet.ts                 BSC testnet deploy: CipherBounty wired to canonical cUSDCMock
hardhat.config.ts                        Hardhat 3 + FHEVM plugin + bscTestnet network
```

## Quickstart

Requirements: Node.js >= 22.23.4 (tested on 22.22.2, only an engine warning), npm >= 10.

```bash
npm ci
npm run compile     # solc 0.8.27 via Hardhat 3
npm test            # 13 tests on the in-process FHEVM mock
npm run demo        # scripted end-to-end story with printed handles and decrypted values
npm run test:coverage
npm run lint        # eslint + prettier
```

No network, accounts, faucets or API keys are needed for any of the above.

### Local node

```bash
npm run chain                         # terminal 1: Hardhat node with the FHEVM dev stack
npm run deploy:localhost              # terminal 2: Ignition deploys mock token + CipherBounty
```

### Test coverage (last run)

```
contracts/CipherBounty.sol                 Line 99.28%   Statement 99.35%   (uncovered: defensive TransferNotAccounted revert)
contracts/mocks/MockConfidentialToken.sol  Line 78.26%   Statement 78.57%
Total                                      Line 92.27%   Statement 92.02%
```

### Test matrix

| Test                                                           | Proves                                                                                                                                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| happy path: HIGH report settles 2,000 cUSDC…                   | create → fund 8,000 → submit → triage HIGH → Settled; researcher decrypts payout (2,000) and balance; owner decrypts reward table only; owner/triager/observer/researcher cannot decrypt what they should not; events/secrecy checks. |
| reward table: Critical/High/Medium/Low select correctly…       | All four tiers, out-of-range severities (7, 255) fall back to Low, 6 sequential payouts reconcile (7,800 paid, 200 refunded on close).                                                                                                |
| escrow cap: reward above escrow pays exactly the escrow…       | 1,500 escrow vs 5,000 Critical → pays 1,500, no revert; closing refunds 0.                                                                                                                                                            |
| zero escrow: report still settles with zero payout…            | Unfunded program settles at 0 with no revert.                                                                                                                                                                                         |
| double settle reverts and never pays twice                     | Second/third triage reverts `ReportNotPending`; researcher paid exactly once.                                                                                                                                                         |
| only the program triager can submit a severity                 | Owner, researcher, observer, outsider, auditor all revert `NotTriager`; report stays Pending; real triager can still settle.                                                                                                          |
| only a program owner can fund their program…                   | Non-owner funding reverts `NotProgramOwner` with balances unchanged; malformed data / unknown program / direct hook call revert; outsider can create their own program.                                                               |
| owner-only administration: setTriager, setPaused, closeProgram | Non-owner admin calls revert; pause blocks new reports but not settlement; triager rotation moves rights; close only with zero pending; closed blocks everything; refund = 5,900.                                                     |
| report commitments: validation, duplicates, reveal/verify      | Zero/unknown/duplicate commitments rejected; wrong preimage reverts `InvalidReveal`; correct reveal stores `revealedReportHash`; second reveal reverts; reveal optional.                                                              |
| programs have isolated encrypted escrows                       | A critical report on an unfunded program pays 0 and does not touch another program's 8,000 escrow.                                                                                                                                    |
| invariant: across many reports…                                | 8 reports with mixed severities: payouts 5000, 1000, 0…, total paid never exceeds funded, every re-settle reverts, refund reconciles to funded − paid.                                                                                |
| encrypted inputs are bound to the submitting account…          | Ciphertexts encrypted for another account are rejected by the input verifier (create and triage replay after rotation); new triager's own ciphertext works.                                                                           |
| rejects unknown programs/reports and zero addresses            | View/triage on unknown ids revert `ProgramNotFound`/`ReportNotFound`; zero triager, zero scope hash and zero token constructor argument revert.                                                                                       |

---

## The 2:45 demo, mapped to functions

The full script is in [`REPORT.md`](./REPORT.md); this is the contract-level map. Run `npm run demo` to see the same
flow execute locally with printed handles and decrypted values.

| Time      | Demo beat                                                                                                         | Functions / calls                                                                                                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0:00–0:20 | Settled payout on a block explorer: a transaction with only a ciphertext handle and "Settled".                    | `getReport(id)` → `status = 1`, `payout = 0x…` (handle); `ReportSettled` / `ConfidentialTransfer` logs contain handles only.                                                                                              |
| 0:20–0:45 | Owner creates "Acme Protocol" with encrypted rewards 5,000 / 2,000 / 500 / 100 and funds escrow.                  | `createProgram(scopeHash, triager, encC, encH, encM, encL, proof)` → `ProgramCreated`; `cUSDC.confidentialTransferAndCall(bounty, encAmount, proof, abi.encode(1))` → `onConfidentialTransferReceived` → `ProgramFunded`. |
| 0:45–1:15 | Researcher submits a report hash; triager submits encrypted severity HIGH; settlement lands.                      | `submitReport(1, commitment)` → `ReportSubmitted`; `triage(1, encSeverity=1, proof)` → `select` + `min` + `confidentialTransfer` → `ReportSettled`.                                                                       |
| 1:15–1:40 | Researcher clicks Decrypt: 2,000 cUSDC. Observer tab shows Settled + handles only.                                | Researcher: `sdk.decryption.decryptValues([{ encryptedValue: report.payout, contractAddress: bounty }])` = 2,000; observer decrypt fails with ACL error; `getProgram(1).escrow` stays an opaque handle.                   |
| 1:40–2:05 | Second program with 1,500 escrow gets a Critical report (5,000 reward): payout is capped at 1,500.                | `createProgram` → fund 1,500 → `submitReport` → `triage(report, encSeverity=0, proof)` → `FHE.min` → 1,500, no revert.                                                                                                    |
| 2:05–2:25 | Test output: double settle, unauthorized triage, ACL denial, escrow cap.                                          | `npm test`: `ReportNotPending`, `NotTriager`, `not authorized to decrypt`, "pays exactly the escrow, no revert".                                                                                                          |
| 2:25–2:45 | Architecture + roadmap: FHE removes the custodian; next are arbitrator escalation, selective disclosure, mainnet. | `closeProgram` refunds remainder; README threat model + roadmap.                                                                                                                                                          |

### Frontend wiring notes (for the frontend task)

- Use Zama SDK v3 (`@zama-fhe/sdk`, docs.zama.org/protocol/sdk) with the `bscTestnet` chain preset and the `web()`
  relayer. The shared testnet relayer needs no API key. Contract calls can use viem.
- Encrypt with `sdk.encrypt({ values, contractAddress, userAddress })`:
  - `createProgram`: four `euint64` values in one call, `contractAddress = CipherBounty`, `userAddress = owner`.
  - `triage`: one `euint8` value, `contractAddress = CipherBounty`, `userAddress = triager`.
  - Funding: one `euint64` value, **`contractAddress = cUSDCMock`** (the token verifies this proof), `userAddress = owner`;
    then call `cUSDCMock.confidentialTransferAndCall(cipherBounty, amountHandle, proof, encodeAbiParameters([{type:'uint256'}],[programId]))`.
- Decrypt with `sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress }])` where `contractAddress`
  is the contract that stored the handle (`CipherBounty` for reward table / payout, `cUSDCMock` for balances).
  The connected wallet must be the ACL-allowed account (owner for reward table, researcher for payout/balance). The
  wallet will be asked for an EIP-712 decryption permit.
- **Decimals:** the contract treats amounts as raw `euint64` base units. `cUSDCMock` has 6 decimals, so encrypt
  `displayAmount * 1_000_000n` (e.g. 2,000 cUSDC = `2_000_000_000n`). The local tests and `npm run demo` use small
  unscaled numbers (5000, 2000, 500, 100) for readability; the UI must scale. `uint64` headroom is about 18.4e12
  whole cUSDC.
- Severity indices: `0 = Critical, 1 = High, 2 = Medium, 3 = Low`; `ReportStatus`: `0 = Pending, 1 = Settled`.
- Report commitment in the browser: `reportHash = keccak256(toHex(reportUri))`, `salt = random bytes32`,
  `commitment = keccak256(encodeAbiParameters([{type:'bytes32'},{type:'bytes32'}], [reportHash, salt]))`; keep
  `reportUri` + `salt` off-chain (the salt is needed for the optional `revealReport`).

## BSC testnet reference

| Item                    | Value                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Chain id                | 97                                                                                                                                      |
| Public RPC (default)    | `https://data-seed-prebsc-1-s1.binance.org:8545`                                                                                        |
| Zama testnet relayer    | `https://relayer.testnet.zama.org`                                                                                                      |
| `cUSDCMock` (escrow)    | `0xbD875FBC6048461f703691793049Da082CeF9e78` (docs + verified on Sourcify; implementation `0xc2200Ccdb8900A7678F0223528536332C2496795`) |
| `USDCMock` (underlying) | `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC` (6 decimals, open `mint(address,uint256)`)                                                 |
| Wrappers Registry       | `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43`                                                                                            |

Deployment, faucet funding and frontend steps are in [`REPORT.md`](./REPORT.md). In short:

```bash
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY
npm run deploy:bscTestnet
```

## Credits

Started from [`zama-ai/fhevm-hardhat-template`](https://github.com/zama-ai/fhevm-hardhat-template) (Hardhat 3 +
`@fhevm/hardhat-plugin-v3`). ERC-7984 receiver-hook semantics follow OpenZeppelin confidential-contracts 0.5.x as
deployed in Zama's `cUSDCMock`. FHEVM contract addresses come from `ZamaMultiChainConfig` in `@fhevm/solidity`.
Licensed under MIT (see `LICENSE`).
