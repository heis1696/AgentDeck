import { useCallback, useEffect, useRef } from 'react'
import {
  isValidPublishedPermission,
  matchesPermissionDecision,
  permissionKey,
  samePermissionIdentity,
  sanitizePermissionDecision,
  type PermissionDecision,
  type PermissionReply,
  type PublishedPermission
} from '../../../shared/permission'
import { bridge } from '../api'
import { useTaskScopedState } from './taskDrafts'

type State = {
  requests: PublishedPermission[]
  answering: string | null
  error: { key: string; message: string } | null
  loadError: string | null
  notice: string | null
}
const describe = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

export function usePermissions(taskId: string) {
  const [state, setState] = useTaskScopedState<State>(taskId, () => ({ requests: [], answering: null, error: null, loadError: null, notice: null }))
  const readSequence = useRef(0)
  const inFlight = useRef(new Set<string>())
  const settledRef = useRef<Set<string> | null>(null)
  const permission = state.requests[0] ?? null

  const refreshPermissions = useCallback(async () => {
    if (!bridge.tasks.pendingPermissions) return
    const sequence = ++readSequence.current
    try {
      const requests = await bridge.tasks.pendingPermissions(taskId)
      if (!Array.isArray(requests)) throw new Error('待审批快照格式无效')
      const active = requests.filter((request) => isValidPublishedPermission(request) && !request.resolution && !settledRef.current?.has(permissionKey(request)))
      if (sequence === readSequence.current) {
        setState((current) => ({
          ...current,
          requests: active,
          error: current.error && active.some((request) => permissionKey(request) === current.error?.key) ? current.error : null,
          loadError: null
        }))
      }
    } catch (cause) {
      if (sequence === readSequence.current) setState((current) => ({ ...current, loadError: `读取待审批请求失败：${describe(cause)}` }))
    }
  }, [taskId, setState])

  useEffect(() => {
    const settled = new Set<string>()
    settledRef.current = settled
    const off = bridge.tasks.onPermission((id, request) => {
      if (id !== taskId || !isValidPublishedPermission(request)) return
      const key = permissionKey(request)
      if (request.resolution) settled.add(key)
      else if (settled.has(key)) return
      ++readSequence.current
      setState((current) => {
        const wasPresent = current.requests.some((item) => samePermissionIdentity(item, request))
        const requests = request.resolution
          ? current.requests.filter((item) => !samePermissionIdentity(item, request))
          : current.requests.some((item) => samePermissionIdentity(item, request))
            ? current.requests.map((item) => samePermissionIdentity(item, request) ? request : item)
            : [...current.requests, request]
        const notice = !wasPresent && request.resolution ? current.notice : request.resolution === 'expired' ? '权限请求已超时并拒绝。'
          : request.resolution === 'cancelled' || request.resolution === 'invalidated' ? '权限请求已失效。' : null
        return {
          ...current,
          requests,
          error: current.error && requests.some((item) => permissionKey(item) === current.error?.key) ? current.error : null,
          notice
        }
      })
      void refreshPermissions()
    })
    const offSidecar = bridge.sidecar.onStatus((snapshot) => { if (snapshot.status === 'ready') void refreshPermissions() })
    void refreshPermissions()
    return () => {
      ++readSequence.current
      if (settledRef.current === settled) settledRef.current = null
      off()
      offSidecar()
    }
  }, [taskId, setState, refreshPermissions])

  const answerPermission = async (decision: PermissionDecision) => {
    if (!permission || !isValidPublishedPermission(permission)) return
    const request = permission
    const key = permissionKey(request)
    const flightKey = `${taskId}:${key}`
    if (inFlight.current.has(flightKey)) return
    const cleanDecision = sanitizePermissionDecision(decision)
    if (!matchesPermissionDecision(request.options, cleanDecision)) return
    if (Number.isFinite(request.expiresAt) && request.expiresAt <= Date.now()) {
      await refreshPermissions()
      return
    }
    const activeSettled = settledRef.current
    inFlight.current.add(flightKey)
    setState((current) => ({ ...current, answering: key, error: null, notice: null }))
    try {
      const reply: PermissionReply = { brokerId: request.brokerId, requestToken: request.requestToken, decision: cleanDecision }
      const result = await bridge.tasks.respondPermission(reply)
      if (activeSettled !== settledRef.current) return
      if (!result.ok) {
        setState((current) => current.requests.some((item) => samePermissionIdentity(item, request))
          ? { ...current, error: { key, message: result.error ?? '权限回复失败，请重试。' } }
          : current)
        await refreshPermissions()
      } else {
        ++readSequence.current
        if (activeSettled && settledRef.current === activeSettled) activeSettled.add(key)
        setState((current) => ({ ...current, requests: current.requests.filter((item) => !samePermissionIdentity(item, request)) }))
      }
    } catch (cause) {
      setState((current) => current.requests.some((item) => samePermissionIdentity(item, request))
        ? { ...current, error: { key, message: `权限回复失败：${describe(cause)}` } }
        : current)
    } finally {
      inFlight.current.delete(flightKey)
      setState((current) => ({ ...current, answering: current.answering === key ? null : current.answering }))
    }
  }

  return {
    permission,
    permissionCount: state.requests.length,
    permissionBusy: !!permission && state.answering === permissionKey(permission),
    permissionError: state.error?.message ?? state.loadError,
    permissionNotice: state.notice,
    refreshPermissions,
    answerPermission
  }
}
