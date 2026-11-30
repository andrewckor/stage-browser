import type { PrompterApi, StageApi } from '../shared/contract'

declare global {
  interface Window {
    stage?: StageApi
    stagePrompter?: PrompterApi
  }
}

export {}
