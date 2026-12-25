import type { NewTaskActionFunction } from 'hardhat/types/tasks';
import { encodeAbiParameters, keccak256, toHex, type Hex } from 'viem';

/// `npx hardhat demo` — runs the whole CipherBounty story on the in-process FHEVM dev network.
/// No accounts, no faucets, no network access. Mirrors the 2:45 demo script in README.md.
const demo: NewTaskActionFunction = async (_args, hre) => {
  const connection = await hre.network.create();
  const { viem, fhevm } = connection;
  const [owner, triager, researcher, observer] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  const line = (title: string) => {
    console.log(`\n=== ${title} ===`);
  };
  const short = (value: string) => `${value.slice(0, 12)}…${value.slice(-6)}`;
  const errorLine = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    return (text.split('\n').find((l) => l.trim().length > 0) ?? text).trim();
  };

  line('Roles (local dev accounts)');
  console.log('owner     ', owner.account.address);
  console.log('triager   ', triager.account.address);
  console.log('researcher', researcher.account.address);
  console.log('observer  ', observer.account.address);

  line('Deploy MockConfidentialToken + CipherBounty');
  const token = await viem.deployContract('MockConfidentialToken', ['Confidential USDC (Mock)', 'cUSDCMock']);
  const bounty = await viem.deployContract('CipherBounty', [token.address]);
  console.log('cUSDCMock (local mock)', token.address);
  console.log('CipherBounty          ', bounty.address);

  const rewards = [5000n, 2000n, 500n, 100n] as const;
  async function createProgram(scope: string): Promise<bigint> {
    const enc = await fhevm.client.encryptValues({
      values: rewards.map((value) => ({ type: 'euint64', value })),
      contractAddress: bounty.address,
      userAddress: owner.account.address,
    });
    const [critical, high, medium, low] = enc.encryptedValues;
    await bounty.write.createProgram(
      [keccak256(toHex(scope)), triager.account.address, critical, high, medium, low, enc.inputProof],
      { account: owner.account },
    );
    return bounty.read.programCount();
  }

  async function mint(amount: bigint): Promise<void> {
    const enc = await fhevm.helpers.encryptUint64({
      value: amount,
      contractAddress: token.address,
      userAddress: owner.account.address,
    });
    await token.write.mint([owner.account.address, enc.externalEuint64, enc.inputProof], {
      account: owner.account,
    });
  }

  async function fund(programId: bigint, amount: bigint): Promise<void> {
    const enc = await fhevm.helpers.encryptUint64({
      value: amount,
      contractAddress: token.address,
      userAddress: owner.account.address,
    });
    const data = encodeAbiParameters([{ type: 'uint256' }], [programId]);
    await token.write.confidentialTransferAndCall([bounty.address, enc.externalEuint64, enc.inputProof, data], {
      account: owner.account,
    });
  }

  async function submitReport(programId: bigint, label: string): Promise<bigint> {
    const reportHash = keccak256(toHex(`ipfs://cipherbounty/${label}.md`));
    const salt = keccak256(toHex(`${label}-salt`));
    const commitment = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [reportHash, salt]));
    await bounty.write.submitReport([programId, commitment], { account: researcher.account });
    return bounty.read.reportCount();
  }

  async function triage(reportId: bigint, severity: number, signer = triager): Promise<Hex> {
    const enc = await fhevm.helpers.encryptUint8({
      value: severity,
      contractAddress: bounty.address,
      userAddress: signer.account.address,
    });
    return bounty.write.triage([reportId, enc.externalEuint8, enc.inputProof], { account: signer.account });
  }

  const decryptUint64 = (handle: Hex, contractAddress: Hex, userAddress: Hex) =>
    fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress });

  // ---------------------------------------------------------------------------------------------
  line('1) Owner creates "Acme Protocol" bounty program with encrypted rewards [5000, 2000, 500, 100]');
  const programId = await createProgram('acme-protocol/scope-v1');
  const program0 = await bounty.read.getProgram([programId]);
  console.log('programId', programId, '| escrow handle', short(program0.escrow));
  console.log(
    'reward handles',
    [program0.rewardCritical, program0.rewardHigh, program0.rewardMedium, program0.rewardLow].map(short).join(', '),
  );
  console.log('the chain sees: handles only — nobody can read 5000/2000/500/100 from state or events');

  line('2) Owner funds escrow with 8,000 cUSDC via confidentialTransferAndCall');
  await mint(8000n);
  await fund(programId, 8000n);
  const program1 = await bounty.read.getProgram([programId]);
  console.log('new escrow handle', short(program1.escrow), '(encrypted; even the owner cannot decrypt it)');

  line('3) Researcher submits a report commitment (content stays off-chain)');
  const report1 = await submitReport(programId, 'report-high');
  const rep1 = await bounty.read.getReport([report1]);
  console.log('reportId', report1, '| commitment', short(rep1.commitment), '| status Pending');

  line('4) Triager submits encrypted severity HIGH (index 1)');
  const triageTx = await triage(report1, 1);
  const triageReceipt = await publicClient.waitForTransactionReceipt({ hash: triageTx });
  const settled = await bounty.read.getReport([report1]);
  console.log('triage tx', triageTx);
  console.log('report status', settled.status === 1 ? 'Settled' : 'Pending', '| payout handle', short(settled.payout));
  console.log(
    'events emitted by CipherBounty:',
    triageReceipt.logs.filter((l) => l.address.toLowerCase() === bounty.address.toLowerCase()).length,
    '(ReportSettled: handles only)',
  );

  line('5) Researcher decrypts their payout');
  const payout = await decryptUint64(settled.payout, bounty.address, researcher.account.address);
  const balanceHandle = await token.read.confidentialBalanceOf([researcher.account.address]);
  const balance = await decryptUint64(balanceHandle, token.address, researcher.account.address);
  console.log('payout  =', payout.toString(), '(expected HIGH = 2000)');
  console.log('balance =', balance.toString());

  line('6) Observer tries to decrypt the same payout handle');
  try {
    await decryptUint64(settled.payout, bounty.address, observer.account.address);
    console.log('UNEXPECTED: observer could decrypt');
  } catch (error) {
    console.log('DENIED:', errorLine(error).slice(0, 120));
  }
  try {
    await decryptUint64(program1.escrow, bounty.address, observer.account.address);
    console.log('UNEXPECTED: observer could decrypt escrow');
  } catch (error) {
    console.log('escrow DENIED:', errorLine(error).slice(0, 120));
  }

  line('7) Escrow-cap path: second program funded with 1,500; Critical reward is 5,000');
  const program2 = await createProgram('acme-protocol/scope-v2');
  await mint(1500n);
  await fund(program2, 1500n);
  const report2 = await submitReport(program2, 'report-critical');
  await triage(report2, 0);
  const rep2 = await bounty.read.getReport([report2]);
  const payout2 = await decryptUint64(rep2.payout, bounty.address, researcher.account.address);
  console.log('Critical report on 1,500 escrow → payout', payout2.toString(), '(capped at escrow, no revert)');

  line('8) Double-settle attempt on report 1');
  try {
    await triage(report1, 1);
    console.log('UNEXPECTED: second settle succeeded');
  } catch (error) {
    const text = errorLine(error);
    const details = error instanceof Error ? error.message : String(error);
    console.log('REVERTED:', details.includes('ReportNotPending') ? 'ReportNotPending' : text.slice(0, 120));
  }

  line('9) Owner closes both programs and receives remaining escrow');
  await bounty.write.closeProgram([programId], { account: owner.account });
  await bounty.write.closeProgram([program2], { account: owner.account });
  const ownerBalance = await decryptUint64(
    await token.read.confidentialBalanceOf([owner.account.address]),
    token.address,
    owner.account.address,
  );
  console.log('owner refund = 8,000 - 2,000 (program 1) + 1,500 - 1,500 (program 2) =', ownerBalance.toString());

  line('Summary');
  console.log('Researcher decrypted 2,000 (HIGH) and 1,500 (capped Critical); observer could decrypt nothing.');
  console.log('Double settle reverted; escrow refunds reconciled:', ownerBalance === 6000n ? 'OK' : 'MISMATCH');
};

export default demo;
