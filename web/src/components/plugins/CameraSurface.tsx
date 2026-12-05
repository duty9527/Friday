import { errorText } from '@friday/web/shared/format.js';
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BookmarkCheckIcon,
  CameraIcon,
  ClockIcon,
  DownloadIcon,
  FilmIcon,
  HardDriveIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  VideoIcon,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmActionDialog } from '@/components/shared/ConfirmActionDialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useFriday } from '@/lib/friday-store';

interface CameraItemView {
  id: string;
  name: string;
  host: string;
  rtspPort: number;
  onvifPort: number;
  username: string;
  hasPassword: boolean;
  mainPath: string;
  subPath: string;
  enabled: boolean;
  record: boolean;
}

interface RecordingItemView {
  cameraId: string;
  bucket: 'raw' | 'saved';
  relPath: string;
  date: string;
  filename: string;
  sizeBytes: number;
  mtimeMs: number;
  recordingActive: boolean;
  playUrl: string;
  downloadUrl: string;
}

interface PresetItemView {
  token: string;
  name: string;
  x: number | null;
  y: number | null;
}

interface CameraDashboardPayload {
  updatedAt?: number;
  config: {
    storageDir: string;
    maxStorageGb: number;
    minFreeGb: number;
    segmentSeconds: number;
    go2rtcUrl: string;
    visionModel: string;
    defaultCameraId: string;
    cameras: CameraItemView[];
  };
  selectedCamera: CameraItemView | null;
  online: boolean | null;
  onvifInfo?: {
    manufacturer?: string;
    model?: string;
    firmwareVersion?: string;
    serialNumber?: string;
    hardwareId?: string;
  } | null;
  onvifTime?: {
    dateTimeType?: string;
    timeZone?: string;
    utcIso?: string | null;
  } | null;
  presets?: PresetItemView[];
  go2rtc: {
    running: boolean;
    streamCount: number;
    streams: string[];
  };
  recorder: {
    running?: boolean;
    updatedAt?: number;
    lastNtpSyncAt?: number | null;
    cameras?: Record<string, { active?: boolean; source?: string; restartCount?: number; lastError?: string | null }>;
  } | null;
  storage: {
    storageDir: string;
    rawBytes: number;
    savedBytes: number;
    totalBytes: number;
    maxBytes: number;
    maxStorageGb: number;
    minFreeGb: number;
    fsFreeBytes: number | null;
    fsTotalBytes: number | null;
    rawCount: number;
    savedCount: number;
  };
  streamUrls: {
    liveSubUrl: string;
    liveMainUrl: string;
    snapshotUrl: string;
  } | null;
  recordings: {
    dates: string[];
    raw: RecordingItemView[];
    saved: RecordingItemView[];
  };
}

