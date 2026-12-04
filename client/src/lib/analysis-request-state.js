export function isCurrentAnalysisRequest(currentKey, requestKey) {
  return typeof currentKey === 'string' && currentKey === requestKey
}

export function createOperationTracker(onBusyChange) {
  const active = new Set()
  return (token, isBusy) => {
    if (isBusy) active.add(token)
    else active.delete(token)
    onBusyChange(active.size > 0)
  }
}
