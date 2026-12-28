import {
  BrainIcon,
  ClockIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlugIcon,
  RadioIcon,
  Settings2Icon,
} from 'lucide-react';
import { useState } from 'react';
import { ImVoiceHub } from '@/components/hubs/ImVoiceHub';
import { MemoryHub } from '@/components/hubs/MemoryHub';
import { PluginHub } from '@/components/hubs/PluginHub';
import { SystemHub } from '@/components/hubs/SystemHub';
import { TimerHub } from '@/components/hubs/TimerHub';
import { Button } from '@/components/ui/button';
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog';
import { useFriday } from '@/lib/friday-store';

const PLUGIN_HUB_FULLSCREEN_KEY = 'friday.pluginHub.fullscreen';

function readPluginHubFullscreen(): boolean {
  try {
    return window.localStorage.getItem(PLUGIN_HUB_FULLSCREEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function HubShellDialog() {
  const { activeHub, setActiveHub } = useFriday();
  const [pluginFullscreen, setPluginFullscreen] = useState<boolean>(readPluginHubFullscreen);

  const togglePluginFullscreen = () => {
    setPluginFullscreen(prev => {
      const next = !prev;
      try {
        window.localStorage.setItem(PLUGIN_HUB_FULLSCREEN_KEY, next ? '1' : '0');
      } catch {
        // ignore storage restrictions
      }
      return next;
    });
  };

  return (
    <>
      <Dialog open={activeHub === 'memory'} onOpenChange={open => { if (!open) setActiveHub(null); }}>
        <DialogPopup
          id="memory-hub-dialog"
          className="h-[min(84dvh,780px)] max-w-5xl max-sm:h-[88dvh]"
          closeProps={{ 'aria-label': '关闭窗口' }}
          finalFocus={() => document.getElementById('open-memory-hub-top')}
        >
          <DialogHeader className="shrink-0 flex-row items-center justify-between gap-2 pe-12">
            <DialogTitle className="flex items-center gap-2 text-base">
              <BrainIcon className="size-4 text-amber-500" />
              <span>全息记忆与笔记本</span>
            </DialogTitle>
          </DialogHeader>
          <div
            data-slot="dialog-panel"
            className="flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-6 pt-1"
          >
            <MemoryHub />
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={activeHub === 'timer'} onOpenChange={open => { if (!open) setActiveHub(null); }}>
        <DialogPopup
          id="timer-hub-dialog"
          className="h-[min(84dvh,780px)] max-w-4xl max-sm:h-[88dvh]"
          closeProps={{ 'aria-label': '关闭窗口' }}
          finalFocus={() => document.getElementById('open-timer-hub-top')}
        >
          <DialogHeader className="shrink-0 flex-row items-center justify-between gap-2 pe-12">
            <DialogTitle className="flex items-center gap-2 text-base">
              <ClockIcon className="size-4" />
              <span>定时与目标</span>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <TimerHub />
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <Dialog open={activeHub === 'plugin'} onOpenChange={open => { if (!open) setActiveHub(null); }}>
        <DialogPopup
          id="plugin-hub-dialog"
          viewportClassName={
            pluginFullscreen
              ? 'grid-rows-[1fr] p-0 max-sm:grid-rows-[1fr] max-sm:p-0 max-sm:pt-0'
              : undefined
          }
          className={
            pluginFullscreen
              ? 'row-start-1 h-dvh w-screen max-w-none rounded-none border-0 before:hidden max-sm:h-dvh'
              : 'h-[min(84dvh,780px)] max-w-6xl max-sm:h-[88dvh]'
          }
          closeProps={{ 'aria-label': '关闭窗口' }}
          finalFocus={() => document.getElementById('open-plugin-hub-top')}
        >
          <DialogHeader
            className={
              pluginFullscreen
                ? 'shrink-0 flex-row items-center justify-between gap-2 py-3 ps-5 pe-12'
                : 'shrink-0 flex-row items-center justify-between gap-2 pe-12'
            }
          >
            <DialogTitle className="flex items-center gap-2 text-base">
              <PlugIcon className="size-4" />
              <span>应用与插件</span>
            </DialogTitle>
            <Button
              id="plugin-hub-fullscreen-toggle"
              type="button"
              size="xs"
              variant="ghost"
              className="gap-1.5 text-muted-foreground hover:text-foreground"
              aria-label={pluginFullscreen ? '退出全屏' : '全屏展示'}
              aria-pressed={pluginFullscreen}
              title={pluginFullscreen ? '还原窗口大小' : '全屏展示插件面板'}
              onClick={togglePluginFullscreen}
            >
              {pluginFullscreen ? <Minimize2Icon className="size-3.5" /> : <Maximize2Icon className="size-3.5" />}
              <span className="max-sm:hidden">{pluginFullscreen ? '还原窗口' : '全屏'}</span>
            </Button>
          </DialogHeader>
          <div
            data-slot="dialog-panel"
            className={
              pluginFullscreen
                ? 'flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-4 pt-1 max-sm:px-3 max-sm:pb-3'
                : 'flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-6 pt-1 max-sm:px-4 max-sm:pb-4'
            }
          >
            <PluginHub />
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={activeHub === 'im'} onOpenChange={open => { if (!open) setActiveHub(null); }}>
        <DialogPopup
          id="im-hub-dialog"
          className="h-[min(84dvh,780px)] max-w-4xl max-sm:h-[88dvh]"
          closeProps={{ 'aria-label': '关闭窗口' }}
          finalFocus={() => document.getElementById('open-im-hub-top')}
        >
          <DialogHeader className="shrink-0 flex-row items-center justify-between gap-2 pe-12">
            <DialogTitle className="flex items-center gap-2 text-base">
              <RadioIcon className="size-4" />
              <span>IM 与声纹</span>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <ImVoiceHub />
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <Dialog open={activeHub === 'system'} onOpenChange={open => { if (!open) setActiveHub(null); }}>
        <DialogPopup
          id="system-hub-dialog"
          className="h-[min(84dvh,780px)] max-w-5xl max-sm:h-[88dvh]"
          closeProps={{ 'aria-label': '关闭窗口' }}
          finalFocus={() => document.getElementById('open-system-hub-top')}
        >
          <DialogHeader className="shrink-0 flex-row items-center justify-between gap-2 pe-12">
            <DialogTitle className="flex items-center gap-2 text-base">
              <Settings2Icon className="size-4" />
              <span>系统底座</span>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <SystemHub />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
