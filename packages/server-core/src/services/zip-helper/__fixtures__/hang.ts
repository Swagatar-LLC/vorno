/** Test fixture: confines itself like the helper, then never replies. */
import { enterConfinement } from '../confine';

const [mode, inputPath, stageDir] = process.argv.slice(2) as ['darwin' | 'linux', string, string];
enterConfinement(mode, inputPath, stageDir);
await Bun.write(`${stageDir}/member-1`, 'partial');
setInterval(() => {}, 1000);
