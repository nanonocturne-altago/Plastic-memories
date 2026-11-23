import { restoreBackup } from '../src/restore-backup.mjs';

const [archive, parent] = process.argv.slice(2);
try {
  if (!archive || !parent) throw new Error('请指定备份 ZIP 和恢复目标文件夹。');
  console.log(JSON.stringify(await restoreBackup(archive, parent)));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
}
