import { useEffect, useState } from 'react'
import { fetchHealth } from '../api/health.api.js'

export const HEALTH_STATUS = {
  CHECKING: 'checking',
  CONNECTED: 'connected',
  UNAVAILABLE: 'unavailable',
}

const CHECKING = { status: HEALTH_STATUS.CHECKING, timestamp: null }

export function useBackendHealth() {
  const [health, setHealth] = useState(CHECKING)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    // Cancels the request if the component unmounts or a new check starts.
    const controller = new AbortController()

    async function checkHealth() {
      try {
        const { timestamp } = await fetchHealth(controller.signal)

        if (!controller.signal.aborted) {
          setHealth({ status: HEALTH_STATUS.CONNECTED, timestamp })
        }
      } catch {
        if (!controller.signal.aborted) {
          setHealth({ status: HEALTH_STATUS.UNAVAILABLE, timestamp: null })
        }
      }
    }

    checkHealth()

    return () => controller.abort()
  }, [attempt])

  function recheck() {
    setHealth(CHECKING)
    setAttempt((current) => current + 1)
  }

  return { ...health, recheck }
}