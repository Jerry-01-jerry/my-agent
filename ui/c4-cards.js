// C4：群聊人话气泡 + 权限卡讲人话（K-QX A）+ 角色身份卡显示（K-LD ⑤–⑧ / A1）+ 私聊「交给负责人」上报回执气泡
// UMD 模块：浏览器/Electron 渲染进程挂到 window.UiC4Cards，Node 测试可直接 require('./ui/c4-cards')。
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.UiC4Cards = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const MEMBER_LABELS = Object.freeze({
    openai: 'GPT',
    deepseek: 'DeepSeek',
    kimi: 'Kimi',
    gemini: 'Gemini',
    doubao: '豆包',
    zhipu: '智谱 GLM',
    qwen: '通义千问',
    qoder: 'Qoder',
    codebuddy: 'CodeBuddy',
    copilot: 'Copilot',
    claude: 'Claude',
    leader: '项目经理',
  });

  const ROLE_DISPLAY_LABELS = Object.freeze({
    leader: '项目经理',
    writer: '工程师',
    tester: '测试工程师',
    reviewer: '评审专家',
    panelist: '圆桌讨论成员',
    '负责人': '项目经理',
    '写手': '工程师',
    '测试员': '测试工程师',
    '复核员': '评审专家',
    '审查员': '评审专家',
    '复核': '评审专家',
  });

  function displayRoleOf(raw, fallback = '成员') {
    const s = String(raw || '').trim();
    if (!s) return fallback;
    return ROLE_DISPLAY_LABELS[s] || ROLE_DISPLAY_LABELS[s.toLowerCase()] || s;
  }

  function labelOf(id) {
    const key = String(id || '').toLowerCase();
    return MEMBER_LABELS[key] || id || 'AI';
  }

  // ── 1. 权限卡讲人话（K-QX A）──────────────────────────────────────
  // 红线：风险等级和事实清单完全由程序从结构化操作字段推导，绝不信任或采纳 AI 文案降级。
  const HIGH_RISK_OPS = new Set([
    'delete',
    'delete_files',
    'outside_folder',
    'unlock_publish',
    'network_send',
    'external_upload',
    'destructive_command',
  ]);

  const MEDIUM_RISK_OPS = new Set([
    'spend',
    'paid_drafting',
    'over_budget',
    'merge',
    'candidate_gate_approval',
    'move',
    'rename',
    'delta_calls',
  ]);

  const OP_TYPE_LABELS = Object.freeze({
    delete: '删除文件',
    delete_files: '删除文件',
    outside_folder: '访问项目目录外的文件',
    unlock_publish: '解除发布锁并继续发布',
    network_send: '向外部网络发送/上传内容',
    external_upload: '上传项目文件到外部服务',
    destructive_command: '执行高风险命令',
    spend: '产生额外模型费用',
    paid_drafting: '使用付费模型起草',
    over_budget: '超出预算上限',
    merge: '合并改动到正式项目目录',
    candidate_gate_approval: '批准合并发布到项目目录',
    move: '移动或重命名文件',
    rename: '重命名文件',
    delta_calls: '追加模型调用次数',
    other: '敏感操作确认',
  });

  function normalizeOpType(op) {
    const raw = String((op && (op.opType || op.type || op.kind)) || 'other').trim().toLowerCase();
    const deletedCount = Array.isArray(op && op.deletedFiles) ? op.deletedFiles.length : Number(op && op.deleteCount) || 0;
    if (deletedCount > 0 || raw.includes('delete') || raw.includes('remove_file')) return 'delete';
    if (op && op.outsideFolder) return 'outside_folder';
    if (raw.includes('outside')) return 'outside_folder';
    if (raw.includes('unlock_publish') || raw.includes('unlock')) return 'unlock_publish';
    if (raw.includes('upload') || raw.includes('network_send') || raw.includes('publish_web')) return 'network_send';
    if (raw.includes('paid_drafting')) return 'paid_drafting';
    if (raw.includes('spend') || raw.includes('budget') || Number(op && op.amountCny) > 0) {
      if (raw === 'merge' || raw === 'candidate_gate_approval') return raw;
      return 'spend';
    }
    if (raw === 'candidate_gate_approval' || raw.includes('merge')) return 'merge';
    if (raw.includes('move') || raw.includes('rename')) return 'move';
    if (raw.includes('delta')) return 'delta_calls';
    return OP_TYPE_LABELS[raw] ? raw : 'other';
  }

  function extractExecutableConfigList(op = {}) {
    if (!Array.isArray(op.executableConfigFiles)) return [];
    return op.executableConfigFiles.map((item) => {
      if (typeof item === 'string') return { path: item, reason: '' };
      if (!item || typeof item !== 'object') return null;
      return {
        path: String(item.path || item.file || item.name || '').trim(),
        reason: String(item.reason || item.kind || item.category || '').trim(),
      };
    }).filter((x) => x && x.path);
  }

  function extractMovedList(op = {}) {
    if (!Array.isArray(op.movedFiles)) return [];
    return op.movedFiles.map((item) => {
      if (typeof item === 'string') return { from: item, to: '' };
      if (!item || typeof item !== 'object') return null;
      const from = String(item.from || item.oldPath || item.src || '').trim();
      const to = String(item.to || item.newPath || item.dest || item.path || '').trim();
      if (!from && !to) return null;
      return { from, to };
    }).filter(Boolean);
  }

  function extractSensitiveOpsList(op = {}) {
    if (!Array.isArray(op.sensitiveOperations)) return [];
    return op.sensitiveOperations.map((item) => {
      if (typeof item === 'string') return { type: item, path: '', detail: item };
      if (!item || typeof item !== 'object') return null;
      return {
        type: String(item.type || item.kind || item.op || 'sensitive').trim(),
        path: String(item.path || item.target || item.file || '').trim(),
        detail: String(item.detail || item.reason || item.description || '').trim(),
      };
    }).filter(Boolean);
  }

  function extractDependencyList(op = {}) {
    const dc = op && op.dependencyChanges;
    if (!dc || typeof dc !== 'object') return [];
    const pkgs = Array.isArray(dc.packages) ? dc.packages : (Array.isArray(dc) ? dc : []);
    return pkgs.map((p) => {
      if (typeof p === 'string') return { name: p, action: 'change', version: '' };
      if (!p || typeof p !== 'object') return null;
      const name = String(p.name || p.pkg || p.id || '').trim();
      if (!name) return null;
      return {
        name,
        action: String(p.action || p.kind || p.status || '变更').trim(),
        version: String(p.version || p.to || p.spec || '').trim(),
      };
    }).filter(Boolean);
  }

  /**
   * 风险等级纯函数：只看结构化操作类型与数量，绝不看 aiReason。
   * 即使 AI 把「删除 12 个文件」轻描淡写成「整理目录」，风险依然是 high（红色）；
   * 修改可执行配置 / 移动文件 / 依赖变更 / 敏感操作至少为 medium（黄色）。
   */
  function classifyPermissionRisk(op = {}) {
    const opType = normalizeOpType(op);
    const deletedCount = Array.isArray(op.deletedFiles) ? op.deletedFiles.length : (Number(op.deleteCount) || 0);
    const execConfigs = extractExecutableConfigList(op);
    const movedFiles = extractMovedList(op);
    const sensitiveOps = extractSensitiveOpsList(op);
    const depPkgs = extractDependencyList(op);
    const hasHighSensitive = sensitiveOps.some((s) =>
      /delete|remove|outside|destructive|credential|secret/i.test(s.type)
    );

    if (deletedCount > 0 || hasHighSensitive || op.outsideFolder || op.unlockPublish || op.externalSend || HIGH_RISK_OPS.has(opType)) {
      return {
        level: 'high',
        color: 'red',
        badge: '高风险',
        colorHex: '#ff6961',
      };
    }
    if (
      MEDIUM_RISK_OPS.has(opType) ||
      execConfigs.length > 0 ||
      movedFiles.length > 0 ||
      sensitiveOps.length > 0 ||
      depPkgs.length > 0 ||
      Number(op.amountCny) > 0 ||
      Number(op.maxCalls) > 0
    ) {
      return {
        level: 'medium',
        color: 'yellow',
        badge: '需注意',
        colorHex: '#e5a54b',
      };
    }
    return {
      level: 'low',
      color: 'gray',
      badge: '常规确认',
      colorHex: '#8e8e93',
    };
  }

  function buildPlainExplanation(opType, risk, facts) {
    const reversibleText = facts.reversible
      ? '批准后如不满意，可以点击「撤销上一轮」恢复原状。'
      : '此操作执行后难以自动撤销，请先核对上面的程序事实清单再决定。';
    if (opType === 'delete' || opType === 'delete_files') {
      return {
        ifApprove: `程序会按上面列出的清单删除 ${facts.deleteCount || facts.fileCount || '指定'} 个文件。`,
        ifReject: '立刻停下，不删除任何文件，项目目录保持原样。',
        undoNote: reversibleText,
      };
    }
    if (opType === 'outside_folder') {
      return {
        ifApprove: '允许本次操作访问绑定的项目文件夹之外的路径。',
        ifReject: '继续把范围锁在当前项目文件夹内，绝不碰外部文件。',
        undoNote: '若涉及写入外部路径，无法通过项目快照自动撤回。',
      };
    }
    if (opType === 'merge' || opType === 'candidate_gate_approval') {
      return {
        ifApprove: '把工程师在私有副本里完成并通过测试和评审的改动正式写入你的项目目录。',
        ifReject: '改动只留在副本里，不写入你的项目目录，你可以继续让 AI 调整。',
        undoNote: '合并前程序会自动保存备份，批准后仍可点击「撤销上一轮」一键恢复。',
      };
    }
    if (opType === 'paid_drafting' || opType === 'spend' || opType === 'over_budget') {
      return {
        ifApprove: '授权本次按上面显示的上限继续调用付费模型。',
        ifReject: '不产生这笔花费，停在当前步骤或改用免费/更低档模型。',
        undoNote: 'API 调用产生的费用无法退回，但不会超出上面写明的调用或金额上限。',
      };
    }
    return {
      ifApprove: '按上面程序核实的事实清单继续执行这一步。',
      ifReject: '取消这一步，不会改动文件或继续花钱。',
      undoNote: reversibleText,
    };
  }

  /**
   * 构造权限卡完整视图模型（程序填事实 + 程序定风险色 + AI 一句话理由 + 展开解释）。
   */
  function buildPermissionCardModel(op = {}) {
    const opType = normalizeOpType(op);
    const risk = classifyPermissionRisk(op);
    const files = Array.isArray(op.files)
      ? op.files.map((f) => String(f)).filter(Boolean)
      : [];
    const deletedFiles = Array.isArray(op.deletedFiles)
      ? op.deletedFiles.map((f) => String(f)).filter(Boolean)
      : (opType === 'delete' ? files.slice() : []);
    const deleteCount = deletedFiles.length || (Number(op.deleteCount) || 0);
    const executableConfigFiles = extractExecutableConfigList(op);
    const movedFiles = extractMovedList(op);
    const sensitiveOperations = extractSensitiveOpsList(op);
    const dependencyPackages = extractDependencyList(op);
    const confirmationLines = (op.confirmationCard && Array.isArray(op.confirmationCard.lines))
      ? op.confirmationCard.lines.map((l) => String(l || '').trim()).filter(Boolean)
      : [];
    const residualRisk = String(
      op.residualRisk || (op.confirmationCard && op.confirmationCard.residualRisk) || ''
    ).trim() || null;

    const allFiles = Array.from(new Set([
      ...deletedFiles,
      ...executableConfigFiles.map((f) => f.path),
      ...movedFiles.map((m) => m.to || m.from).filter(Boolean),
      ...files,
    ]));
    const amountCny = Number.isFinite(Number(op.amountCny)) && Number(op.amountCny) > 0 ? Number(op.amountCny) : null;
    const maxCalls = Number.isFinite(Number(op.maxCalls)) && Number(op.maxCalls) > 0 ? Number(op.maxCalls) : null;
    const targetFolder = typeof op.targetFolder === 'string' && op.targetFolder.trim() ? op.targetFolder.trim() : null;
    const reversible = op.reversible !== undefined
      ? Boolean(op.reversible)
      : (opType === 'merge' || opType === 'candidate_gate_approval' || opType === 'move');

    const factRows = [];
    factRows.push({ label: '操作类型', value: OP_TYPE_LABELS[opType] || OP_TYPE_LABELS.other });
    if (deleteCount > 0) {
      const preview = deletedFiles.slice(0, 6).join('、') + (deletedFiles.length > 6 ? ` 等共 ${deleteCount} 个` : '');
      factRows.push({ label: '将删除文件', value: `${deleteCount} 个${preview ? `（${preview}）` : ''}`, emphasis: true });
    }
    if (executableConfigFiles.length > 0) {
      const listStr = executableConfigFiles.slice(0, 6)
        .map((f) => f.reason ? `${f.path}（${f.reason}）` : f.path)
        .join('、') + (executableConfigFiles.length > 6 ? ` 等共 ${executableConfigFiles.length} 个` : '');
      factRows.push({ label: '可执行配置', value: `${executableConfigFiles.length} 个（${listStr}）`, emphasis: true });
    }
    if (movedFiles.length > 0) {
      const moveStr = movedFiles.slice(0, 6)
        .map((m) => (m.from && m.to ? `${m.from} → ${m.to}` : (m.from || m.to)))
        .join('、') + (movedFiles.length > 6 ? ` 等共 ${movedFiles.length} 项` : '');
      factRows.push({ label: '移动/重命名', value: `${movedFiles.length} 项（${moveStr}）`, emphasis: true });
    }
    if (dependencyPackages.length > 0) {
      const depStr = dependencyPackages.slice(0, 6)
        .map((d) => `${d.action ? `${d.action} ` : ''}${d.name}${d.version ? `@${d.version}` : ''}`)
        .join('、') + (dependencyPackages.length > 6 ? ` 等共 ${dependencyPackages.length} 项` : '');
      factRows.push({ label: '依赖变更', value: `${dependencyPackages.length} 项（${depStr}）`, emphasis: true });
    } else if (op.dependencyChanges && typeof op.dependencyChanges.summary === 'string' && op.dependencyChanges.summary.trim()) {
      factRows.push({ label: '依赖变更', value: op.dependencyChanges.summary.trim(), emphasis: true });
    }
    if (sensitiveOperations.length > 0) {
      const sopStr = sensitiveOperations.slice(0, 6)
        .map((s) => [s.type, s.path, s.detail].filter(Boolean).join(' '))
        .join('；') + (sensitiveOperations.length > 6 ? ` 等共 ${sensitiveOperations.length} 项` : '');
      factRows.push({ label: '敏感操作', value: sopStr, emphasis: true });
    }
    if (deleteCount === 0 && executableConfigFiles.length === 0 && movedFiles.length === 0 && allFiles.length > 0) {
      const preview = allFiles.slice(0, 4).join('、') + (allFiles.length > 4 ? ` 等共 ${allFiles.length} 个` : '');
      factRows.push({ label: '涉及文件', value: `${allFiles.length} 个（${preview}）` });
    }
    if (op.newCommand) {
      factRows.push({ label: '新命令', value: String(op.newCommand), emphasis: true });
    }
    if (targetFolder) {
      factRows.push({ label: '目标位置', value: targetFolder, emphasis: opType === 'outside_folder' });
    }
    if (amountCny !== null) {
      factRows.push({ label: '预计费用', value: `约 ¥${amountCny.toFixed(2)}`, emphasis: true });
    }
    if (maxCalls !== null) {
      factRows.push({ label: '调用上限', value: `最多 ${maxCalls} 次` });
    }
    if (op.model) {
      factRows.push({ label: '使用模型', value: String(op.model) });
    }
    if (confirmationLines.length > 0) {
      factRows.push({ label: '确认要点', value: confirmationLines.slice(0, 4).join('；') });
    }
    if (residualRisk) {
      factRows.push({ label: '残余风险', value: residualRisk, emphasis: true });
    }
    factRows.push({ label: '可否撤销', value: reversible ? '支持「撤销上一轮」恢复' : '执行后难以自动撤销' });

    // AI 解释仅作参考单句，截断并标明来源，不混入程序事实
    const rawReason = String(op.aiReason || op.reason || op.detail || op.message || '').replace(/\s+/g, ' ').trim();
    const aiReason = rawReason ? rawReason.slice(0, 140) : 'AI 未提供额外说明，请直接以上方程序事实为准。';

    const title = op.title
      ? String(op.title)
      : `${op.round ? `第 ${op.round} 轮` : ''}${OP_TYPE_LABELS[opType] || '敏感操作'}`;

    const facts = {
      opType,
      files: allFiles,
      deletedFiles,
      executableConfigFiles,
      movedFiles,
      sensitiveOperations,
      dependencyPackages,
      confirmationLines,
      residualRisk,
      fileCount: allFiles.length,
      deleteCount,
      amountCny,
      maxCalls,
      targetFolder,
      reversible,
      rows: factRows,
    };

    return {
      title,
      risk,
      facts,
      aiReason,
      explanation: buildPlainExplanation(opType, risk, facts),
      approveLabel: op.approveLabel || (opType === 'merge' || opType === 'candidate_gate_approval' ? '批准合并' : '批准继续'),
      rejectLabel: op.rejectLabel || '拒绝',
    };
  }

  // ── 1b. X1：写手「可续跑」卡（W1 ④ 撞上限 / 打转停 → 返回 resumable:true + resume）──────
  // 事实（已花、做完了什么、还差什么）全部来自程序给的 resume 状态，卡上文字由程序拼，不让 AI 改口。
  const SPIN_TOOL_LABELS = Object.freeze({
    read_file: '读文件',
    write_file: '写文件',
    hashline_edit: '改文件',
    edit_file: '改文件',
    apply_patch: '改文件',
    str_replace: '改文件',
    run_command: '跑命令',
    bash: '跑命令',
    shell: '跑命令',
    grep: '搜索内容',
    glob: '按文件名搜索',
    search: '搜索',
    list_dir: '看目录',
    screenshot: '截图',
  });

  function fmtYuan(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '¥0.00';
    if (v < 0.01) return '不到 ¥0.01';
    return `¥${v.toFixed(2)}`;
  }

  function stripItemPrefix(s) {
    return String(s || '').replace(/^(完成待办|已改文件|待办|\(进行中\))\s*[：:]?\s*/, '').replace(/^\(进行中\)\s*/, '').trim();
  }

  function summarizeItems(list, emptyText) {
    const items = (Array.isArray(list) ? list : []).map(stripItemPrefix).filter(Boolean);
    if (!items.length) return emptyText;
    const shown = items.slice(0, 3).map((x) => (x.length > 40 ? `${x.slice(0, 40)}…` : x));
    return shown.join('、') + (items.length > 3 ? ` 等 ${items.length} 项` : '');
  }

  // 做完了什么：先列已完成的待办，已改文件单独收进括号，避免「写好 a.html、a.html」这类重复
  function summarizeDone(list) {
    const arr = (Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter(Boolean);
    const files = Array.from(new Set(arr.filter((x) => /^已改文件/.test(x)).map(stripItemPrefix).filter(Boolean)));
    const todos = arr.filter((x) => !/^已改文件/.test(x));
    const head = summarizeItems(todos, '');
    const fileText = files.length ? `改了 ${files.slice(0, 4).join('、')}${files.length > 4 ? ` 等 ${files.length} 个文件` : ''}` : '';
    if (head && fileText) return `${head}（${fileText}）`;
    return head || fileText || '暂时没有记录到完成项';
  }

  function parseSpinInfo(ev = {}) {
    const tool = ev.spinTool || ev.toolName || null;
    const streak = Number(ev.spinStreak || ev.streak);
    if (tool && Number.isFinite(streak) && streak > 0) return { tool: String(tool), streak };
    const text = String(ev.stopDetail || ev.detail || (ev.resume && ev.resume.stopDetail) || '');
    const m = text.match(/连续\s*(\d+)\s*轮用同一个调用（([^，）\s]+)/);
    if (m) return { tool: m[2], streak: Number(m[1]) };
    return { tool: tool ? String(tool) : '', streak: Number.isFinite(streak) && streak > 0 ? streak : 0 };
  }

  function buildResumeCardModel(ev = {}) {
    const resume = ev.resume && typeof ev.resume === 'object' ? ev.resume : null;
    const stopCode = String(ev.stopCode || ev.errorCode || (resume && resume.stopCode) || '').trim();
    const isSpin = stopCode === 'WRITER_SPIN_DETECTED';
    const spent = (resume && resume.spent) || ev.spent || {};
    const spentYuan = Number(spent.yuan) || 0;
    // ¥B 按「本任务原预算」算：优先用程序给的任务预算；没给就按已花（撞上限停下时已花 ≈ 原预算）
    const budgetCandidates = [ev.budgetYuan, ev.taskBudgetYuan, resume && resume.budgetYuan, spentYuan];
    let budgetYuan = 0;
    for (const c of budgetCandidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) { budgetYuan = n; break; }
    }
    const doneText = summarizeDone((resume && resume.done) || ev.done);
    const remainText = summarizeItems((resume && resume.remaining) || ev.remaining, '没有记录到剩余项，按任务单再核对一遍');
    const spin = isSpin ? parseSpinInfo({ ...ev, resume }) : { tool: '', streak: 0 };
    const canResume = Boolean(ev.resumable !== false && resume);
    let text = '';
    if (isSpin) {
      const toolLabel = SPIN_TOOL_LABELS[spin.tool] || spin.tool || '同一个动作';
      const times = spin.streak > 0 ? `${spin.streak} 次` : '多次';
      text = `卡在「${toolLabel}」上反复试了 ${times}，已停下。`;
    } else {
      text = '工程师撞到了本任务的上限，先停下了。';
    }
    const donePhrase = doneText === '暂时没有记录到完成项'
      ? doneText
      : (/^已/.test(doneText) ? doneText : `已经${doneText}`);
    text += `已花 ${fmtYuan(spentYuan)}，${donePhrase}，还差 ${remainText}。`;
    text += canResume ? `再花 ${fmtYuan(budgetYuan)} 接着做？` : '已改的文件都还在。';
    return {
      kind: 'writer_resume',
      isSpin,
      stopCode,
      spinTool: spin.tool,
      spinStreak: spin.streak,
      spentYuan,
      budgetYuan,
      doneText,
      remainText,
      canResume,
      taskId: ev.taskId || (resume && resume.taskId) || null,
      taskTitle: ev.taskTitle || (resume && resume.taskTitle) || '',
      runId: ev.runId || null,
      resume,
      text,
      approveLabel: '接着做',
      rejectLabel: '先停',
      stopNote: '已停，已改的文件都保留着，没有丢。',
    };
  }

  // ── 1c. X5 ①：App 重启恢复卡（扫描 role-recovery.reconcileOnRestart + .my-agent-resume.json）──
  function buildRestartRecoveryCardModel(ev = {}) {
    const resume = ev.resume && typeof ev.resume === 'object' ? ev.resume : null;
    const spent = (resume && resume.spent) || ev.spent || {};
    const spentYuan = Number(ev.spentYuan != null ? ev.spentYuan : spent.yuan) || 0;
    const budgetCandidates = [ev.budgetYuan, ev.taskBudgetYuan, resume && resume.budgetYuan, spentYuan];
    let budgetYuan = 0;
    for (const c of budgetCandidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) { budgetYuan = n; break; }
    }
    const rawTitle = String(ev.taskTitle || (resume && (resume.taskTitle || resume.taskGoal)) || '').trim();
    const doneText = summarizeDone((resume && resume.done) || ev.done);
    const remainArr = Array.isArray(resume && resume.remaining) ? resume.remaining : (Array.isArray(ev.remaining) ? ev.remaining : []);
    const remainText = remainArr.length ? summarizeItems(remainArr, '') : '';
    const what = rawTitle
      ? (rawTitle.length > 48 ? `${rawTitle.slice(0, 48)}…` : rawTitle)
      : (doneText !== '暂时没有记录到完成项' ? doneText : '未完成的项目任务');
    const canResume = Boolean(ev.resumable !== false && resume);
    let text = `上次没做完：${what}，已花 ${fmtYuan(spentYuan)}。`;
    if (remainText) {
      text += `还差 ${remainText}。`;
    }
    if (!canResume) {
      text += '已改的文件都还在，可重新发任务继续。';
    }
    return {
      kind: 'restart_recovery',
      isSpin: false,
      stopCode: String(ev.stopCode || (resume && resume.stopCode) || ''),
      spentYuan,
      budgetYuan,
      doneText,
      remainText,
      canResume,
      recoveryId: ev.id || null,
      taskId: ev.taskId || (resume && resume.taskId) || null,
      taskTitle: rawTitle,
      runId: ev.runId || (resume && resume.runId) || null,
      resume,
      resumeFilePath: ev.resumeFilePath || null,
      reconcile: ev.reconcile || null,
      text,
      approveLabel: '接着做',
      rejectLabel: '先不管',
      stopNote: '已先不管，上次的进度和已改的文件都保留着。',
    };
  }

  // ── 2. 群聊人话气泡投影（绝不从聊天文字解析指令）────────────────────
  function summarizeEventToBubble(ev = {}) {
    if (!ev || typeof ev !== 'object') return null;
    const type = String(ev.type || '').trim();
    if (!type) return null;

    const actorId = ev.actorId || ev.memberId || ev.providerId || 'leader';
    const actorName = ev.actorName || labelOf(actorId);
    const role = displayRoleOf(ev.role || (actorId === 'leader' ? 'leader' : '成员'));

    let text = '';
    let tone = 'info';
    let pill = '';
    let resumeModel = null;

    switch (type) {
      case 'plan_proposed': {
        const n = Number(ev.taskCount) || (Array.isArray(ev.tasks) ? ev.tasks.length : 0);
        text = n > 0
          ? `我把需求拆成了 ${n} 个任务并安排好分工，请看计划卡，点「批准并开始」才会动文件。`
          : '计划草案已经整理好了，请你确认后再开工。';
        pill = '计划就绪';
        break;
      }
      case 'task_started':
      case 'dispatch_started': {
        const title = ev.taskTitle ? `「${String(ev.taskTitle).slice(0, 40)}」` : '分配的任务';
        text = `收到，开始在私有副本里处理${title}，改完会先跑测试。`;
        pill = '执行中';
        break;
      }
      case 'test_result': {
        const passed = Boolean(ev.passed);
        const passedN = Number(ev.passedCount);
        const totalN = Number(ev.totalCount);
        const ratio = Number.isFinite(passedN) && Number.isFinite(totalN) && totalN > 0 ? `（${passedN}/${totalN}）` : '';
        if (passed) {
          text = `测试全部通过${ratio}，交给异厂评审专家检查。`;
          tone = 'ok';
          pill = '测试通过';
        } else {
          const hint = ev.summary ? `：${String(ev.summary).slice(0, 60)}` : '';
          text = `测试未通过${ratio}${hint}，退回副本修复。`;
          tone = 'warn';
          pill = '测试未过';
        }
        break;
      }
      case 'review_result': {
        if (ev.passed) {
          text = ev.summary
            ? `异厂评审通过：${String(ev.summary).slice(0, 80)}`
            : '异厂评审通过，没有发现阻断问题，可以放行。';
          tone = 'ok';
          pill = '评审通过';
        } else {
          const count = Number(ev.issueCount) || 1;
          text = `独立评审发现 ${count} 处要修改${ev.summary ? `（${String(ev.summary).slice(0, 70)}）` : ''}，已退回工程师返工。`;
          tone = 'warn';
          pill = '退回修改';
        }
        break;
      }
      case 'merge_ready': {
        const count = Number(ev.filesChanged) || 0;
        text = `测试和评审都过了${count > 0 ? `（共改 ${count} 个文件）` : ''}，看合并卡，你点批准后才会写入项目目录。`;
        tone = 'ok';
        pill = '待你批准合并';
        break;
      }
      case 'merge_published': {
        text = '已按你的批准把本轮改动合并进项目目录。不满意随时可以点「撤销上一轮」恢复。';
        tone = 'ok';
        pill = '已合并';
        break;
      }
      case 'round_undone': {
        text = '已撤回上一轮改动，项目文件已恢复。';
        tone = 'info';
        pill = '已撤销';
        break;
      }
      case 'escalation_queued': {
        text = `项目经理还没接上，这条先记下了：${String(ev.summary || ev.userWords || '').slice(0, 90)}`;
        tone = 'warn';
        pill = '已记入待办';
        break;
      }
      case 'escalation_reported': {
        text = `已把你的要求转告项目经理：${String(ev.summary || ev.userWords || '').slice(0, 90)}`;
        tone = 'info';
        pill = '已转告项目经理';
        break;
      }
      case 'escalation_approved': {
        text = `项目经理已批，按新要求继续改（已记入决定记录）：${String(ev.summary || ev.userWords || '').slice(0, 90)}`;
        tone = 'ok';
        pill = '项目经理已批';
        break;
      }
      case 'escalation_conflict': {
        text = `这条要求和早先的决定有冲突，需要你定夺：${String(ev.conflictSummary || ev.summary || '').slice(0, 90)}`;
        tone = 'warn';
        pill = '需确认冲突';
        break;
      }
      case 'roundtable_started': {
        text = `项目经理发起了圆桌讨论${ev.topic ? `：「${String(ev.topic).slice(0, 40)}」` : ''}，讨论成员只出方案不碰文件。`;
        pill = '圆桌讨论';
        break;
      }
      case 'writer_resumable': {
        resumeModel = buildResumeCardModel(ev);
        text = resumeModel.text;
        tone = 'warn';
        pill = resumeModel.isSpin ? '原地打转' : '可续跑';
        break;
      }
      case 'restart_recovery': {
        resumeModel = buildRestartRecoveryCardModel(ev);
        text = resumeModel.text;
        tone = 'warn';
        pill = '上次未完成';
        break;
      }
      default: {
        const fallback = String(ev.summary || ev.text || '').trim();
        if (!fallback) return null;
        text = fallback.slice(0, 140);
      }
    }

    return {
      id: ev.id || `c4b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      type,
      actorId,
      actorName,
      role,
      text,
      tone,
      pill,
      ts: ev.ts || Date.now(),
      ...(resumeModel ? { resume: resumeModel } : {}),
      // 显式标记：纯展示气泡，永不作为命令解析源
      executableCommand: false,
    };
  }

  // ── 3. 角色身份卡（K-LD ⑤–⑧，程序固定位子层 + 当前任务层，与 R9-UI3 口吻卡严格分开）──
  const POSITION_TEMPLATES = Object.freeze({
    leader: {
      roleKey: 'leader',
      roleLabel: '项目经理',
      duty: '听懂用户需求、拆任务并派发给擅长成员，最后核对交付物是不是用户要的。',
      canSee: '用户原话、项目决定记录、最终交付物，以及测试、评审和花费三项结论（不看代码修改过程与返工细节）。',
      canUse: '只读看项目与联网查资料、生成计划卡与任务单、下发交付判定（没有写项目文件的工具）。',
      mustDeliver: '结构化任务单（含目标、验收标准、风格要求）或最终交付判定。',
      outOfScope: '不直接改项目代码，不代替工程师修 bug，不越过用户批准删除文件、超预算或合并发布。',
    },
    writer: {
      roleKey: 'writer',
      roleLabel: '工程师',
      duty: '按任务单完成分给自己的那一块（代码、文案、视觉或数据），自测通过后再提交。',
      canSee: '分配给自己的私有副本文件、本块任务单与用户选定的风格要求（看不到 .env、密钥和主目录）。',
      canUse: '私有副本内读写与搜索、运行测试、网页查资料与截图自查（不能碰副本外的文件）。',
      mustDeliver: '本块完整改动、自测退出码与修改摘要。',
      outOfScope: '不修改其他线独占的文件，不直接写入正式项目目录，不从私聊绕过项目经理私下改活。',
    },
    tester: {
      roleKey: 'tester',
      roleLabel: '测试工程师',
      duty: '独立编写或运行验收测试，只以程序真实退出码判定通不通过。',
      canSee: '任务单的验收标准与最终运行结果（看不到工程师的修改过程与草稿）。',
      canUse: '受控测试沙盒执行测试命令并记录真实退出码与日志。',
      mustDeliver: '客观测试报告（通过数/失败数、真实退出码与失败定位）。',
      outOfScope: '不帮工程师改生产代码，不篡改测试断言放水，不做主观通过结论。',
    },
    reviewer: {
      roleKey: 'reviewer',
      roleLabel: '评审专家',
      duty: '作为与工程师不同厂商的独立角色，按任务单验收标准逐条核查并给出证据。',
      canSee: '只读副本代码/内容、任务单验收标准与测试结果（看不到 .env 与密钥）。',
      canUse: '只读查看副本、运行核验测试或截图对照（不能直接修改正式项目）。',
      mustDeliver: '逐条带证据的评审结论（只报 P1 阻断与 P2 明显缺陷，口味类标「请用户看」）。',
      outOfScope: '不与工程师同厂，不直接代写修改，不跳过红线放行。',
    },
    panelist: {
      roleKey: 'panelist',
      roleLabel: '圆桌讨论成员',
      duty: '在需求或方案拿不准时，独立提出盲写方案并互批找盲点。',
      canSee: '用户需求、项目背景摘要与圆桌议题。',
      canUse: '纯讨论与查证资料（不碰任何项目文件）。',
      mustDeliver: '结构化方案对比、风险点与可验证建议。',
      outOfScope: '不碰项目文件、不直接派发工程师、不按多数票替项目经理拍板。',
    },
  });

  function buildRoleIdentityCard(input = {}) {
    const memberId = String(input.memberId || input.id || 'deepseek').toLowerCase();
    const rawRole = String(input.role || 'writer').toLowerCase();
    const roleKey = POSITION_TEMPLATES[rawRole] ? rawRole : 'writer';
    const pos = POSITION_TEMPLATES[roleKey];
    const a1Card = input.a1Card && typeof input.a1Card === 'object' ? input.a1Card : null;
    const currentTask = input.currentTask && typeof input.currentTask === 'object' ? input.currentTask : null;

    const positionLayer = {
      roleKey: pos.roleKey,
      roleLabel: displayRoleOf((a1Card && a1Card.roleLabel) || pos.roleLabel, pos.roleLabel),
      duty: (a1Card && a1Card.duty) || pos.duty,
      canSee: (a1Card && a1Card.canSee) || pos.canSee,
      canUse: (a1Card && a1Card.canUse) || pos.canUse,
      mustDeliver: (a1Card && a1Card.mustDeliver) || pos.mustDeliver,
      outOfScope: (a1Card && a1Card.outOfScope) || pos.outOfScope,
      programFixed: true,
    };

    const taskLayer = {
      scopeBlock: (a1Card && a1Card.taskBlock) || (currentTask && (currentTask.title || currentTask.block)) || '当前暂无进行中的任务单（开工后由项目经理自动填入）',
      acceptance: (a1Card && a1Card.acceptance) || (currentTask && currentTask.acceptance) || '按项目经理任务单中的验收标准与程序测试退出码核验。',
      styleNote: (a1Card && a1Card.styleNote) || (currentTask && currentTask.styleNote) || '沿用本项目选定的风格要求与决定记录。',
      source: a1Card ? 'a1' : (currentTask ? 'active_plan' : 'standby'),
    };

    return {
      memberId,
      memberName: input.memberName || labelOf(memberId),
      spaceName: input.spaceName || '当前项目',
      positionLayer,
      taskLayer,
      separateFromToneCardNote: '角色身份卡由程序按位子固定下发，AI 不能修改；仅调整聊天语气请前往「成员口吻身份卡」（口吻卡不会覆盖角色卡）。',
    };
  }

  // ── 4. DOM 渲染函数（全量纯文本 textContent，零 innerHTML 注入用户/AI 内容）──
  function makeAvatarEl(id, sizePx) {
    if (root && root.UiLeaderInline && typeof root.UiLeaderInline.makeLogoAvatar === 'function') {
      return root.UiLeaderInline.makeLogoAvatar(id, sizePx);
    }
    const span = document.createElement('span');
    span.className = 'v32-av text-av';
    span.style.width = `${sizePx}px`;
    span.style.height = `${sizePx}px`;
    span.textContent = labelOf(id).slice(0, 2);
    return span;
  }

  function renderPermissionCard(op, handlers = {}) {
    const model = buildPermissionCardModel(op);
    const card = document.createElement('div');
    card.className = `v32-plan c4-perm-card risk-${model.risk.level}${handlers.compact ? ' v32-compact-merge' : ''}`;
    card.dataset.c4Risk = model.risk.level;
    card.dataset.c4OpType = model.facts.opType;

    // 顶栏：标题 + 程序判定的风险色徽章
    const ph = document.createElement('div');
    ph.className = 'v32-ph';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'c4-perm-title-wrap';
    const title = document.createElement('b');
    title.textContent = model.title;
    const riskPill = document.createElement('span');
    riskPill.className = `c4-risk-pill risk-${model.risk.level}`;
    riskPill.textContent = model.risk.badge;
    titleWrap.append(title, riskPill);
    const st = document.createElement('span');
    st.className = 'v32-st';
    st.textContent = '等你确认';
    ph.append(titleWrap, st);
    if (!handlers.compact) card.appendChild(ph);

    // 程序核实的事实区块（AI 不能改）
    const factsBox = document.createElement('div');
    factsBox.className = 'c4-facts-box';
    const factsHd = document.createElement('div');
    factsHd.className = 'c4-facts-hd';
    factsHd.textContent = '程序核实的事实（AI 不可更改）';
    factsBox.appendChild(factsHd);

    model.facts.rows.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'c4-fact-row' + (r.emphasis ? ' emph' : '');
      const k = document.createElement('span');
      k.className = 'c4-fact-k';
      k.textContent = r.label;
      const v = document.createElement('span');
      v.className = 'c4-fact-v';
      v.textContent = r.value;
      row.append(k, v);
      factsBox.appendChild(row);
    });
    if (!handlers.compact) card.appendChild(factsBox);

    // AI 一句话解释
    const reasonBox = document.createElement('div');
    reasonBox.className = 'c4-ai-reason';
    const rLabel = document.createElement('span');
    rLabel.className = 'c4-ai-reason-lbl';
    rLabel.textContent = 'AI 说明的理由：';
    const rText = document.createElement('span');
    rText.className = 'c4-ai-reason-txt';
    rText.textContent = model.aiReason;
    reasonBox.append(rLabel, rText);
    if (!handlers.compact) card.appendChild(reasonBox);

    // 可展开「这是什么意思？」
    const explainBtn = document.createElement('button');
    explainBtn.type = 'button';
    explainBtn.className = 'c4-explain-toggle';
    explainBtn.textContent = '这是什么意思？ ▸';
    const explainBox = document.createElement('div');
    explainBox.className = 'c4-explain-body';
    explainBox.dataset.c4Explain = '1';

    [
      ['点「批准」会怎样：', model.explanation.ifApprove],
      ['点「拒绝」会怎样：', model.explanation.ifReject],
      ['能不能撤销：', model.explanation.undoNote],
    ].forEach(([lbl, txt]) => {
      const p = document.createElement('div');
      p.className = 'c4-explain-line';
      const b = document.createElement('b');
      b.textContent = lbl;
      const s = document.createElement('span');
      s.textContent = txt;
      p.append(b, s);
      explainBox.appendChild(p);
    });

    explainBtn.addEventListener('click', () => {
      const open = explainBox.classList.toggle('open');
      explainBtn.textContent = open ? '收起说明 ▾' : '这是什么意思？ ▸';
    });
    if (handlers.compact) {
      const message = document.createElement('div');
      message.textContent = '交付已检查完毕，可以合并到项目文件夹。';
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = '查看详情';
      explainBox.classList.add('open');
      details.append(summary, ph, factsBox, reasonBox, explainBox);
      card.append(message, details);
    } else {
      card.append(explainBtn, explainBox);
    }

    // 操作按钮
    const pa = document.createElement('div');
    pa.className = 'v32-pa';
    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'v32-btn pri' + (model.risk.level === 'high' ? ' c4-danger-pri' : '');
    approveBtn.textContent = model.approveLabel;
    approveBtn.disabled = Boolean(handlers.disabled);
    approveBtn.addEventListener('click', () => {
      if (typeof handlers.onApprove === 'function') handlers.onApprove(model);
    });

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'v32-btn';
    rejectBtn.textContent = model.rejectLabel;
    rejectBtn.disabled = Boolean(handlers.disabled);
    rejectBtn.addEventListener('click', () => {
      if (typeof handlers.onReject === 'function') handlers.onReject(model);
    });
    pa.append(approveBtn, rejectBtn);
    card.appendChild(pa);

    return card;
  }

  function renderEventBubble(bubble, opts = {}) {
    const el = document.createElement('div');
    el.className = `c4-bubble tone-${bubble.tone || 'info'}`;
    el.dataset.c4BubbleId = bubble.id || '';
    el.dataset.c4EventType = bubble.type || '';

    const who = document.createElement('div');
    who.className = 'v32-who';
    const avBtn = document.createElement('button');
    avBtn.type = 'button';
    avBtn.className = 'c4-member-trigger';
    avBtn.title = `查看 ${bubble.actorName} 的角色身份卡`;
    avBtn.appendChild(makeAvatarEl(bubble.actorId, 20));
    const b = document.createElement('b');
    b.textContent = bubble.actorName;
    avBtn.appendChild(b);
    avBtn.addEventListener('click', () => {
      if (typeof opts.onMemberClick === 'function') {
        opts.onMemberClick(bubble.actorId, bubble.role);
      } else {
        openRoleCardModal({ memberId: bubble.actorId, role: bubble.role });
      }
    });
    who.appendChild(avBtn);

    if (bubble.role) {
      const rtag = document.createElement('span');
      rtag.className = 'v32-tag';
      rtag.textContent = bubble.role;
      who.appendChild(rtag);
    }
    if (bubble.pill) {
      const pill = document.createElement('span');
      pill.className = `c4-pill tone-${bubble.tone || 'info'}`;
      pill.textContent = bubble.pill;
      who.appendChild(pill);
    }

    const body = document.createElement('div');
    body.className = 'c4-bubble-body';
    body.textContent = bubble.text || '';

    el.append(who, body);
    if (bubble.resume && typeof bubble.resume === 'object') {
      el.classList.add('c4-resume-card');
      if (bubble.type === 'restart_recovery') {
        el.classList.add('c4-restart-recovery-card');
        el.dataset.c4RestartRecovery = 'true';
      }
      el.dataset.c4Resume = bubble.resumeState || 'idle';
      appendResumeActions(el, bubble, opts);
    }
    return el;
  }

  // X1/X5：可续跑卡与重启恢复卡的按钮区。状态记在 bubble 上（renderLeaderFeeds 会整片重画，不能只靠 DOM）。
  function appendResumeActions(el, bubble, opts = {}) {
    const model = bubble.resume;
    const state = bubble.resumeState || 'idle';
    const note = document.createElement('div');
    note.className = 'c4-resume-note';
    el.appendChild(note);
    const finish = (st, msg) => {
      bubble.resumeState = st;
      bubble.resumeMessage = msg || '';
      el.dataset.c4Resume = st;
      note.textContent = msg || '';
      if (actions) actions.remove();
    };
    if (state === 'resumed' || state === 'stopped') {
      note.textContent = bubble.resumeMessage || '';
      return;
    }
    const isRestartRecovery = bubble.type === 'restart_recovery';
    if (!model.canResume && !isRestartRecovery) return;
    const actions = document.createElement('div');
    actions.className = 'v32-pa c4-resume-actions';
    const goBtn = model.canResume ? document.createElement('button') : null;
    if (goBtn) {
      goBtn.type = 'button';
      goBtn.className = 'v32-btn pri';
      goBtn.dataset.c4ResumeGo = 'true';
      goBtn.textContent = model.approveLabel;
    }
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'v32-btn';
    stopBtn.dataset.c4ResumeStop = 'true';
    stopBtn.textContent = model.rejectLabel;
    if (goBtn) {
      goBtn.addEventListener('click', async () => {
        if (bubble.resumeState === 'pending') return;
        bubble.resumeState = 'pending';
        goBtn.disabled = true;
        stopBtn.disabled = true;
        note.textContent = '正在带着上次的进度接着做…';
        let res = null;
        try {
          res = typeof opts.onResume === 'function' ? await opts.onResume(model, bubble) : null;
        } catch (err) {
          res = { ok: false, detail: err && err.message ? err.message : '续跑没有成功。' };
        }
        if (res && res.ok) {
          finish('resumed', res.detail || '已接着做，进度会在群里更新。');
        } else {
          bubble.resumeState = 'idle';
          goBtn.disabled = false;
          stopBtn.disabled = false;
          note.textContent = (res && (res.detail || res.error)) || '续跑没有成功，已改的文件还在，可以再点一次。';
        }
      });
    }
    stopBtn.addEventListener('click', () => {
      if (bubble.resumeState === 'pending') return;
      try { if (typeof opts.onStop === 'function') opts.onStop(model, bubble); } catch (_) { /* 先停/先不管只是不再续，不报错 */ }
      finish('stopped', model.stopNote);
    });
    if (goBtn) actions.append(goBtn, stopBtn);
    else actions.append(stopBtn);
    el.appendChild(actions);
    if (state === 'idle' && bubble.resumeMessage) note.textContent = bubble.resumeMessage;
  }

  function renderEscalationReceiptBubble(receipt = {}, handlers = {}) {
    const status = receipt.status || (receipt.reported === false ? 'queued_for_leader' : 'reported');
    const wrap = document.createElement('div');
    wrap.className = `c4-receipt-bubble status-${status}`;
    wrap.dataset.c4ReceiptId = receipt.receiptId || receipt.backlogId || '';
    wrap.dataset.c4ReceiptStatus = status;

    const hd = document.createElement('div');
    hd.className = 'c4-receipt-hd';
    const badge = document.createElement('span');
    badge.className = `c4-pill tone-${status === 'auto_approved' ? 'ok' : (status === 'conflict' || status === 'queued_for_leader') ? 'warn' : 'info'}`;
    badge.textContent = status === 'kept' ? '已保留早先决定' : status === 'replanned' ? '新任务单待确认' : status === 'auto_approved'
      ? '项目经理已批继续修改'
      : status === 'conflict'
        ? '与早先决定冲突'
        : status === 'queued_for_leader'
          ? '已记入项目待办'
          : '已转告项目经理';
    const meta = document.createElement('span');
    meta.className = 'c4-receipt-meta';
    meta.textContent = `来自 ${labelOf(receipt.memberId)} 私聊`;
    hd.append(badge, meta);
    wrap.appendChild(hd);

    const body = document.createElement('div');
    body.className = 'c4-receipt-body';
    body.textContent = status === 'queued_for_leader'
      ? `${receipt.message || '项目经理还没接上，这条先记下了'}：${receipt.summary || receipt.userWords || ''}`
      : (receipt.summary || receipt.userWords || '已将你的要求交给项目经理确认。');
    wrap.appendChild(body);

    const note = document.createElement('div');
    note.className = 'c4-receipt-note';
    note.textContent = status === 'auto_approved'
      ? '已记入决定记录，该成员按新要求继续改，不重出计划。'
      : status === 'conflict'
        ? (receipt.conflictDetail || '该要求与早先决定或其他模块冲突，请确认后继续。')
        : status === 'queued_for_leader'
          ? '原话已存进项目待办，项目经理接通后会自动转交。'
          : '成员不会从私聊直接改文件，由项目经理核对后给出回执。';
    wrap.appendChild(note);

    if (status === 'conflict') {
      const actions = document.createElement('div');
      actions.className = 'v32-pa';
      const replaceBtn = document.createElement('button');
      replaceBtn.type = 'button';
      replaceBtn.className = 'v32-btn pri';
      replaceBtn.textContent = receipt.needsReplan ? '交给项目经理调整分工' : '按新要求替换旧决定';
      replaceBtn.addEventListener('click', () => {
        if (typeof handlers.onResolveConflict === 'function') handlers.onResolveConflict('replace', receipt);
      });
      const keepBtn = document.createElement('button');
      keepBtn.type = 'button';
      keepBtn.className = 'v32-btn';
      keepBtn.textContent = '保留早先决定';
      keepBtn.addEventListener('click', () => {
        if (typeof handlers.onResolveConflict === 'function') handlers.onResolveConflict('keep', receipt);
      });
      actions.append(replaceBtn, keepBtn);
      wrap.appendChild(actions);
    }

    return wrap;
  }

  // ── 角色身份卡弹窗 ────────────────────────────────────────────────
  let activeRoleModal = null;

  function closeRoleCardModal() {
    if (activeRoleModal && activeRoleModal.parentNode) {
      activeRoleModal.parentNode.removeChild(activeRoleModal);
    }
    activeRoleModal = null;
  }

  function openRoleCardModal(input = {}) {
    if (typeof document === 'undefined') return null;
    closeRoleCardModal();
    const cardData = buildRoleIdentityCard(input);

    const overlay = document.createElement('div');
    overlay.className = 'c4-modal-backdrop';
    overlay.id = 'c4-role-modal';
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeRoleCardModal();
    });

    const box = document.createElement('div');
    box.className = 'c4-role-card';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', `${cardData.memberName} 角色身份卡`);

    const top = document.createElement('div');
    top.className = 'c4-role-hd';
    top.appendChild(makeAvatarEl(cardData.memberId, 34));
    const titleCol = document.createElement('div');
    titleCol.className = 'c4-role-title';
    const h3 = document.createElement('h3');
    h3.textContent = cardData.memberName;
    const sub = document.createElement('div');
    sub.className = 'c4-role-sub';
    sub.textContent = `${cardData.positionLayer.roleLabel}（${cardData.spaceName}，只读）`;
    titleCol.append(h3, sub);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'c4-close-btn';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', '关闭角色身份卡');
    closeBtn.addEventListener('click', closeRoleCardModal);
    top.append(titleCol, closeBtn);
    box.appendChild(top);

    const sec1 = document.createElement('div');
    sec1.className = 'c4-role-sec';
    const s1Title = document.createElement('div');
    s1Title.className = 'c4-role-sec-title';
    s1Title.textContent = '一、位子层（程序固定，AI 不能改）';
    sec1.appendChild(s1Title);

    [
      ['职责', cardData.positionLayer.duty],
      ['能看到什么', cardData.positionLayer.canSee],
      ['能用什么工具', cardData.positionLayer.canUse],
      ['交出什么', cardData.positionLayer.mustDeliver],
      ['不归你管', cardData.positionLayer.outOfScope],
    ].forEach(([k, v]) => {
      const row = document.createElement('div');
      row.className = 'c4-role-row';
      const rk = document.createElement('span');
      rk.className = 'c4-role-k';
      rk.textContent = k;
      const rv = document.createElement('span');
      rv.className = 'c4-role-v';
      rv.textContent = v;
      row.append(rk, rv);
      sec1.appendChild(row);
    });
    box.appendChild(sec1);

    const sec2 = document.createElement('div');
    sec2.className = 'c4-role-sec';
    const s2Title = document.createElement('div');
    s2Title.className = 'c4-role-sec-title';
    s2Title.textContent = '二、这次的活（来自任务单）';
    sec2.appendChild(s2Title);

    [
      ['当前负责块', cardData.taskLayer.scopeBlock],
      ['验收标准', cardData.taskLayer.acceptance],
      ['风格要求', cardData.taskLayer.styleNote],
    ].forEach(([k, v]) => {
      const row = document.createElement('div');
      row.className = 'c4-role-row';
      const rk = document.createElement('span');
      rk.className = 'c4-role-k';
      rk.textContent = k;
      const rv = document.createElement('span');
      rv.className = 'c4-role-v';
      rv.textContent = v;
      row.append(rk, rv);
      sec2.appendChild(row);
    });
    box.appendChild(sec2);

    const foot = document.createElement('div');
    foot.className = 'c4-role-foot';
    foot.textContent = cardData.separateFromToneCardNote;
    box.appendChild(foot);

    overlay.appendChild(box);
    document.body.appendChild(overlay);
    activeRoleModal = overlay;
    return overlay;
  }

  return {
    MEMBER_LABELS,
    ROLE_DISPLAY_LABELS,
    OP_TYPE_LABELS,
    POSITION_TEMPLATES,
    labelOf,
    displayRoleOf,
    normalizeOpType,
    classifyPermissionRisk,
    buildPermissionCardModel,
    buildResumeCardModel,
    buildRestartRecoveryCardModel,
    fmtYuan,
    summarizeEventToBubble,
    buildRoleIdentityCard,
    renderPermissionCard,
    renderEventBubble,
    renderEscalationReceiptBubble,
    openRoleCardModal,
    closeRoleCardModal,
  };
});
