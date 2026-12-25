import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { keccak256, parseEventLogs, padHex, toHex, zeroHash, type Hex, type TransactionReceipt } from 'viem';

import {
  DEFAULT_REWARDS,
  REWARDS,
  SEVERITY,
  createProgram,
  decryptUint64,
  decryptedBalance,
  expectBountyRevert,
  expectDecryptDenied,
  expectRevert,
  fund,
  mintAndFund,
  fundingData,
  makeCommitment,
  mint,
  setupWorld,
  submitReport,
  triage,
  type World,
} from './helpers.js';

const connection = await network.create();

void describe('CipherBounty', async function () {
  const publicClient = await connection.viem.getPublicClient();

  async function receiptOf(hash: Hex): Promise<TransactionReceipt> {
    return publicClient.waitForTransactionReceipt({ hash });
  }

  /// Full happy path used by several tests: program with rewards [5000, 2000, 500, 100], escrow 8000,
  /// one report, triaged HIGH.
  async function settledHighScenario(w: World) {
    const programId = await createProgram(w, w.owner);
    await mintAndFund(w, w.owner, programId, 8000n);
    const { commitment } = makeCommitment('ipfs://cipherbounty/report-1.md', 'salt-1');
    const reportId = await submitReport(w, w.researcher, programId, commitment);
    const triageTx = await triage(w, w.triager, reportId, SEVERITY.high);
    return { programId, reportId, triageTx };
  }

  void it('happy path: HIGH report settles 2,000 cUSDC, researcher decrypts payout, observers cannot', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);

    const program0 = await w.bounty.read.getProgram([programId]);
    assert.equal(program0.owner.toLowerCase(), w.owner.account.address.toLowerCase());
    assert.equal(program0.triager.toLowerCase(), w.triager.account.address.toLowerCase());
    assert.equal(program0.paused, false);
    assert.equal(program0.closed, false);
    assert.equal(program0.reportCount, 0);
    assert.equal(program0.pendingCount, 0);
    assert.notEqual(program0.escrow, zeroHash);

    const fundTx = await mintAndFund(w, w.owner, programId, 8000n);
    const { commitment } = makeCommitment('ipfs://cipherbounty/report-1.md', 'salt-1');
    const reportId = await submitReport(w, w.researcher, programId, commitment);

    const pending = await w.bounty.read.getReport([reportId]);
    assert.equal(pending.status, 0, 'report should be Pending');
    assert.equal(pending.programId, programId);
    assert.equal(pending.researcher.toLowerCase(), w.researcher.account.address.toLowerCase());
    assert.equal(pending.commitment, commitment);
    assert.equal(pending.payout, zeroHash, 'pending report has no payout handle yet');
    assert.equal(pending.settledAt, 0n);

    const fundReceipt = await receiptOf(fundTx);
    const triageTx = await triage(w, w.triager, reportId, SEVERITY.high);
    const triageReceipt = await receiptOf(triageTx);

    const settled = await w.bounty.read.getReport([reportId]);
    assert.equal(settled.status, 1, 'report should be Settled');
    assert.notEqual(settled.payout, zeroHash);
    assert.ok(settled.settledAt > 0n);

    const after = await w.bounty.read.getProgram([programId]);
    assert.equal(after.pendingCount, 0);
    assert.equal(after.reportCount, 1);

    // Researcher decrypts the payout stored on the report and their own token balance.
    const payout = await decryptUint64(w, settled.payout, w.bounty.address, w.researcher);
    assert.equal(payout, REWARDS.high);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high);

    // Owner (the funder) can decrypt the reward table they supplied, but not the payout or the escrow.
    assert.equal(await decryptUint64(w, after.rewardCritical, w.bounty.address, w.owner), REWARDS.critical);
    assert.equal(await decryptUint64(w, after.rewardHigh, w.bounty.address, w.owner), REWARDS.high);
    assert.equal(await decryptUint64(w, after.rewardMedium, w.bounty.address, w.owner), REWARDS.medium);
    assert.equal(await decryptUint64(w, after.rewardLow, w.bounty.address, w.owner), REWARDS.low);
    await expectDecryptDenied(decryptUint64(w, settled.payout, w.bounty.address, w.owner), w.owner.account.address);
    await expectDecryptDenied(decryptUint64(w, after.escrow, w.bounty.address, w.owner), w.owner.account.address);

    // Triager knows the severity, but cannot decrypt the payout, reward table or escrow.
    await expectDecryptDenied(decryptUint64(w, settled.payout, w.bounty.address, w.triager), w.triager.account.address);
    await expectDecryptDenied(
      decryptUint64(w, after.rewardCritical, w.bounty.address, w.triager),
      w.triager.account.address,
    );
    await expectDecryptDenied(decryptUint64(w, after.escrow, w.bounty.address, w.triager), w.triager.account.address);

    // Observer cannot decrypt anything encrypted.
    await expectDecryptDenied(
      decryptUint64(w, settled.payout, w.bounty.address, w.observer),
      w.observer.account.address,
    );
    await expectDecryptDenied(decryptUint64(w, after.escrow, w.bounty.address, w.observer), w.observer.account.address);
    await expectDecryptDenied(
      decryptUint64(w, after.rewardCritical, w.bounty.address, w.observer),
      w.observer.account.address,
    );
    await expectDecryptDenied(
      decryptUint64(w, after.rewardLow, w.bounty.address, w.observer),
      w.observer.account.address,
    );

    // Even the researcher only sees the final payout handle, not the reward table or the remaining escrow.
    await expectDecryptDenied(
      decryptUint64(w, after.rewardHigh, w.bounty.address, w.researcher),
      w.researcher.account.address,
    );
    await expectDecryptDenied(
      decryptUint64(w, after.escrow, w.bounty.address, w.researcher),
      w.researcher.account.address,
    );

    // Events carry only handles and public metadata, never cleartext amounts.
    const pad = (value: bigint) => padHex(toHex(value), { size: 32 }).slice(2).toLowerCase();

    const createdLogs = await publicClient.getContractEvents({
      address: w.bounty.address,
      abi: w.bounty.abi,
      eventName: 'ProgramCreated',
      args: { programId },
      fromBlock: 0n,
    });
    const createdEvent = createdLogs[0];
    assert.ok(createdEvent, 'ProgramCreated event expected');
    const { owner: createdOwner, triager: createdTriager } = createdEvent.args;
    assert.ok(createdOwner && createdTriager, 'ProgramCreated owner/triager expected');
    assert.equal(createdOwner.toLowerCase(), w.owner.account.address.toLowerCase());
    assert.equal(createdTriager.toLowerCase(), w.triager.account.address.toLowerCase());
    assert.equal(createdEvent.args.rewardCritical, program0.rewardCritical);
    assert.equal(createdEvent.args.rewardHigh, program0.rewardHigh);
    assert.equal(createdEvent.args.rewardMedium, program0.rewardMedium);
    assert.equal(createdEvent.args.rewardLow, program0.rewardLow);
    assert.deepEqual(Object.keys(createdEvent.args).sort(), [
      'owner',
      'programId',
      'rewardCritical',
      'rewardHigh',
      'rewardLow',
      'rewardMedium',
      'scopeHash',
      'triager',
    ]);
    for (const reward of DEFAULT_REWARDS) {
      assert.notEqual(createdEvent.args.rewardCritical, `0x${pad(reward)}`);
      assert.notEqual(createdEvent.args.rewardLow, `0x${pad(reward)}`);
    }

    const [fundedEvent] = parseEventLogs({ abi: w.bounty.abi, eventName: 'ProgramFunded', logs: fundReceipt.logs });
    assert.ok(fundedEvent, 'ProgramFunded event expected');
    assert.equal(fundedEvent.args.programId, programId);
    assert.equal(fundedEvent.args.from.toLowerCase(), w.owner.account.address.toLowerCase());

    const [settledEvent] = parseEventLogs({ abi: w.bounty.abi, eventName: 'ReportSettled', logs: triageReceipt.logs });
    assert.ok(settledEvent, 'ReportSettled event expected');
    assert.equal(settledEvent.args.reportId, reportId);
    assert.equal(settledEvent.args.programId, programId);
    assert.equal(settledEvent.args.researcher.toLowerCase(), w.researcher.account.address.toLowerCase());
    assert.equal(settledEvent.args.payout, settled.payout);
    assert.deepEqual(Object.keys(settledEvent.args).sort(), ['payout', 'programId', 'reportId', 'researcher']);

    // No 32-byte word in CipherBounty/token logs equals a cleartext amount (2000 paid, 5000 reward, 8000 funded).
    // Only logs emitted by our two contracts are inspected: the local cleartext FHEVM mock emits its own
    // debug events from the coprocessor addresses, which do not exist on a real network.
    const appLogWords = (receipt: TransactionReceipt) =>
      receipt.logs
        .filter(
          (log) =>
            log.address.toLowerCase() === w.bounty.address.toLowerCase() ||
            log.address.toLowerCase() === w.token.address.toLowerCase(),
        )
        .map((log) => `${log.topics.join('')}${log.data.slice(2)}`.toLowerCase())
        .join('|');
    for (const secret of [REWARDS.high, REWARDS.critical, 8000n]) {
      assert.ok(!appLogWords(triageReceipt).includes(pad(secret)), 'triage logs must not contain cleartext amounts');
      assert.ok(!appLogWords(fundReceipt).includes(pad(secret)), 'funding logs must not contain cleartext amounts');
    }
    assert.equal(settledEvent.args.payout.length, 66, 'payout event field is a 32-byte ciphertext handle');

    // Token transfer event also only exposes a handle.
    const [tokenTransfer] = parseEventLogs({
      abi: w.token.abi,
      eventName: 'ConfidentialTransfer',
      logs: triageReceipt.logs,
    });
    assert.ok(tokenTransfer, 'ConfidentialTransfer event expected');
    assert.equal(tokenTransfer.args.from.toLowerCase(), w.bounty.address.toLowerCase());
    assert.equal(tokenTransfer.args.to.toLowerCase(), w.researcher.account.address.toLowerCase());
    assert.equal(tokenTransfer.args.amount, settled.payout);
  });

  void it('reward table: Critical/High/Medium/Low select correctly, out-of-range severity falls back to Low, close refunds remainder', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);
    await mintAndFund(w, w.owner, programId, 8000n);

    const cases: { severity: number; expected: bigint }[] = [
      { severity: SEVERITY.critical, expected: REWARDS.critical },
      { severity: SEVERITY.high, expected: REWARDS.high },
      { severity: SEVERITY.medium, expected: REWARDS.medium },
      { severity: SEVERITY.low, expected: REWARDS.low },
      { severity: 7, expected: REWARDS.low },
      { severity: 255, expected: REWARDS.low },
    ];

    let expectedBalance = 0n;
    for (const [index, testCase] of cases.entries()) {
      const { commitment } = makeCommitment(
        `ipfs://cipherbounty/report-matrix-${String(index)}.md`,
        `salt-${String(index)}`,
      );
      const reportId = await submitReport(w, w.researcher, programId, commitment);
      await triage(w, w.triager, reportId, testCase.severity);
      const report = await w.bounty.read.getReport([reportId]);
      assert.equal(report.status, 1);
      const payout = await decryptUint64(w, report.payout, w.bounty.address, w.researcher);
      assert.equal(payout, testCase.expected, `severity ${String(testCase.severity)} payout`);
      expectedBalance += testCase.expected;
      assert.equal(await decryptedBalance(w, w.researcher), expectedBalance);
    }

    // 8000 funded - (5000 + 2000 + 500 + 100 + 100 + 100) = 200 left.
    assert.equal(expectedBalance, 7800n);
    assert.equal(await decryptedBalance(w, w.owner), 0n);

    const programBefore = await w.bounty.read.getProgram([programId]);
    assert.equal(programBefore.pendingCount, 0);
    await w.bounty.write.closeProgram([programId], { account: w.owner.account });

    const programAfter = await w.bounty.read.getProgram([programId]);
    assert.equal(programAfter.closed, true);
    assert.equal(await decryptedBalance(w, w.owner), 200n);
    await expectDecryptDenied(
      w.token.read
        .confidentialBalanceOf([w.owner.account.address])
        .then((handle) => decryptUint64(w, handle, w.token.address, w.observer)),
      w.observer.account.address,
    );
  });

  void it('escrow cap: reward above escrow pays exactly the escrow, no revert', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);
    await mintAndFund(w, w.owner, programId, 1500n);

    const { commitment } = makeCommitment('ipfs://cipherbounty/critical-report.md', 'cap-salt');
    const reportId = await submitReport(w, w.researcher, programId, commitment);

    // Critical reward (5000) > escrow (1500): pays 1500, does not revert.
    await triage(w, w.triager, reportId, SEVERITY.critical);
    const report = await w.bounty.read.getReport([reportId]);
    assert.equal(report.status, 1);
    assert.equal(await decryptUint64(w, report.payout, w.bounty.address, w.researcher), 1500n);
    assert.equal(await decryptedBalance(w, w.researcher), 1500n);

    // Escrow is now exhausted: closing refunds zero.
    await w.bounty.write.closeProgram([programId], { account: w.owner.account });
    assert.equal(await decryptedBalance(w, w.owner), 0n);
  });

  void it('zero escrow: report still settles with zero payout and no revert', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);
    // Never funded.
    const { commitment } = makeCommitment('ipfs://cipherbounty/unfunded-report.md', 'zero-salt');
    const reportId = await submitReport(w, w.researcher, programId, commitment);

    await triage(w, w.triager, reportId, SEVERITY.critical);
    const report = await w.bounty.read.getReport([reportId]);
    assert.equal(report.status, 1);
    assert.equal(await decryptUint64(w, report.payout, w.bounty.address, w.researcher), 0n);
    assert.equal(await decryptedBalance(w, w.researcher), 0n);

    await w.bounty.write.closeProgram([programId], { account: w.owner.account });
    assert.equal(await decryptedBalance(w, w.owner), 0n);
  });

  void it('double settle reverts and never pays twice', async function () {
    const w = await setupWorld(connection);
    const { programId, reportId } = await settledHighScenario(w);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high);

    for (const severity of [SEVERITY.critical, SEVERITY.high, SEVERITY.low]) {
      await expectBountyRevert(w, triage(w, w.triager, reportId, severity), 'ReportNotPending');
    }

    const report = await w.bounty.read.getReport([reportId]);
    assert.equal(report.status, 1);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high, 'researcher was paid exactly once');
    const program = await w.bounty.read.getProgram([programId]);
    assert.equal(program.pendingCount, 0);
    assert.equal(program.reportCount, 1);
  });

  void it('only the program triager can submit a severity', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);
    await mintAndFund(w, w.owner, programId, 8000n);
    const { commitment } = makeCommitment('ipfs://cipherbounty/report-unauth.md', 'unauth-salt');
    const reportId = await submitReport(w, w.researcher, programId, commitment);

    for (const intruder of [w.owner, w.researcher, w.observer, w.outsider, w.auditor]) {
      await expectBountyRevert(w, triage(w, intruder, reportId, SEVERITY.critical), 'NotTriager');
    }

    // The report is still Pending, nothing was paid, and the real triager can settle it afterwards.
    const pending = await w.bounty.read.getReport([reportId]);
    assert.equal(pending.status, 0);
    assert.equal(pending.payout, zeroHash);
    assert.equal(await decryptedBalance(w, w.researcher), 0n);

    await triage(w, w.triager, reportId, SEVERITY.medium);
    const report = await w.bounty.read.getReport([reportId]);
    assert.equal(report.status, 1);
    assert.equal(await decryptUint64(w, report.payout, w.bounty.address, w.researcher), REWARDS.medium);
  });

  void it('only a program owner can fund their program; spoofed hooks and bad funding data revert', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);

    // Non-owner with tokens tries to fund someone else's program.
    await mint(w, w.outsider, 5000n);
    await expectBountyRevert(w, fund(w, w.outsider, programId, 5000n), 'NotProgramOwner');
    assert.equal(await decryptedBalance(w, w.outsider), 5000n, 'rejected funding must not move tokens');

    // Owner cannot fund with malformed data or a non-existent program.
    const enc = await w.fhevm.helpers.encryptUint64({
      value: 1n,
      contractAddress: w.token.address,
      userAddress: w.owner.account.address,
    });
    await expectBountyRevert(
      w,
      w.token.write.confidentialTransferAndCall([w.bounty.address, enc.externalEuint64, enc.inputProof, '0x1234'], {
        account: w.owner.account,
      }),
      'InvalidFundingData',
    );

    await mint(w, w.owner, 10n);
    const encUnknown = await w.fhevm.helpers.encryptUint64({
      value: 10n,
      contractAddress: w.token.address,
      userAddress: w.owner.account.address,
    });
    await expectBountyRevert(
      w,
      w.token.write.confidentialTransferAndCall(
        [w.bounty.address, encUnknown.externalEuint64, encUnknown.inputProof, fundingData(999n)],
        { account: w.owner.account },
      ),
      'ProgramNotFound',
    );

    // Calling the receiver hook directly (without going through the token) is rejected.
    await expectBountyRevert(
      w,
      w.bounty.write.onConfidentialTransferReceived(
        [w.owner.account.address, w.owner.account.address, zeroHash, fundingData(programId)],
        { account: w.outsider.account },
      ),
      'OnlyToken',
    );

    // Outsider can create and own their own program (per-program ownership, permissionless creation).
    const otherProgramId = await createProgram(w, w.outsider, { triager: w.auditor, scope: 'other-protocol/scope-v1' });
    assert.equal(otherProgramId, programId + 1n);
    const other = await w.bounty.read.getProgram([otherProgramId]);
    assert.equal(other.owner.toLowerCase(), w.outsider.account.address.toLowerCase());
    assert.equal(other.triager.toLowerCase(), w.auditor.account.address.toLowerCase());

    // The owner-funded program still works normally.
    await mintAndFund(w, w.owner, programId, 2500n);
    const { commitment } = makeCommitment('ipfs://cipherbounty/owner-funded.md', 'owner-salt');
    const reportId = await submitReport(w, w.researcher, programId, commitment);
    await triage(w, w.triager, reportId, SEVERITY.high);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high);
  });

  void it('owner-only administration: setTriager, setPaused, closeProgram', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);
    await mintAndFund(w, w.owner, programId, 8000n);
    const { commitment } = makeCommitment('ipfs://cipherbounty/admin-report.md', 'admin-salt');
    const reportId = await submitReport(w, w.researcher, programId, commitment);

    // Non-owner admin calls fail.
    for (const intruder of [w.outsider, w.triager, w.researcher]) {
      await expectBountyRevert(
        w,
        w.bounty.write.setTriager([programId, w.outsider.account.address], { account: intruder.account }),
        'NotProgramOwner',
      );
      await expectBountyRevert(
        w,
        w.bounty.write.setPaused([programId, true], { account: intruder.account }),
        'NotProgramOwner',
      );
      await expectBountyRevert(
        w,
        w.bounty.write.closeProgram([programId], { account: intruder.account }),
        'NotProgramOwner',
      );
    }

    // closeProgram refuses while a report is pending.
    await expectBountyRevert(
      w,
      w.bounty.write.closeProgram([programId], { account: w.owner.account }),
      'PendingReportsRemain',
    );
    assert.equal((await w.bounty.read.getProgram([programId])).closed, false);

    // Pause blocks new reports but not settlement of the pending one.
    await w.bounty.write.setPaused([programId, true], { account: w.owner.account });
    assert.equal((await w.bounty.read.getProgram([programId])).paused, true);
    await expectBountyRevert(
      w,
      w.bounty.write.submitReport([programId, makeCommitment('ipfs://paused.md', 'paused').commitment], {
        account: w.outsider.account,
      }),
      'ProgramIsPaused',
    );
    await triage(w, w.triager, reportId, SEVERITY.high);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high);

    // Unpause allows new reports again.
    await w.bounty.write.setPaused([programId, false], { account: w.owner.account });
    const secondCommitment = makeCommitment('ipfs://cipherbounty/after-unpause.md', 'unpause-salt').commitment;
    const secondReport = await submitReport(w, w.researcher, programId, secondCommitment);
    assert.equal(secondReport, reportId + 1n);

    // Rotate triager: old triager loses rights, new triager can settle the pending report.
    await expectBountyRevert(
      w,
      w.bounty.write.setTriager([programId, w.triager.account.address], { account: w.owner.account }),
      'SameTriager',
    );
    await expectBountyRevert(
      w,
      w.bounty.write.setTriager([programId, zeroAddress()], { account: w.owner.account }),
      'ZeroAddress',
    );
    await w.bounty.write.setTriager([programId, w.auditor.account.address], { account: w.owner.account });
    await expectBountyRevert(w, triage(w, w.triager, secondReport, SEVERITY.critical), 'NotTriager');
    await triage(w, w.auditor, secondReport, SEVERITY.low);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high + REWARDS.low);

    // Zero pending reports now: owner closes and receives 8000 - 2000 - 100 = 5900.
    await w.bounty.write.closeProgram([programId], { account: w.owner.account });
    assert.equal((await w.bounty.read.getProgram([programId])).closed, true);
    assert.equal(await decryptedBalance(w, w.owner), 5900n);

    // Closed program rejects every state-changing path.
    await expectBountyRevert(
      w,
      w.bounty.write.submitReport([programId, makeCommitment('ipfs://closed.md', 'closed').commitment], {
        account: w.researcher.account,
      }),
      'ProgramIsClosed',
    );
    await expectBountyRevert(w, fund(w, w.owner, programId, 1n), 'ProgramIsClosed');
    await expectBountyRevert(
      w,
      w.bounty.write.setPaused([programId, true], { account: w.owner.account }),
      'ProgramIsClosed',
    );
    await expectBountyRevert(
      w,
      w.bounty.write.setTriager([programId, w.outsider.account.address], { account: w.owner.account }),
      'ProgramIsClosed',
    );
    await expectBountyRevert(
      w,
      w.bounty.write.closeProgram([programId], { account: w.owner.account }),
      'ProgramIsClosed',
    );
  });

  void it('report commitments: validation, duplicates, and optional reveal/verify step', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);
    await mintAndFund(w, w.owner, programId, 8000n);

    await expectBountyRevert(
      w,
      w.bounty.write.submitReport([programId, zeroHash], { account: w.researcher.account }),
      'InvalidCommitment',
    );
    await expectBountyRevert(
      w,
      w.bounty.write.submitReport([999n, makeCommitment('ipfs://x', 'x').commitment], {
        account: w.researcher.account,
      }),
      'ProgramNotFound',
    );

    const { reportHash, salt, commitment } = makeCommitment('ipfs://cipherbounty/reveal-report.md', 'reveal-salt');
    const reportId = await submitReport(w, w.researcher, programId, commitment);

    // Same commitment cannot be submitted twice to the same program...
    await expectBountyRevert(
      w,
      w.bounty.write.submitReport([programId, commitment], { account: w.outsider.account }),
      'DuplicateCommitment',
    );
    assert.equal(await w.bounty.read.isCommitmentUsed([programId, commitment]), true);
    // ...but is fine on a different program.
    const otherProgramId = await createProgram(w, w.owner, { scope: 'acme-protocol/scope-v2' });
    const otherReportId = await submitReport(w, w.researcher, otherProgramId, commitment);
    assert.equal(otherReportId, reportId + 1n);

    // Reveal with the wrong report hash or wrong salt fails.
    await expectBountyRevert(
      w,
      w.bounty.write.revealReport([reportId, makeCommitment('ipfs://swapped.md', 'reveal-salt').reportHash, salt], {
        account: w.observer.account,
      }),
      'InvalidReveal',
    );
    await expectBountyRevert(
      w,
      w.bounty.write.revealReport([reportId, reportHash, makeCommitment('ipfs://x', 'wrong-salt').salt], {
        account: w.observer.account,
      }),
      'InvalidReveal',
    );
    await expectBountyRevert(
      w,
      w.bounty.write.revealReport([999n, reportHash, salt], { account: w.observer.account }),
      'ReportNotFound',
    );

    // Correct preimage reveals the report hash; a second reveal is rejected.
    await w.bounty.write.revealReport([reportId, reportHash, salt], { account: w.observer.account });
    const revealed = await w.bounty.read.getReport([reportId]);
    assert.equal(revealed.revealedReportHash, reportHash);
    await expectBountyRevert(
      w,
      w.bounty.write.revealReport([reportId, reportHash, salt], { account: w.observer.account }),
      'AlreadyRevealed',
    );

    // Reveal is optional and independent from settlement.
    await triage(w, w.triager, reportId, SEVERITY.high);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high);
    assert.equal((await w.bounty.read.getReport([otherReportId])).status, 0);
  });

  void it('programs have isolated encrypted escrows', async function () {
    const w = await setupWorld(connection);
    const fundedProgram = await createProgram(w, w.owner, { scope: 'scope/funded' });
    const unfundedProgram = await createProgram(w, w.owner, { scope: 'scope/unfunded' });
    await mintAndFund(w, w.owner, fundedProgram, 8000n);

    const reportA = await submitReport(w, w.researcher, fundedProgram, makeCommitment('ipfs://a', 'a').commitment);
    const reportB = await submitReport(w, w.researcher, unfundedProgram, makeCommitment('ipfs://b', 'b').commitment);

    // Report on the unfunded program settles at zero; it cannot touch the funded program's escrow.
    await triage(w, w.triager, reportB, SEVERITY.critical);
    assert.equal(
      await decryptUint64(w, (await w.bounty.read.getReport([reportB])).payout, w.bounty.address, w.researcher),
      0n,
    );
    assert.equal(await decryptedBalance(w, w.researcher), 0n);

    await triage(w, w.triager, reportA, SEVERITY.critical);
    assert.equal(
      await decryptUint64(w, (await w.bounty.read.getReport([reportA])).payout, w.bounty.address, w.researcher),
      REWARDS.critical,
    );
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.critical);
  });

  void it('invariant: across many reports total paid never exceeds funded and refund reconciles', async function () {
    const w = await setupWorld(connection);
    const programId = await createProgram(w, w.owner);
    const funded = 6000n;
    await mintAndFund(w, w.owner, programId, funded);

    // Payouts: critical 5000, critical capped to remaining 1000, then everything else 0.
    const severities = [0, 0, 1, 3, 2, 1, 0, 3];
    const expectedPayouts = [5000n, 1000n, 0n, 0n, 0n, 0n, 0n, 0n];
    let totalPaid = 0n;

    for (const [index, severity] of severities.entries()) {
      const reportId = await submitReport(
        w,
        w.researcher,
        programId,
        makeCommitment(`ipfs://cipherbounty/invariant-${String(index)}.md`, `inv-${String(index)}`).commitment,
      );
      await triage(w, w.triager, reportId, severity);
      const report = await w.bounty.read.getReport([reportId]);
      assert.equal(report.status, 1);
      const payout = await decryptUint64(w, report.payout, w.bounty.address, w.researcher);
      assert.equal(payout, expectedPayouts[index], `report ${String(index)} payout`);
      totalPaid += payout;
      assert.ok(totalPaid <= funded, 'total paid must never exceed funded escrow');
      assert.equal(await decryptedBalance(w, w.researcher), totalPaid);
      // A settled report can never be settled again.
      await expectBountyRevert(w, triage(w, w.triager, reportId, severity), 'ReportNotPending');
    }

    assert.equal(totalPaid, funded);
    const program = await w.bounty.read.getProgram([programId]);
    assert.equal(program.pendingCount, 0);
    assert.equal(program.reportCount, severities.length);

    await w.bounty.write.closeProgram([programId], { account: w.owner.account });
    assert.equal(await decryptedBalance(w, w.owner), funded - totalPaid);
  });

  void it('encrypted inputs are bound to the submitting account and contract', async function () {
    const w = await setupWorld(connection);
    // Input proof verification rejects a ciphertext that was encrypted for a different account:
    // the cleartext mock's InputVerifier reverts with InvalidSigner(address), selector 0xbf18af43.
    const INPUT_PROOF_REVERT = '0xbf18af43';

    // Ciphertexts encrypted for the outsider cannot be used by the owner to create a program.
    const stolen = await w.fhevm.client.encryptValues({
      values: DEFAULT_REWARDS.map((value) => ({ type: 'euint64', value })),
      contractAddress: w.bounty.address,
      userAddress: w.outsider.account.address,
    });
    const [c, h, m, l] = stolen.encryptedValues;
    await expectBountyRevert(
      w,
      w.bounty.write.createProgram(
        [keccak256(toHex('scope')), w.triager.account.address, c, h, m, l, stolen.inputProof],
        {
          account: w.owner.account,
        },
      ),
      INPUT_PROOF_REVERT,
    );
    assert.equal(await w.bounty.read.programCount(), 0n);

    // A severity ciphertext encrypted by the old triager cannot be replayed by the new triager.
    const programId = await createProgram(w, w.owner);
    await mintAndFund(w, w.owner, programId, 8000n);
    const reportId = await submitReport(
      w,
      w.researcher,
      programId,
      makeCommitment('ipfs://cipherbounty/replay.md', 'replay-salt').commitment,
    );
    const oldSeverity = await w.fhevm.helpers.encryptUint8({
      value: SEVERITY.critical,
      contractAddress: w.bounty.address,
      userAddress: w.triager.account.address,
    });
    await w.bounty.write.setTriager([programId, w.auditor.account.address], { account: w.owner.account });
    await expectBountyRevert(
      w,
      w.bounty.write.triage([reportId, oldSeverity.externalEuint8, oldSeverity.inputProof], {
        account: w.auditor.account,
      }),
      INPUT_PROOF_REVERT,
    );
    assert.equal((await w.bounty.read.getReport([reportId])).status, 0);
    assert.equal(await decryptedBalance(w, w.researcher), 0n);

    // The new triager's own encrypted input is accepted.
    await triage(w, w.auditor, reportId, SEVERITY.high);
    assert.equal(await decryptedBalance(w, w.researcher), REWARDS.high);
  });

  void it('rejects unknown programs/reports and zero addresses', async function () {
    const w = await setupWorld(connection);
    await expectBountyRevert(w, w.bounty.read.getProgram([1n]), 'ProgramNotFound');
    await expectBountyRevert(w, w.bounty.read.getReport([1n]), 'ReportNotFound');
    await expectBountyRevert(w, triage(w, w.triager, 1n, SEVERITY.high), 'ReportNotFound');
    await expectBountyRevert(
      w,
      w.bounty.write.setPaused([999n, true], { account: w.owner.account }),
      'ProgramNotFound',
    );
    await expectRevert(w.viem.deployContract('CipherBounty', [zeroAddress()]), 'ZeroAddress');

    const enc = await w.fhevm.client.encryptValues({
      values: DEFAULT_REWARDS.map((value) => ({ type: 'euint64', value })),
      contractAddress: w.bounty.address,
      userAddress: w.owner.account.address,
    });
    const [critical, high, medium, low] = enc.encryptedValues;
    await expectBountyRevert(
      w,
      w.bounty.write.createProgram(
        [keccak256(toHex('scope')), zeroAddress(), critical, high, medium, low, enc.inputProof],
        { account: w.owner.account },
      ),
      'ZeroAddress',
    );
    await expectBountyRevert(
      w,
      w.bounty.write.createProgram([zeroHash, w.triager.account.address, critical, high, medium, low, enc.inputProof], {
        account: w.owner.account,
      }),
      'InvalidScopeHash',
    );
    assert.equal(await w.bounty.read.programCount(), 0n);
  });
});

function zeroAddress(): `0x${string}` {
  return '0x0000000000000000000000000000000000000000';
}
