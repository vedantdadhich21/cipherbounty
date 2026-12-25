// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint64, externalEuint8, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

import {IConfidentialToken} from "./interfaces/IConfidentialToken.sol";
import {IConfidentialTransferReceiver} from "./interfaces/IConfidentialTransferReceiver.sol";

/// @title CipherBounty
/// @notice Confidential bug-bounty escrow and triage payouts on BNB Smart Chain using Zama FHEVM.
/// @dev Everything sensitive is stored as ciphertext handles (`euint64` / `euint8`):
///        - the program's reward table [Critical, High, Medium, Low];
///        - the program's remaining escrow;
///        - each triager's severity choice (only ever passed in as an encrypted input);
///        - each settled report's payout.
///      Payouts are computed entirely under FHE: `select(severity, rewardTable)` then `min(reward, escrow)`.
///      The public chain learns that a program exists, who owns/triages it, the report commitment, and that a
///      report was settled. It never learns the reward table, the severity, the payout or the remaining escrow.
///
///      ACL design:
///        - reward table handles: contract + program owner (owner supplied them);
///        - escrow handle: contract only (nobody else, not even the owner, can decrypt it while the program runs);
///        - settled payout handle: contract + the report's researcher only;
///        - a `report.payout` handle is uninitialized (bytes32(0)) until the report is settled.
///
///      Roles are per program: anyone can create a program and becomes its owner; the owner names a triager at
///      creation (and may rotate it); any address can submit a report commitment as a researcher.
contract CipherBounty is ZamaMultiChainConfig, IConfidentialTransferReceiver {
    // -------------------------------------------------------------------------
    // Types & storage
    // -------------------------------------------------------------------------

    /// @notice Severity indices used by the encrypted reward table and the triager's encrypted input.
    enum Severity {
        Critical, // 0 -> rewardCritical
        High, // 1 -> rewardHigh
        Medium, // 2 -> rewardMedium
        Low // 3 -> rewardLow (also the fallback for any out-of-range encrypted index)
    }

    enum ReportStatus {
        Pending,
        Settled
    }

    struct Program {
        address owner;
        address triager;
        bytes32 scopeHash;
        uint64 createdAt;
        uint32 reportCount;
        uint32 pendingCount;
        bool paused;
        bool closed;
        euint64 escrow;
        euint64 rewardCritical;
        euint64 rewardHigh;
        euint64 rewardMedium;
        euint64 rewardLow;
    }

    struct Report {
        uint256 programId;
        address researcher;
        bytes32 commitment;
        bytes32 revealedReportHash;
        uint64 submittedAt;
        uint64 settledAt;
        ReportStatus status;
        euint64 payout;
    }

    /// @notice The confidential escrow token (cUSDCMock on BSC testnet, MockConfidentialToken in local tests).
    IConfidentialToken public immutable token;

    /// @notice Number of programs created so far; program ids are 1..programCount.
    uint256 public programCount;

    /// @notice Number of reports submitted so far; report ids are 1..reportCount.
    uint256 public reportCount;

    mapping(uint256 programId => Program) private _programs;
    mapping(uint256 reportId => Report) private _reports;
    mapping(uint256 programId => mapping(bytes32 commitment => bool)) private _commitmentUsed;

    // -------------------------------------------------------------------------
    // Events: ciphertext handles only, never cleartext amounts or severity
    // -------------------------------------------------------------------------

    event ProgramCreated(
        uint256 indexed programId,
        address indexed owner,
        address indexed triager,
        bytes32 scopeHash,
        euint64 rewardCritical,
        euint64 rewardHigh,
        euint64 rewardMedium,
        euint64 rewardLow
    );
    event ProgramFunded(uint256 indexed programId, address indexed from, euint64 newEscrow);
    event TriagerUpdated(uint256 indexed programId, address indexed oldTriager, address indexed newTriager);
    event ProgramPausedSet(uint256 indexed programId, bool paused);
    event ProgramClosed(uint256 indexed programId, address indexed owner, euint64 refund);
    event ReportSubmitted(
        uint256 indexed programId,
        uint256 indexed reportId,
        address indexed researcher,
        bytes32 commitment
    );
    event ReportRevealed(uint256 indexed reportId, bytes32 reportHash);
    event ReportSettled(
        uint256 indexed reportId,
        uint256 indexed programId,
        address indexed researcher,
        euint64 payout
    );

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------

    error ZeroAddress();
    error InvalidScopeHash();
    error InvalidCommitment();
    error InvalidFundingData();
    error OnlyToken();
    error ProgramNotFound(uint256 programId);
    error ProgramIsClosed(uint256 programId);
    error ProgramIsPaused(uint256 programId);
    error NotProgramOwner(uint256 programId, address caller);
    error SameTriager(uint256 programId);
    error ReportNotFound(uint256 reportId);
    error ReportNotPending(uint256 reportId);
    error NotTriager(uint256 reportId, address caller);
    error DuplicateCommitment(uint256 programId, bytes32 commitment);
    error InvalidReveal(uint256 reportId);
    error AlreadyRevealed(uint256 reportId);
    error PendingReportsRemain(uint256 programId, uint32 pendingCount);
    error TransferNotAccounted(uint256 reportId);

    modifier onlyProgramOwner(uint256 programId) {
        Program storage p = _programs[programId];
        if (p.owner == address(0)) revert ProgramNotFound(programId);
        if (msg.sender != p.owner) revert NotProgramOwner(programId, msg.sender);
        _;
    }

    constructor(IConfidentialToken token_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
    }

    // -------------------------------------------------------------------------
    // Program lifecycle (owner)
    // -------------------------------------------------------------------------

    /// @notice Creates a bounty program with an encrypted reward table and zero escrow.
    /// @dev All four reward handles must be encrypted for this contract and `msg.sender` under ONE input proof.
    /// @param scopeHash Public hash of the program's scope document (metadata only).
    /// @param triager Address allowed to submit encrypted severity verdicts for this program.
    function createProgram(
        bytes32 scopeHash,
        address triager,
        externalEuint64 encryptedCritical,
        externalEuint64 encryptedHigh,
        externalEuint64 encryptedMedium,
        externalEuint64 encryptedLow,
        bytes calldata inputProof
    ) external returns (uint256 programId) {
        if (triager == address(0)) revert ZeroAddress();
        if (scopeHash == bytes32(0)) revert InvalidScopeHash();

        programId = ++programCount;
        Program storage p = _programs[programId];
        p.owner = msg.sender;
        p.triager = triager;
        p.scopeHash = scopeHash;
        p.createdAt = uint64(block.timestamp);
        p.rewardCritical = FHE.fromExternal(encryptedCritical, inputProof);
        p.rewardHigh = FHE.fromExternal(encryptedHigh, inputProof);
        p.rewardMedium = FHE.fromExternal(encryptedMedium, inputProof);
        p.rewardLow = FHE.fromExternal(encryptedLow, inputProof);

        // Contract keeps the reward handles for future FHE select(); only the owner may also decrypt them.
        FHE.allowThis(p.rewardCritical);
        FHE.allowThis(p.rewardHigh);
        FHE.allowThis(p.rewardMedium);
        FHE.allowThis(p.rewardLow);
        FHE.allow(p.rewardCritical, msg.sender);
        FHE.allow(p.rewardHigh, msg.sender);
        FHE.allow(p.rewardMedium, msg.sender);
        FHE.allow(p.rewardLow, msg.sender);

        // Escrow starts as an initialized trivial encryption of zero, known only to the contract.
        euint64 zero = FHE.asEuint64(0);
        FHE.allowThis(zero);
        p.escrow = zero;

        emit ProgramCreated(
            programId,
            msg.sender,
            triager,
            scopeHash,
            p.rewardCritical,
            p.rewardHigh,
            p.rewardMedium,
            p.rewardLow
        );
    }

    /// @notice Rotates the triager allowed to settle pending reports of a program.
    function setTriager(uint256 programId, address newTriager) external onlyProgramOwner(programId) {
        Program storage p = _programs[programId];
        if (p.closed) revert ProgramIsClosed(programId);
        if (newTriager == address(0)) revert ZeroAddress();
        if (newTriager == p.triager) revert SameTriager(programId);
        address oldTriager = p.triager;
        p.triager = newTriager;
        emit TriagerUpdated(programId, oldTriager, newTriager);
    }

    /// @notice Pauses or unpauses new report submissions. Pausing never blocks settlement of pending reports.
    function setPaused(uint256 programId, bool paused_) external onlyProgramOwner(programId) {
        Program storage p = _programs[programId];
        if (p.closed) revert ProgramIsClosed(programId);
        p.paused = paused_;
        emit ProgramPausedSet(programId, paused_);
    }

    /// @notice Closes a program once no reports are pending and returns the remaining encrypted escrow to its owner.
    /// @dev Closing is the only way escrow leaves the contract other than a triage payout. The refund is a
    ///      confidential transfer, so the owner learns the remaining amount (and therefore total paid) only by
    ///      choosing to close; observers still see ciphertext handles only.
    function closeProgram(uint256 programId) external onlyProgramOwner(programId) {
        Program storage p = _programs[programId];
        if (p.closed) revert ProgramIsClosed(programId);
        if (p.pendingCount != 0) revert PendingReportsRemain(programId, p.pendingCount);

        euint64 refund = p.escrow;
        FHE.allowThis(refund);

        euint64 zero = FHE.asEuint64(0);
        FHE.allowThis(zero);
        p.escrow = zero;
        p.closed = true;

        // Transient ACL allowance lets the token compute on the refund handle during this transaction.
        FHE.allowTransient(refund, address(token));
        token.confidentialTransfer(p.owner, refund);
        emit ProgramClosed(programId, p.owner, refund);
    }

    // -------------------------------------------------------------------------
    // Funding (confidentialTransferAndCall receiver hook)
    // -------------------------------------------------------------------------

    /// @notice Credits a program's encrypted escrow when its owner funds it through `confidentialTransferAndCall`.
    /// @dev Call flow: owner calls `token.confidentialTransferAndCall(cipherBounty, encryptedAmount, proof,
    ///      abi.encode(programId))`. The token transfers first, then invokes this hook with `amount` (the handle
    ///      credited to this contract, already ACL-allowed to this contract). We add it to the program escrow and
    ///      return an encrypted `true` so the token keeps the transfer. Rejections revert, undoing the transfer.
    function onConfidentialTransferReceived(
        address, /* operator */
        address from,
        euint64 amount,
        bytes calldata data
    ) external override returns (ebool) {
        if (msg.sender != address(token)) revert OnlyToken();
        if (data.length != 32) revert InvalidFundingData();

        uint256 programId = abi.decode(data, (uint256));
        Program storage p = _programs[programId];
        if (p.owner == address(0)) revert ProgramNotFound(programId);
        if (p.closed) revert ProgramIsClosed(programId);
        if (from != p.owner) revert NotProgramOwner(programId, from);

        euint64 newEscrow = FHE.add(p.escrow, amount);
        FHE.allowThis(newEscrow);
        p.escrow = newEscrow;

        ebool accepted = FHE.asEbool(true);
        FHE.allowThis(accepted);
        // The token consumes our return value right after this hook (refund select), so it needs (transient)
        // access to it. Same pattern as OpenZeppelin's ERC7984ReceiverMock.
        FHE.allowTransient(accepted, msg.sender);

        emit ProgramFunded(programId, from, newEscrow);
        return accepted;
    }

    // -------------------------------------------------------------------------
    // Reports (researcher)
    // -------------------------------------------------------------------------

    /// @notice Submits a report commitment. The report content stays off-chain; only `commitment` is public.
    /// @param commitment keccak256(abi.encode(reportHash, salt)), where reportHash = keccak256(reportURI bytes).
    function submitReport(uint256 programId, bytes32 commitment) external returns (uint256 reportId) {
        Program storage p = _programs[programId];
        if (p.owner == address(0)) revert ProgramNotFound(programId);
        if (p.closed) revert ProgramIsClosed(programId);
        if (p.paused) revert ProgramIsPaused(programId);
        if (commitment == bytes32(0)) revert InvalidCommitment();
        if (_commitmentUsed[programId][commitment]) revert DuplicateCommitment(programId, commitment);

        _commitmentUsed[programId][commitment] = true;
        reportId = ++reportCount;

        Report storage r = _reports[reportId];
        r.programId = programId;
        r.researcher = msg.sender;
        r.commitment = commitment;
        r.submittedAt = uint64(block.timestamp);
        r.status = ReportStatus.Pending;

        p.reportCount += 1;
        p.pendingCount += 1;

        emit ReportSubmitted(programId, reportId, msg.sender, commitment);
    }

    /// @notice Optionally reveals the preimage of a report commitment (reportHash, salt) to prove the report
    ///         content was not swapped after submission. Can be called by anyone holding the preimage.
    /// @dev Revealing makes `reportHash` (a hash of the report URI, not the report itself) public. It is never
    ///      required for settlement. A wrong reportHash/salt pair reverts with {InvalidReveal}.
    function revealReport(uint256 reportId, bytes32 reportHash, bytes32 salt) external {
        Report storage r = _reports[reportId];
        if (r.researcher == address(0)) revert ReportNotFound(reportId);
        if (r.revealedReportHash != bytes32(0)) revert AlreadyRevealed(reportId);
        if (keccak256(abi.encode(reportHash, salt)) != r.commitment) revert InvalidReveal(reportId);

        r.revealedReportHash = reportHash;
        emit ReportRevealed(reportId, reportHash);
    }

    // -------------------------------------------------------------------------
    // Triage & confidential settlement (triager)
    // -------------------------------------------------------------------------

    /// @notice Settles a pending report using an encrypted severity index: 0=Critical, 1=High, 2=Medium, 3=Low.
    /// @dev Under FHE:
    ///        reward  = select(severity, [rewardCritical, rewardHigh, rewardMedium, rewardLow])
    ///        payout  = min(reward, escrow)
    ///        paid    = token.confidentialTransfer(researcher, payout)
    ///        escrow  = escrow - paid
    ///      The payout is capped at escrow without reverting when escrow is low (no plaintext revert oracle), and
    ///      the escrow is reduced by the handle the token actually reports as transferred. Only the triager of
    ///      the report's program can call this, and only once per report. Out-of-range severity indices resolve
    ///      to Low; the index itself is never revealed on-chain.
    function triage(uint256 reportId, externalEuint8 encryptedSeverity, bytes calldata inputProof) external {
        Report storage r = _reports[reportId];
        if (r.researcher == address(0)) revert ReportNotFound(reportId);
        if (r.status != ReportStatus.Pending) revert ReportNotPending(reportId);

        Program storage p = _programs[r.programId];
        if (msg.sender != p.triager) revert NotTriager(reportId, msg.sender);

        euint8 severity = FHE.fromExternal(encryptedSeverity, inputProof);

        euint64 reward = _selectReward(p, severity);
        euint64 payout = FHE.min(reward, p.escrow);
        FHE.allowThis(payout);

        // The token pulls `payout` from this contract's balance and returns the amount actually transferred.
        // ERC-7984 tokens compute on the `amount` handle they receive, so we transiently allow the token to use it.
        FHE.allowTransient(payout, address(token));

        // Effects before the external call: a settled report can never be triaged again, even via a callback.
        r.status = ReportStatus.Settled;
        p.pendingCount -= 1;

        euint64 transferred = token.confidentialTransfer(r.researcher, payout);
        // A compliant ERC-7984 token (cUSDCMock) ACL-allows the returned handle to `from` (this contract).
        if (!FHE.isAllowed(transferred, address(this))) revert TransferNotAccounted(reportId);

        // escrow -= transferred, saturating at the old escrow if transferred were ever to exceed it.
        euint64 decreased = FHE.sub(p.escrow, transferred);
        euint64 newEscrow = FHE.select(FHE.le(transferred, p.escrow), decreased, p.escrow);
        FHE.allowThis(newEscrow);
        p.escrow = newEscrow;

        // Only the researcher (and the contract) may decrypt the payout handle.
        FHE.allow(transferred, r.researcher);
        r.payout = transferred;
        r.settledAt = uint64(block.timestamp);

        emit ReportSettled(reportId, r.programId, r.researcher, transferred);
    }

    // -------------------------------------------------------------------------
    // Views
    // -------------------------------------------------------------------------

    /// @notice Returns the public program metadata plus the encrypted handle fields.
    function getProgram(uint256 programId) external view returns (Program memory) {
        Program memory p = _programs[programId];
        if (p.owner == address(0)) revert ProgramNotFound(programId);
        return p;
    }

    /// @notice Returns the public report metadata plus its payout handle (bytes32(0) while Pending).
    function getReport(uint256 reportId) external view returns (Report memory) {
        Report memory r = _reports[reportId];
        if (r.researcher == address(0)) revert ReportNotFound(reportId);
        return r;
    }

    /// @notice True if `commitment` has already been used for `programId`.
    function isCommitmentUsed(uint256 programId, bytes32 commitment) external view returns (bool) {
        return _commitmentUsed[programId][commitment];
    }

    // -------------------------------------------------------------------------
    // Internal FHE helpers
    // -------------------------------------------------------------------------

    /// @dev reward = select(severity, table). Built as nested selects, starting from Low, so any index outside
    ///      0..3 deterministically resolves to Low with no revert and no plaintext leak.
    function _selectReward(Program storage p, euint8 severity) internal returns (euint64 reward) {
        reward = p.rewardLow;
        reward = FHE.select(
            FHE.eq(severity, FHE.asEuint8(uint8(Severity.Medium))),
            p.rewardMedium,
            reward
        );
        reward = FHE.select(FHE.eq(severity, FHE.asEuint8(uint8(Severity.High))), p.rewardHigh, reward);
        reward = FHE.select(FHE.eq(severity, FHE.asEuint8(uint8(Severity.Critical))), p.rewardCritical, reward);
    }
}
