import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Resolve only these tools in a trusted installation. Never search the working directory.
export function foundryBinary(tool: 'forge' | 'anvil') {
  const bin =
    process.env.MEMES_FOUNDRY_BIN ?? join(homedir(), '.foundry', 'bin');
  if (!isAbsolute(bin))
    throw new Error('An absolute Foundry bin directory is required');
  return join(bin, process.platform === 'win32' ? tool + '.exe' : tool);
}
