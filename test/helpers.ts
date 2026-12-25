import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import type { NetworkConnection } from 'hardhat/types/network';
import { encodeAbiParameters, keccak256, toFunctionSelector, toHex, zeroHash, type Abi, type Hex } from 'viem';

export const REWARDS = { critical: 5000n, high: 2000n, medium: 500n, low: 100n } as const;

export type RewardTable = readonly [bigint, bigint, bigint, bigint];

export const DEFAULT_REWARDS: RewardTable = [REWARDS.critical, REWARDS.high, REWARDS.medium, REWARDS.low];

export const SEVERITY = { critical: 0, high: 1, medium: 2, low: 3 } as const;

export const SCOPE = 'acme-protocol/scope-v1';

export type Connection = NetworkConnection;
export type Wallet = Awaited<ReturnType<Connection['viem']['getWalletClients']>>[number];

export function reportHashOf(uri: string): Hex {
  return keccak256(toHex(uri));
}

/// commitment = keccak256(abi.encode(reportHash, salt)), reportHash = keccak256(uri bytes)
export function makeCommitment(uri: string, saltLabel: string): { reportHash: Hex; salt: Hex; commitment: Hex } {
  const reportHash = reportHashOf(uri);
  const salt = keccak256(toHex(saltLabel));
  const commitment = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [reportHash, salt]));
  return { reportHash, salt, commitment };
}

export function fundingData(programId: bigint): Hex {
  return encodeAbiParameters([{ type: 'uint256' }], [programId]);
}

export async function setupWorld(connection: Connection) {
  const { viem, fhevm } = connection;
  const [owner, triager, researcher, observer, outsider, auditor] = await viem.getWalletClients();
  const token = await viem.deployContract('MockConfidentialToken', ['Confidential USDC (Mock)', 'cUSDCMock']);
  const bounty = await viem.deployContract('CipherBounty', [token.address]);
  return { connection, viem, fhevm, token, bounty, owner, triager, researcher, observer, outsider, auditor };
}

export type World = Awaited<ReturnType<typeof setupWorld>>;

export interface CreateProgramOptions {
  triager?: Wallet;
  scope?: string;
  rewards?: RewardTable;
}

export async function createProgram(w: World, owner: Wallet, options: CreateProgramOptions = {}): Promise<bigint> {
  const triager = options.triager ?? w.triager;
  const rewards = options.rewards ?? DEFAULT_REWARDS;
  const scopeHash = keccak256(toHex(options.scope ?? SCOPE));

  // One input proof covers all four reward ciphertexts (same pattern as the Zama SDK's batched encrypted input).
  const enc = await w.fhevm.client.encryptValues({
    values: rewards.map((value) => ({ type: 'euint64', value })),
    contractAddress: w.bounty.address,
    userAddress: owner.account.address,
  });
  const [critical, high, medium, low] = enc.encryptedValues;

  await w.bounty.write.createProgram(
    [scopeHash, triager.account.address, critical, high, medium, low, enc.inputProof],
    { account: owner.account },
  );
  return w.bounty.read.programCount();
}

export async function mint(w: World, minter: Wallet, amount: bigint): Promise<Hex> {
  const enc = await w.fhevm.helpers.encryptUint64({
    value: amount,
    contractAddress: w.token.address,
    userAddress: minter.account.address,
  });
  return w.token.write.mint([minter.account.address, enc.externalEuint64, enc.inputProof], {
    account: minter.account,
  });
}

export async function fund(w: World, owner: Wallet, programId: bigint, amount: bigint): Promise<Hex> {
  const enc = await w.fhevm.helpers.encryptUint64({
    value: amount,
    contractAddress: w.token.address,
    userAddress: owner.account.address,
  });
  return w.token.write.confidentialTransferAndCall(
    [w.bounty.address, enc.externalEuint64, enc.inputProof, fundingData(programId)],
    { account: owner.account },
  );
}

/// Mints an encrypted amount to `owner` and funds `programId` with a second encrypted amount.
export async function mintAndFund(w: World, owner: Wallet, programId: bigint, amount: bigint): Promise<Hex> {
  await mint(w, owner, amount);
  return fund(w, owner, programId, amount);
}

export async function submitReport(w: World, researcher: Wallet, programId: bigint, commitment: Hex): Promise<bigint> {
  await w.bounty.write.submitReport([programId, commitment], { account: researcher.account });
  return w.bounty.read.reportCount();
}

export async function triage(w: World, triager: Wallet, reportId: bigint, severity: number): Promise<Hex> {
  const enc = await w.fhevm.helpers.encryptUint8({
    value: severity,
    contractAddress: w.bounty.address,
    userAddress: triager.account.address,
  });
  return w.bounty.write.triage([reportId, enc.externalEuint8, enc.inputProof], { account: triager.account });
}

export async function decryptUint64(w: World, handle: Hex, contractAddress: Hex, user: Wallet): Promise<bigint> {
  return w.fhevm.helpers.decryptUint64({
    euint64: handle,
    contractAddress,
    userAddress: user.account.address,
  });
}

export async function decryptedBalance(w: World, user: Wallet): Promise<bigint> {
  const handle = await w.token.read.confidentialBalanceOf([user.account.address]);
  // An account that never received tokens has no balance handle yet: its balance is zero.
  if (handle === zeroHash) return 0n;
  return decryptUint64(w, handle, w.token.address, user);
}

export function describeError(error: unknown): string {
  return inspect(error, { depth: 8, maxStringLength: 100_000 });
}

/// Asserts that `action` reverts with the named custom error. Matches the decoded error name when the client
/// provides it, and falls back to the error's 4-byte selector (e.g. under coverage instrumentation, where the
/// revert reason is not decoded into a name).
export async function expectRevert(action: Promise<unknown>, expected: string, selector?: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    const text = describeError(error).toLowerCase();
    const matchedName = text.includes(expected.toLowerCase());
    const matchedSelector = selector !== undefined && text.includes(selector.toLowerCase());
    assert.ok(
      matchedName || matchedSelector,
      `Expected revert ${expected}${selector ? ` (${selector})` : ''}, got:\n${describeError(error)}`,
    );
    return true;
  });
}

/// Same as {expectRevert}, resolving the custom-error selector from the CipherBounty ABI.
export async function expectBountyRevert(w: World, action: Promise<unknown>, errorName: string): Promise<void> {
  const abi = w.bounty.abi as Abi;
  let selector: string | undefined;
  for (const entry of abi) {
    if (entry.type === 'error' && entry.name === errorName) {
      selector = toFunctionSelector(`${entry.name}(${entry.inputs.map((input) => input.type).join(',')})`);
      break;
    }
  }
  await expectRevert(action, errorName, selector);
}

export async function expectDecryptDenied(action: Promise<unknown>, unauthorized: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    const text = describeError(error);
    assert.match(text, /not authorized to decrypt/i);
    assert.ok(text.toLowerCase().includes(unauthorized.toLowerCase()), `Unexpected decrypt error:\n${text}`);
    return true;
  });
}
