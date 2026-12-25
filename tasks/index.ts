import { task } from 'hardhat/config';
import { definePlugin } from 'hardhat/plugins';
import type { HardhatPlugin } from 'hardhat/types/plugins';

const cipherBountyTasks: HardhatPlugin = definePlugin({
  id: 'cipherbounty-tasks',
  tasks: [
    task('demo', 'Runs the full CipherBounty confidential bounty flow on the in-process FHEVM network')
      .setAction(() => import('./actions/demo.js'))
      .build(),
  ],
});

export default cipherBountyTasks;
