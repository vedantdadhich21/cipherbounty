import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/// Local/demo deployment: deploys the mock confidential token and CipherBounty wired to it.
/// Use on the in-process chain (`npx hardhat ignition deploy ignition/modules/CipherBounty.ts`) or localhost.
const cipherBountyLocalModule = buildModule('CipherBountyLocalModule', (m) => {
  const token = m.contract('MockConfidentialToken', ['Confidential USDC (Mock)', 'cUSDCMock']);
  const cipherBounty = m.contract('CipherBounty', [token]);

  return { token, cipherBounty };
});

export default cipherBountyLocalModule;
