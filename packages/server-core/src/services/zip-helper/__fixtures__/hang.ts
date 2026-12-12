/** Test fixture: confined like the helper, writes partial output, never replies. */
import { writeFileSync } from 'node:fs';
import { runHelper } from '../confine';

runHelper(async (_inputFd, stageDir) => {
  writeFileSync(`${stageDir}/member-1`, 'partial');
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
