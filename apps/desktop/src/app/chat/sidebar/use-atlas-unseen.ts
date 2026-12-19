import { useEffect } from 'react'

import { useStore } from '@nanostores/react'

import { $atlasUnseen, refreshAtlasUnseen } from '@/store/atlas-unseen'

/** Polls the quiet Atlas unseen counter shared by both sidebar implementations. */
export function useAtlasUnseen(): number {
  const count = useStore($atlasUnseen)
  useEffect(() => {
    void refreshAtlasUnseen()
    const timer = window.setInterval(() => void refreshAtlasUnseen(), 30000)
    const onSeen = () => void refreshAtlasUnseen()
    window.addEventListener('atlas:seen', onSeen)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('atlas:seen', onSeen)
    }
  }, [])
  return count
}
