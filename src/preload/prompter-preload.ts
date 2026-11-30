// Preload for the teleprompter's own page (sandboxed, contextIsolation). Exposes window.stagePrompter.
// A script, not a module: sandboxed preloads have no `exports`, and can't load src/shared, so the
// channel prefix is spelled out here. It must match PROMPTER_PREFIX in src/shared/contract.ts.
{
  type PrompterApi = import('../shared/contract').PrompterApi
  type PrompterState = import('../shared/contract').PrompterState
  type PrompterHover = import('../shared/contract').PrompterHover
  type PrompterCommands = import('../shared/contract').PrompterCommands
  const { contextBridge, ipcRenderer }: typeof import('electron') = require('electron')

  const PREFIX = 'stage-prompter:'
  const command =
    <K extends keyof PrompterCommands>(name: K) =>
    (...args: PrompterCommands[K]) =>
      ipcRenderer.send(PREFIX + name, ...args)
  const listen = <T>(name: string, listener: (value: T) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, value: T) => listener(value)
    ipcRenderer.on(PREFIX + name, handler)
    return () => void ipcRenderer.removeListener(PREFIX + name, handler)
  }

  const api: PrompterApi = {
    getState: () => ipcRenderer.invoke(PREFIX + 'getState'),
    onState: (listener) => listen<PrompterState>('state', listener),
    onStep: (listener) => listen<1 | -1>('step', listener),
    onHover: (listener) => listen<PrompterHover>('hover', listener),
    setNotes: command('setNotes'),
    setSource: command('setSource'),
    setUrl: command('setUrl'),
    setOpacity: command('setOpacity'),
    setTextSize: command('setTextSize'),
    startDrag: command('startDrag'),
    dragOption: command('dragOption'),
    endDrag: command('endDrag'),
    edit: command('edit'),
    done: command('done'),
  }

  contextBridge.exposeInMainWorld('stagePrompter', api)
}
