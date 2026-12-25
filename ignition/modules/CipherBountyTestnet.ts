import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/// Canonical Zama Wrappers Registry / cUSDCMock addresses on BNB Smart Chain testnet (chain id 97).
/// Source: https://docs.zama.org/protocol/addresses/testnet/apps (checked 2026-12-25).
export const CUSDCMOCK_BSC_TESTNET = '0xbD875FBC6048461f703691793049Da082CeF9e78';
export const USDCMOCK_BSC_TESTNET = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';

/// BSC testnet deployment: CipherBounty wired to the real cUSDCMock. No mock token is deployed.
/// Override the token with `--parameters` if Zama publishes a new cUSDCMock address.
const cipherBountyBscTestnetModule = buildModule('CipherBountyBscTestnetModule', (m) => {
  const tokenAddress = m.getParameter('tokenAddress', CUSDCMOCK_BSC_TESTNET);
  const cipherBounty = m.contract('CipherBounty', [tokenAddress]);

  return { cipherBounty };
});

export default cipherBountyBscTestnetModule;
