export const epoch = Date.UTC(2026, 11, 30, 0)

export function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

export function permission(key, kind = 'permission', options = []) {
  return {
    key, kind, title: key, taskId: `task-${key}`, createdAt: epoch,
    request: {
      brokerId: 'fake-broker', requestToken: `occurrence-${key}`,
      toolName: '写入测试文件', reason: '验证审批', riskLevel: 'medium',
      requestedAt: epoch, expiresAt: epoch + 600_000,
      options: options.length ? options : [
        { optionId: 'once', name: '允许一次', response: { decision: 'allow' } },
        { optionId: 'invalid', name: '无效授权', response: { decision: 'allow', scope: 'unknown' } }
      ]
    }
  }
}

export function question(key, disabled = false, options = [{ label: 'JSON' }, { label: 'CSV' }]) {
  return {
    key, kind: 'question', title: key, taskId: `task-${key}`, createdAt: epoch, disabled,
    question: {
      questionId: `question-${key}`, status: 'pending', createdAt: epoch,
      questions: [{ question: '选择报告格式', options, allowCustom: true }]
    }
  }
}

export function account(id, remainingPercent, { window = {}, ...override } = {}) {
  return {
    id, provider: 'codex', source: 'local-cli', status: 'ok', label: id,
    quota: {
      checkedAt: epoch, quality: 'valid',
      windows: [{ id: '5h', label: '5h', remainingPercent, usedPercent: null, ...window }]
    },
    ...override
  }
}