function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '--';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function formatTime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '--';
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export default function CameraSurface() {
  const { api } = useFriday();

  const [tab, setTab] = useState<'live' | 'recordings' | 'config'>('live');
  const [data, setData] = useState<CameraDashboardPayload | null>(null);
  const [selectedCamId, setSelectedCamId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState('');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Live view state
  const [liveMode, setLiveMode] = useState<'sub' | 'main' | 'snapshot'>('sub');
  const [snapNonce, setSnapNonce] = useState(0);
  const [liveNonce, setLiveNonce] = useState(0);

  // AI vision analysis state
  const [analyzePrompt, setAnalyzePrompt] = useState(
    '请用中文简明描述当前监控画面中的主要场景、人物/宠物/物品状态及有无异常。',
  );
  const [analysisResult, setAnalysisResult] = useState<{ text: string; model?: string; at?: number } | null>(null);

  // PTZ presets state
  const [presetName, setPresetName] = useState('');

  // Recordings state
  const [recBucket, setRecBucket] = useState<'raw' | 'saved'>('raw');
  const [recDate, setRecDate] = useState('');
  const [recItems, setRecItems] = useState<RecordingItemView[]>([]);
  const [activeRec, setActiveRec] = useState<RecordingItemView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RecordingItemView | null>(null);

  // Config editor state
  const [cfgStorageDir, setCfgStorageDir] = useState('/mnt/data/camera');
  const [cfgMaxGb, setCfgMaxGb] = useState('75');
  const [cfgMinFreeGb, setCfgMinFreeGb] = useState('10');
  const [cfgSegMin, setCfgSegMin] = useState('10');
  const [cfgVisionModel, setCfgVisionModel] = useState('gemini-3.8-flash');
  const [camFormId, setCamFormId] = useState('living-room');
  const [camFormName, setCamFormName] = useState('客厅摄像头');
  const [camFormHost, setCamFormHost] = useState('');
  const [camFormRtspPort, setCamFormRtspPort] = useState('554');
  const [camFormOnvifPort, setCamFormOnvifPort] = useState('2020');
  const [camFormUser, setCamFormUser] = useState('admin');
  const [camFormPass, setCamFormPass] = useState('');
  const [camFormEnabled, setCamFormEnabled] = useState(true);
  const [camFormRecord, setCamFormRecord] = useState(true);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const callCamera = useCallback(
    async <T,>(action: string, args: Record<string, unknown> = {}) => {
      return api<{ ok: boolean; message: string; data?: T }>('/api/plugin-run', {
        plugin: 'camera',
        action,
        args,
      });
    },
    [api],
  );

  const applyDashboard = useCallback((d: CameraDashboardPayload, syncForm = false) => {
    setData(d);
    if (d.selectedCamera && !selectedCamId) {
      setSelectedCamId(d.selectedCamera.id);
    }
    if (syncForm) {
      setCfgStorageDir(d.config.storageDir || '/mnt/data/camera');
      setCfgMaxGb(String(d.config.maxStorageGb ?? 75));
      setCfgMinFreeGb(String(d.config.minFreeGb ?? 10));
      setCfgSegMin(String(Math.max(1, Math.round((d.config.segmentSeconds ?? 600) / 60))));
      setCfgVisionModel(d.config.visionModel || 'gemini-3.8-flash');
      if (d.selectedCamera) {
        setCamFormId(d.selectedCamera.id);
        setCamFormName(d.selectedCamera.name);
        setCamFormHost(d.selectedCamera.host);
        setCamFormRtspPort(String(d.selectedCamera.rtspPort));
        setCamFormOnvifPort(String(d.selectedCamera.onvifPort));
        setCamFormUser(d.selectedCamera.username);
        setCamFormPass('');
        setCamFormEnabled(d.selectedCamera.enabled);
        setCamFormRecord(d.selectedCamera.record);
      }
    }
  }, [selectedCamId]);

  const loadDashboard = useCallback(
    async (live = false, syncForm = false, camIdOverride?: string) => {
      const targetCam = camIdOverride ?? (selectedCamId || undefined);
      setBusyAction(live ? 'refresh-live' : 'refresh');
      try {
        const res = await callCamera<CameraDashboardPayload>('dashboard', {
          live,
          ...(targetCam ? { cameraId: targetCam } : {}),
        });
        if (!mountedRef.current) return;
        if (!res.ok || !res.data) {
          setNotice({ tone: 'err', text: res.message || '读取监控看板失败' });
          return;
        }
        applyDashboard(res.data, syncForm);
        const initialRecs = recBucket === 'saved' ? res.data.recordings.saved : res.data.recordings.raw;
        setRecItems(initialRecs);
        if (!recDate && res.data.recordings.dates.length > 0) {
          setRecDate(res.data.recordings.dates[0]!);
        }
      } catch (err) {
        if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setBusyAction('');
        }
      }
    },
    [applyDashboard, callCamera, recBucket, recDate, selectedCamId],
  );

  useEffect(() => {
    void loadDashboard(false, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadRecordings = useCallback(
    async (bucket: 'raw' | 'saved', date: string, camId?: string) => {
      const targetCam = camId || selectedCamId || data?.selectedCamera?.id;
      if (!targetCam) return;
      setBusyAction('recordings');
      try {
        const res = await callCamera<{ items: RecordingItemView[]; dates: string[] }>('recordings', {
          cameraId: targetCam,
          bucket,
          ...(bucket === 'raw' && date ? { date } : {}),
          limit: 150,
        });
        if (!mountedRef.current) return;
        if (res.ok && res.data) {
          setRecItems(res.data.items);
          setActiveRec(prev => {
            if (prev && res.data!.items.some(i => i.relPath === prev.relPath && i.bucket === prev.bucket)) {
              return res.data!.items.find(i => i.relPath === prev.relPath && i.bucket === prev.bucket) ?? null;
            }
            return res.data!.items[0] ?? null;
          });
        } else {
          setNotice({ tone: 'err', text: res.message || '加载录像列表失败' });
        }
      } catch (err) {
        if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
      } finally {
        if (mountedRef.current) setBusyAction('');
      }
    },
    [callCamera, data?.selectedCamera?.id, selectedCamId],
  );

  const handleCameraSwitch = (id: string) => {
    setSelectedCamId(id);
    setActiveRec(null);
    void loadDashboard(false, true, id);
  };

  const handleSnapshot = async () => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('snapshot');
    setNotice(null);
    try {
      const res = await callCamera<{ stagedFileName?: string }>('snapshot', {
        cameraId: camId,
        quality: liveMode === 'sub' ? 'sub' : 'main',
        stageFile: true,
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.ok) {
        setLiveMode('snapshot');
        setSnapNonce(n => n + 1);
      }
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleAnalyze = async (e?: FormEvent) => {
    e?.preventDefault();
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('analyze');
    setNotice(null);
    try {
      const res = await callCamera<{ analysis?: string; model?: string; analyzedAt?: number }>('analyze', {
        cameraId: camId,
        prompt: analyzePrompt.trim() || undefined,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.data?.analysis) {
        setAnalysisResult({
          text: res.data.analysis,
          model: res.data.model,
          at: res.data.analyzedAt,
        });
      } else {
        setNotice({ tone: 'err', text: res.message || 'AI 看图分析失败' });
      }
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handlePtz = async (direction: 'left' | 'right' | 'up' | 'down' | 'stop') => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction(`ptz:${direction}`);
    try {
      const res = await callCamera('ptz', {
        cameraId: camId,
        direction,
        speed: 0.45,
        durationMs: 450,
      });
      if (!mountedRef.current) return;
      if (!res.ok) setNotice({ tone: 'err', text: res.message });
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleGotoPreset = async (token: string) => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction(`preset:${token}`);
    try {
      const res = await callCamera('presets', { cameraId: camId, op: 'goto', presetToken: token });
      if (mountedRef.current) setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSavePreset = async (e: FormEvent) => {
    e.preventDefault();
    const camId = data?.selectedCamera?.id;
    if (!camId || !presetName.trim()) return;
    setBusyAction('preset:save');
    try {
      const res = await callCamera('presets', {
        cameraId: camId,
        op: 'save',
        name: presetName.trim(),
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.ok) {
        setPresetName('');
        void loadDashboard(true, false);
      }
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleNtpSync = async () => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('ntp-sync');
    try {
      const res = await callCamera('ntp-sync', { cameraId: camId });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.ok) void loadDashboard(false, false);
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleArchive = async (item: RecordingItemView) => {
    setBusyAction(`archive:${item.relPath}`);
    try {
      const res = await callCamera('archive', {
        cameraId: item.cameraId,
        relPath: item.relPath,
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.ok) void loadDashboard(false, false);
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleDeleteSaved = async () => {
    if (!deleteTarget) return;
    setBusyAction('delete-saved');
    try {
      const res = await callCamera('delete-saved', {
        cameraId: deleteTarget.cameraId,
        filename: deleteTarget.filename,
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      setDeleteTarget(null);
      if (res.ok) {
        await loadRecordings('saved', recDate);
        void loadDashboard(false, false);
      }
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSaveGlobalConfig = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('save-global');
    try {
      const res = await callCamera('config', {
        op: 'set',
        storageDir: cfgStorageDir.trim(),
        maxStorageGb: Number(cfgMaxGb) || 75,
        minFreeGb: Number(cfgMinFreeGb) || 10,
        segmentSeconds: (Number(cfgSegMin) || 10) * 60,
        visionModel: cfgVisionModel.trim() || 'gemini-3.8-flash',
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.ok) void loadDashboard(false, true);
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSaveCamera = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('save-cam');
    try {
      const res = await callCamera('config', {
        op: 'upsert-camera',
        camera: {
          id: camFormId.trim().toLowerCase(),
          name: camFormName.trim(),
          host: camFormHost.trim(),
          rtspPort: Number(camFormRtspPort) || 554,
          onvifPort: Number(camFormOnvifPort) || 2020,
          username: camFormUser.trim() || 'admin',
          ...(camFormPass ? { password: camFormPass } : {}),
          enabled: camFormEnabled,
          record: camFormRecord,
        },
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.ok) {
        setCamFormPass('');
        void loadDashboard(true, true, camFormId.trim().toLowerCase());
      }
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const selectedCam = data?.selectedCamera ?? null;
  const recorderCamState = selectedCam ? data?.recorder?.cameras?.[selectedCam.id] : undefined;
  const currentLiveSrc = useMemo(() => {
    if (!data?.streamUrls) return '';
    const base = liveMode === 'main' ? data.streamUrls.liveMainUrl : data.streamUrls.liveSubUrl;
    return `${base}&_r=${liveNonce}`;
  }, [data?.streamUrls, liveMode, liveNonce]);

  const currentSnapSrc = useMemo(() => {
    if (!data?.streamUrls) return '';
    return `${data.streamUrls.snapshotUrl}&_s=${snapNonce}`;
  }, [data?.streamUrls, snapNonce]);

  if (loading && !data) {
    return (
      <div className="flex h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        <span>正在读取 196 本地摄像头与录像状态…</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 pb-2">
      {/* Top status summary bar */}
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <VideoIcon className="size-4 text-primary" />
            <span className="text-sm font-medium">
              {selectedCam ? `${selectedCam.name} (${selectedCam.host})` : '未配置摄像头'}
            </span>
            {data?.config?.cameras && data.config.cameras.length > 1 && (
              <div className="flex flex-wrap gap-1">
                {data.config.cameras.map(cam => (
                  <Button
                    key={cam.id}
                    type="button"
                    size="xs"
                    variant={cam.id === selectedCam?.id ? 'default' : 'outline'}
                    onClick={() => handleCameraSwitch(cam.id)}
                  >
                    {cam.name}
                  </Button>
                ))}
              </div>
            )}
            <Badge variant={data?.go2rtc?.running ? 'default' : 'secondary'}>
              go2rtc {data?.go2rtc?.running ? '在线' : '离线'}
            </Badge>
            <Badge variant={recorderCamState?.active ? 'default' : 'outline'}>
              {recorderCamState?.active ? '4K 录像中' : '录像未运行'}
            </Badge>
            {data?.online !== null && data?.online !== undefined && (
              <Badge variant={data.online ? 'default' : 'destructive'}>
                ONVIF {data.online ? '在线' : '不可达'}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {data?.storage && (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <HardDriveIcon className="size-3.5" />
                <span>
                  原片 {formatBytes(data.storage.totalBytes)} / {data.storage.maxStorageGb} GB
                  {data.storage.fsFreeBytes !== null ? ` · 磁盘余 ${formatBytes(data.storage.fsFreeBytes)}` : ''}
                </span>
              </span>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!selectedCam || Boolean(busyAction)}
              onClick={() => void handleNtpSync()}
            >
              <ClockIcon className="size-3.5" />
              <span>本地校时</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={Boolean(busyAction)}
              onClick={() => void loadDashboard(true, false)}
            >
              <RefreshCwIcon className={busyAction.startsWith('refresh') ? 'size-3.5 animate-spin' : 'size-3.5'} />
              <span>刷新</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {notice && (
        <Alert variant={notice.tone === 'err' ? 'error' : 'default'}>
          <AlertDescription className="text-xs">{notice.text}</AlertDescription>
        </Alert>
      )}

      <Tabs
        value={tab}
        onValueChange={val => {
          const next = val as 'live' | 'recordings' | 'config';
          setTab(next);
          if (next === 'recordings') {
            void loadRecordings(recBucket, recDate);
          }
        }}
      >
        <TabsList>
          <TabsTab value="live">实时监控</TabsTab>
          <TabsTab value="recordings">原片回放</TabsTab>
          <TabsTab value="config">摄像头配置</TabsTab>
        </TabsList>

        <TabsPanel value="live" className="mt-3 flex flex-col gap-3">
          {!selectedCam ? (
            <Card>
              <CardContent className="py-8 text-center text-sm text-muted-foreground">
                请先在「摄像头配置」页添加一台局域网摄像头。
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-3 lg:grid-cols-3">
              {/* Video player card */}
              <Card className="lg:col-span-2">
                <CardHeader className="pb-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="text-sm">同源实时预览</CardTitle>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant={liveMode === 'sub' ? 'default' : 'outline'}
                        onClick={() => {
                          setLiveMode('sub');
                          setLiveNonce(n => n + 1);
                        }}
                      >
                        流畅 H.264
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={liveMode === 'main' ? 'default' : 'outline'}
                        onClick={() => {
                          setLiveMode('main');
                          setLiveNonce(n => n + 1);
                        }}
                      >
                        4K 原流
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={liveMode === 'snapshot' ? 'default' : 'outline'}
                        onClick={() => {
                          setLiveMode('snapshot');
                          setSnapNonce(n => n + 1);
                        }}
                      >
                        静态抓拍
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busyAction === 'snapshot'}
                        onClick={() => void handleSnapshot()}
                      >
                        <CameraIcon className="size-3.5" />
                        <span>抓拍并暂存</span>
                      </Button>
                    </div>
                  </div>
                  <CardDescription className="text-xs">
                    {liveMode === 'main'
                      ? '4K HEVC 主码流（部分浏览器需系统 HEVC 硬解，若黑屏可切回流畅 H.264 或静态抓拍）'
                      : liveMode === 'sub'
                        ? '640×360 H.264 子码流，低延迟且全浏览器兼容'
                        : '通过 196 本地 go2rtc 实时抽取 JPEG 帧'}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="overflow-hidden rounded-lg border bg-black">
                    {liveMode === 'snapshot' ? (
                      <img
                        src={currentSnapSrc}
                        alt={`${selectedCam.name} 实时抓拍`}
                        className="aspect-video w-full object-contain"
                      />
                    ) : (
                      <video
                        key={currentLiveSrc}
                        src={currentLiveSrc}
                        controls
                        autoPlay
                        muted
                        playsInline
                        className="aspect-video w-full object-contain"
                      />
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Right column: AI Vision + PTZ */}
              <div className="flex flex-col gap-3">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="flex items-center gap-1.5 text-sm">
                      <SparklesIcon className="size-4 text-amber-500" />
                      <span>AI 看图分析</span>
                    </CardTitle>
                    <CardDescription className="text-xs">
                      仅按需触发单帧识别（模型：{data?.config.visionModel || 'gemini-3.8-flash'}）
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2">
                    <form onSubmit={e => void handleAnalyze(e)} className="flex flex-col gap-2">
                      <Textarea
                        rows={2}
                        value={analyzePrompt}
                        onChange={e => setAnalyzePrompt(e.target.value)}
                        placeholder="输入你想让 AI 重点观察的问题…"
                        className="text-xs"
                      />
                      <Button type="submit" size="sm" loading={busyAction === 'analyze'}>
                        <SparklesIcon className="size-3.5" />
                        <span>AI 分析当前画面</span>
                      </Button>
                    </form>
                    {analysisResult && (
                      <div className="rounded-md border bg-muted/40 p-2.5 text-xs leading-relaxed">
                        <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                          <span>{analysisResult.model || 'Gemini'}</span>
                          <span>{formatTime(analysisResult.at)}</span>
                        </div>
                        <p className="whitespace-pre-wrap">{analysisResult.text}</p>
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">云台与预置位</CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    <div className="grid grid-cols-3 gap-1.5 justify-items-center">
                      <div />
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="outline"
                        aria-label="向上"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handlePtz('up')}
                      >
                        <ArrowUpIcon className="size-4" />
                      </Button>
                      <div />
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="outline"
                        aria-label="向左"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handlePtz('left')}
                      >
                        <ArrowLeftIcon className="size-4" />
                      </Button>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="secondary"
                        aria-label="急停"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handlePtz('stop')}
                      >
                        <SquareIcon className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="outline"
                        aria-label="向右"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handlePtz('right')}
                      >
                        <ArrowRightIcon className="size-4" />
                      </Button>
                      <div />
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="outline"
                        aria-label="向下"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handlePtz('down')}
                      >
                        <ArrowDownIcon className="size-4" />
                      </Button>
                      <div />
                    </div>

                    {data?.presets && data.presets.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {data.presets.slice(0, 8).map(p => (
                          <Button
                            key={p.token}
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleGotoPreset(p.token)}
                          >
                            {p.name}
                          </Button>
                        ))}
                      </div>
                    )}

                    <form onSubmit={e => void handleSavePreset(e)} className="flex gap-1.5">
                      <Input
                        value={presetName}
                        onChange={e => setPresetName(e.target.value)}
                        placeholder="新预置位名称"
                        className="h-8 text-xs"
                      />
                      <Button
                        type="submit"
                        size="xs"
                        variant="outline"
                        disabled={!presetName.trim() || Boolean(busyAction)}
                      >
                        <PlusIcon className="size-3.5" />
                        <span>保存</span>
                      </Button>
                    </form>
                  </CardContent>
                </Card>
              </div>
            </div>
          )}
        </TabsPanel>

        <TabsPanel value="recordings" className="mt-3 flex flex-col gap-3">
          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <FilmIcon className="size-4" />
                  <span>196 本地 4K 原片回放</span>
                </CardTitle>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant={recBucket === 'raw' ? 'default' : 'outline'}
                    onClick={() => {
                      setRecBucket('raw');
                      void loadRecordings('raw', recDate);
                    }}
                  >
                    循环原片 ({data?.storage.rawCount ?? 0})
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={recBucket === 'saved' ? 'default' : 'outline'}
                    onClick={() => {
                      setRecBucket('saved');
                      void loadRecordings('saved', recDate);
                    }}
                  >
                    锁定归档 ({data?.storage.savedCount ?? 0})
                  </Button>
                  {recBucket === 'raw' && data?.recordings.dates && data.recordings.dates.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {data.recordings.dates.map(d => (
                        <Button
                          key={d}
                          type="button"
                          size="xs"
                          variant={recDate === d ? 'secondary' : 'ghost'}
                          onClick={() => {
                            setRecDate(d);
                            void loadRecordings('raw', d);
                          }}
                        >
                          {d}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              <CardDescription className="text-xs">
                原片存储在 196 `/mnt/data/camera`，未经转码直接落盘。正在录制的分片支持边录边看；重要片段可一键锁定到 `saved/` 免清理。
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3 lg:grid-cols-5">
              <div className="lg:col-span-3">
                {activeRec ? (
                  <div className="flex flex-col gap-2">
                    <div className="overflow-hidden rounded-lg border bg-black">
                      <video
                        key={activeRec.playUrl}
                        src={activeRec.playUrl}
                        controls
                        playsInline
                        className="aspect-video w-full object-contain"
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-muted-foreground">
                        {activeRec.relPath} ({formatBytes(activeRec.sizeBytes)})
                      </span>
                      <div className="flex items-center gap-1.5">
                        <a
                          href={activeRec.downloadUrl}
                          download={activeRec.filename}
                          className="inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium hover:bg-accent"
                        >
                          <DownloadIcon className="size-3.5" />
                          <span>下载原片</span>
                        </a>
                        {activeRec.bucket === 'raw' ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleArchive(activeRec)}
                          >
                            <BookmarkCheckIcon className="size-3.5" />
                            <span>锁定归档</span>
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="destructive"
                            disabled={Boolean(busyAction)}
                            onClick={() => setDeleteTarget(activeRec)}
                          >
                            <Trash2Icon className="size-3.5" />
                            <span>删除归档</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex h-48 items-center justify-center rounded-lg border text-sm text-muted-foreground">
                    {busyAction === 'recordings' ? '正在加载录像分片…' : '暂无可回放的原片分片'}
                  </div>
                )}
              </div>

              <div className="flex max-h-96 flex-col gap-1.5 overflow-y-auto lg:col-span-2">
                {recItems.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">当前筛选条件下暂无录像</div>
                ) : (
                  recItems.map(item => {
                    const selected = activeRec?.relPath === item.relPath && activeRec?.bucket === item.bucket;
                    return (
                      <div
                        key={`${item.bucket}:${item.relPath}`}
                        className={`flex items-center justify-between gap-2 rounded-md border p-2 text-xs ${
                          selected ? 'border-primary bg-primary/5' : 'hover:bg-accent/50'
                        }`}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="h-auto flex-1 justify-start gap-1.5 px-1 py-0.5 text-left"
                          onClick={() => setActiveRec(item)}
                        >
                          <PlayIcon className="size-3 shrink-0" />
                          <span className="truncate font-mono">{item.filename}</span>
                          {item.recordingActive && (
                            <Badge variant="default" className="px-1 py-0 text-[10px]">
                              录制中
                            </Badge>
                          )}
                        </Button>
                        <span className="shrink-0 text-[11px] text-muted-foreground">
                          {formatBytes(item.sizeBytes)}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </CardContent>
          </Card>
        </TabsPanel>

        <TabsPanel value="config" className="mt-3 grid gap-3 lg:grid-cols-2">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">摄像头连接参数</CardTitle>
              <CardDescription className="text-xs">
                密码仅安全保存在 196 本地配置文件中；修改时留空即保留原密码。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={e => void handleSaveCamera(e)} className="grid gap-3">
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <Label htmlFor="cam-id" className="text-xs">摄像头 ID</Label>
                    <Input id="cam-id" value={camFormId} onChange={e => setCamFormId(e.target.value)} required />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="cam-name" className="text-xs">显示名称</Label>
                    <Input id="cam-name" value={camFormName} onChange={e => setCamFormName(e.target.value)} required />
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="col-span-1 grid gap-1">
                    <Label htmlFor="cam-host" className="text-xs">局域网 IP</Label>
                    <Input id="cam-host" value={camFormHost} onChange={e => setCamFormHost(e.target.value)} required />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="cam-rtsp" className="text-xs">RTSP 端口</Label>
                    <Input id="cam-rtsp" value={camFormRtspPort} onChange={e => setCamFormRtspPort(e.target.value)} />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="cam-onvif" className="text-xs">ONVIF 端口</Label>
                    <Input id="cam-onvif" value={camFormOnvifPort} onChange={e => setCamFormOnvifPort(e.target.value)} />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <Label htmlFor="cam-user" className="text-xs">用户名</Label>
                    <Input id="cam-user" value={camFormUser} onChange={e => setCamFormUser(e.target.value)} />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="cam-pass" className="text-xs">
                      本地密码{selectedCam?.hasPassword ? '（已设置，留空不改）' : ''}
                    </Label>
                    <Input
                      id="cam-pass"
                      type="password"
                      value={camFormPass}
                      onChange={e => setCamFormPass(e.target.value)}
                      placeholder={selectedCam?.hasPassword ? '••••••••' : '输入摄像头本地密码'}
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="flex items-center gap-1.5">
                    <Checkbox checked={camFormEnabled} onCheckedChange={v => setCamFormEnabled(Boolean(v))} />
                    <span>启用接入</span>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <Checkbox checked={camFormRecord} onCheckedChange={v => setCamFormRecord(Boolean(v))} />
                    <span>7×24 录制 4K 原片</span>
                  </label>
                </div>
                <Button type="submit" size="sm" loading={busyAction === 'save-cam'}>
                  保存摄像头配置
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">196 存储配额与 AI 分析模型</CardTitle>
              <CardDescription className="text-xs">
                超过配额或磁盘低于保留阈值时自动清理最旧 `raw/` 分片，`saved/` 永不自动删除。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={e => void handleSaveGlobalConfig(e)} className="grid gap-3">
                <div className="grid gap-1">
                  <Label htmlFor="cfg-storage" className="text-xs">196 存储目录</Label>
                  <Input id="cfg-storage" value={cfgStorageDir} onChange={e => setCfgStorageDir(e.target.value)} />
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="grid gap-1">
                    <Label htmlFor="cfg-max-gb" className="text-xs">配额上限 (GB)</Label>
                    <Input id="cfg-max-gb" value={cfgMaxGb} onChange={e => setCfgMaxGb(e.target.value)} />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="cfg-free-gb" className="text-xs">保留余量 (GB)</Label>
                    <Input id="cfg-free-gb" value={cfgMinFreeGb} onChange={e => setCfgMinFreeGb(e.target.value)} />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="cfg-seg-min" className="text-xs">分片时长 (分钟)</Label>
                    <Input id="cfg-seg-min" value={cfgSegMin} onChange={e => setCfgSegMin(e.target.value)} />
                  </div>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="cfg-model" className="text-xs">视觉分析模型</Label>
                  <Input id="cfg-model" value={cfgVisionModel} onChange={e => setCfgVisionModel(e.target.value)} />
                </div>
                <Button type="submit" size="sm" variant="outline" loading={busyAction === 'save-global'}>
                  保存存储与模型配置
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsPanel>
      </Tabs>

      <ConfirmActionDialog
        open={Boolean(deleteTarget)}
        onOpenChange={open => {
          if (!open) setDeleteTarget(null);
        }}
        title="确认删除已归档录像？"
        description={deleteTarget ? `将永久删除 saved/${deleteTarget.filename}，删除后无法恢复。` : ''}
        busy={busyAction === 'delete-saved'}
        onConfirm={handleDeleteSaved}
      />
    </div>
  );
}
