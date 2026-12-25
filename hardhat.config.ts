import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, defineConfig } from 'hardhat/config';

import cipherBountyTasks from './tasks/index.js';

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, fhevmPlugin, cipherBountyTasks],
  solidity: {
    profiles: {
      default: {
        version: '0.8.27',
      },
      production: {
        version: '0.8.27',
        settings: {
          optimizer: {
            enabled: true,
            runs: 200,
          },
        },
      },
    },
  },
  networks: {
    // In-process FHEVM dev network (cleartext mock coprocessor): used by `npm test` and `npm run demo`.
    hardhatMainnet: {
      type: 'edr-simulated',
      chainType: 'l1',
    },
    // `npm run chain` (hardhat node) — operators can point a local frontend at it.
    localhost: {
      type: 'http',
      chainType: 'l1',
      chainId: 31337,
      url: 'http://127.0.0.1:8545',
    },
    // BNB Smart Chain testnet. ZamaMultiChainConfig routes FHEVM addresses by chain id (97).
    // RPC defaults to the public BSC testnet endpoint; override with BSC_TESTNET_RPC_URL if it is throttled.
    // The deployer key is read lazily from the Hardhat keystore / env as BSC_TESTNET_PRIVATE_KEY.
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      url: process.env.BSC_TESTNET_RPC_URL ?? 'https://data-seed-prebsc-1-s1.binance.org:8545',
      accounts: [configVariable('BSC_TESTNET_PRIVATE_KEY')],
    },
    sepolia: {
      type: 'http',
      chainType: 'l1',
      chainId: 11155111,
      url: configVariable('SEPOLIA_RPC_URL'),
      accounts: [configVariable('SEPOLIA_PRIVATE_KEY')],
    },
  },
  verify: {
    etherscan: {
      apiKey: configVariable('ETHERSCAN_API_KEY'),
    },
  },
});
