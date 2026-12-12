/** Test fixture: confined like the helper, replies with JSON null. */
import { runHelper } from '../confine';

runHelper(async () => {
  process.stdout.write('null\n');
  process.exit(0);
});
