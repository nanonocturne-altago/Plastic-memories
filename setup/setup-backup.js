window.createSetupBackup = function (core, deps) {
  const { el, nativeHost, report, saveFile, downloadFile } = core;

  const backupButtons = [...document.querySelectorAll('[data-backup]')];
  let useInstalledBackupConfig = true;
  let preparedBackup;

  async function exportEnv() {
    const content = await deps.service.serviceConfig();
    if (!deps.service.validateFields(deps.service.envFields)) return;
    return saveFile('fish-memory.env', content, { message: '已生成 fish-memory.env。放入项目目录并保留文件名。' });
  }

  async function exportDsh() {
    await deps.memoryPools.flush();
    const sessionIds = deps.agent.sessions();
    const config = deps.agent.dshSettings(sessionIds);
    return saveFile('fish-buddy-memory.json', `${JSON.stringify(config, null, 2)}\n`, { message: `已导出 DSH 配置 · ${sessionIds.length} 个显式绑定。` });
  }

  function backupSource() {
    const { serviceUrl, token: key } = deps.agent.agentEndpoint();
    const paired = useInstalledBackupConfig && deps.agent.installedDsh?.token === key
      && deps.agent.installedDsh.serviceUrl.replace(/\/+$/, '') === serviceUrl;
    return { serviceUrl, token: key, paired };
  }

  function backupName(dimensions, title) {
    const date = new Date();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${title || `记忆备份-${dimensions}-`}[${date.getFullYear()}.${month}.${day}].zip`;
  }

  function setBackupBusy(busy) {
    for (const button of backupButtons) button.disabled = busy;
    el('restore-backup').disabled = busy;
  }

  function clearPreparedBackup() {
    if (!preparedBackup) return;
    preparedBackup.button.textContent = preparedBackup.label;
    preparedBackup = undefined;
  }

  async function savePreparedBackup() {
    const { name, archive } = preparedBackup;
    if (typeof window.showSaveFilePicker === 'function') {
      const file = await window.showSaveFilePicker({ suggestedName: name,
        types: [{ description: 'ZIP 备份', accept: { 'application/zip': ['.zip'] } }] });
      const writer = await file.createWritable();
      try {
        await writer.write(archive);
        await writer.close();
      } catch (err) {
        await writer.abort().catch(() => {});
        throw err;
      }
      report('backup-status', '已保存 ' + file.name);
    } else {
      downloadFile(name, archive);
      report('backup-status', '已交给浏览器保存 ' + name);
    }
    clearPreparedBackup();
  }

  function placeBackupStatus(button) {
    const row = button.closest('.preference');
    const status = el('backup-status');
    if (row) row.firstElementChild.append(status);
    else el('export').querySelector('.backup-actions').before(status);
  }

  async function backupMemory(button) {
    placeBackupStatus(button);
    const category = button.dataset.backup;
    setBackupBusy(true);
    try {
      if (preparedBackup?.button === button) return await savePreparedBackup();
      clearPreparedBackup();
      report('backup-status', '正在打包并校验记忆备份…');
      await deps.memoryPools.flush();
      const source = backupSource();
      const includeDsh = category === 'all' || category === 'dsh';
      const config = includeDsh ? (source.paired ? deps.agent.installedDsh : deps.agent.dshSettings(deps.agent.sessions()))
        : { serviceUrl: source.serviceUrl, token: source.token, sessionIds: [] };
      const request = { category, useInstalled: false, dshConfig: config };
      if (nativeHost) {
        const result = await nativeHost.postMessage({ action: 'backup', ...request });
        report('backup-status', result.cancelled ? '已取消保存。' : '已保存 ' + result.name);
        return;
      }
      if (location.protocol === 'file:') throw new Error('请从桌面应用或本地配置服务备份。');
      const response = await fetch('/api/backup', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
      });
      if (!response.ok) throw new Error((await response.json()).error || '未能完成备份。');
      const dimensions = Number(response.headers.get('X-Fish-Backup-Dimensions'));
      if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 65536) throw new Error('备份维度无效。');
      const title = button.closest('.preference')?.querySelector('h3').textContent;
      preparedBackup = { name: backupName(dimensions, title), archive: await response.blob(), button, label: button.textContent };
      button.textContent = '保存备份…';
      if (typeof window.showSaveFilePicker !== 'function') await savePreparedBackup();
      else report('backup-status', '备份已校验。点击「保存备份…」选择位置。');
    } catch (err) {
      report('backup-status', err.name === 'AbortError' ? '已取消保存。可以再次选择位置。'
        : err.message || '未能完成备份。', err.name !== 'AbortError');
    } finally {
      setBackupBusy(false);
    }
  }

  async function restoreMemory(file) {
    placeBackupStatus(el('restore-backup'));
    clearPreparedBackup();
    setBackupBusy(true);
    try {
      report('backup-status', '正在校验 ZIP 并恢复到新目录…');
      let result;
      if (nativeHost) result = await nativeHost.postMessage({ action: 'restore-backup' });
      else {
        const response = await fetch('/api/restore-backup', {
          method: 'POST', headers: { 'content-type': 'application/zip' }, body: file,
        });
        result = await response.json();
        if (!response.ok) throw new Error(result.error || '未能恢复备份。');
      }
      const pools = result.pools ? `（${result.pools} 个记忆池）` : '';
      report('backup-status', result.cancelled ? '已取消恢复。' : `已恢复${pools}到 ${result.directory}`);
    } catch (err) {
      report('backup-status', err.message || '未能恢复备份。', true);
    } finally {
      setBackupBusy(false);
    }
  }

  async function exportConfiguration(generate, names) {
    if (!deps.service.validateFields(names)) return;
    const buttons = [el('export-env'), el('export-dsh')];
    for (const button of buttons) button.disabled = true;
    report('export-status', '');
    try { await generate(); }
    catch (error) { report('export-status', error.message, true); }
    finally { for (const button of buttons) button.disabled = false; }
  }

  for (const button of backupButtons) button.addEventListener('click', () => void backupMemory(button));
  el('restore-backup').addEventListener('click', () => {
    if (nativeHost) void restoreMemory();
    else if (location.protocol === 'file:') report('backup-status', '请从桌面应用或本地配置服务恢复备份。', true);
    else el('restore-backup-file').click();
  });
  el('restore-backup-file').addEventListener('change', event => {
    const [file] = event.target.files;
    event.target.value = '';
    if (file) void restoreMemory(file);
  });
  el('export-env').addEventListener('click', () => exportConfiguration(exportEnv, deps.service.envFields));
  el('export-dsh').addEventListener('click', () => exportConfiguration(exportDsh, deps.service.dshFields));

  return {
    useDraftConnection() { useInstalledBackupConfig = false; },
    get preparedBackup() { return preparedBackup; },
    backupSource,
    clearPreparedBackup,
  };
};
