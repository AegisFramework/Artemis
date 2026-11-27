/**
 * Remove dist/, the build's output, on every system.
 */

import { rmSync } from 'node:fs';

rmSync('./dist', { recursive: true, force: true });
