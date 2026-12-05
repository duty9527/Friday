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
  EyeOffIcon,
  FilmIcon,
  HardDriveIcon,
  LightbulbIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  UserCheckIcon,
  VideoIcon,
  XIcon,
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

interface CameraFeaturesView {
  privacy: boolean | null;
  autoTrack: boolean | null;
  autoTrackPeopleOnly: boolean | null;
  trackMode?: string | null;
  backTimeSec?: number | null;
  led: boolean | null;
  timingReboot: {
    enabled: boolean;
    day: string;
    time: string;
  } | null;
  wideDynamic: boolean | null;
  noiseReduce3d: boolean | null;
  ldc: boolean | null;
  nightVisionMode?: string | null;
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
  features?: CameraFeaturesView | null;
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
  const [analyzePrompt, setAnalyzePrompt] = useState('');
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

  // Device built-in features state (SLP)
  const [featPrivacy, setFeatPrivacy] = useState(false);
  const [featAutoTrack, setFeatAutoTrack] = useState(false);
  const [featLed, setFeatLed] = useState(true);
  const [featReboot, setFeatReboot] = useState(false);
  const [featWdr, setFeatWdr] = useState(false);
  const [feat3dNr, setFeat3dNr] = useState(false);
  const [featLdc, setFeatLdc] = useState(false);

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

  const applyDashboard = useCallback(
    (d: CameraDashboardPayload, syncForm = false) => {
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
        if (d.features) {
          setFeatPrivacy(Boolean(d.features.privacy));
          setFeatAutoTrack(Boolean(d.features.autoTrack));
          setFeatLed(d.features.led !== false);
          setFeatReboot(Boolean(d.features.timingReboot?.enabled));
          setFeatWdr(Boolean(d.features.wideDynamic));
          setFeat3dNr(Boolean(d.features.noiseReduce3d));
          setFeatLdc(Boolean(d.features.ldc));
        }
      }
    },
    [selectedCamId],
  );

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

  const handleTabChange = (next: 'live' | 'recordings' | 'config') => {
    setTab(next);
    if (next === 'recordings') {
      void loadRecordings(recBucket, recDate);
    }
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

  const handleToggleFeature = async (key: 'privacy' | 'autoTrack' | 'led', nextVal: boolean) => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction(`feat:${key}`);
    try {
      const res = await callCamera<{ features?: CameraFeaturesView }>('features', {
        cameraId: camId,
        op: 'set',
        [key]: nextVal,
        ...(key === 'autoTrack' ? { autoTrackPeopleOnly: true } : {}),
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.data?.features) {
        const f = res.data.features;
        setData(prev => (prev ? { ...prev, features: f } : prev));
        setFeatPrivacy(Boolean(f.privacy));
        setFeatAutoTrack(Boolean(f.autoTrack));
        setFeatLed(f.led !== false);
      }
    } catch (err) {
      if (mountedRef.current) setNotice({ tone: 'err', text: errorText(err) });
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSaveFeatures = async (e: FormEvent) => {
    e.preventDefault();
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('save-features');
    try {
      const res = await callCamera<{ features?: CameraFeaturesView }>('features', {
        cameraId: camId,
        op: 'set',
        privacy: featPrivacy,
        autoTrack: featAutoTrack,
        autoTrackPeopleOnly: true,
        led: featLed,
        timingReboot: featReboot,
        rebootDay: '7',
        rebootTime: '03:00:00',
        wideDynamic: featWdr,
        noiseReduce3d: feat3dNr,
        ldc: featLdc,
      });
      if (!mountedRef.current) return;
      setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      if (res.data?.features) {
        const f = res.data.features;
        setData(prev => (prev ? { ...prev, features: f } : prev));
        setFeatPrivacy(Boolean(f.privacy));
        setFeatAutoTrack(Boolean(f.autoTrack));
        setFeatLed(f.led !== false);
        setFeatReboot(Boolean(f.timingReboot?.enabled));
        setFeatWdr(Boolean(f.wideDynamic));
        setFeat3dNr(Boolean(f.noiseReduce3d));
        setFeatLdc(Boolean(f.ldc));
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
      <div className="flex h-full min-h-48 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        <span>正在读取 196 本地摄像头与录像状态…</span>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-2.5 lg:overflow-hidden">
      {/* Merged single-row top bar: view switcher + device/storage telemetry + actions */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-lg bg-muted p-0.5">
            <Button
              type="button"
              size="xs"
              variant={tab === 'live' ? 'default' : 'ghost'}
              onClick={() => handleTabChange('live')}
            >
              实时监控
            </Button>
            <Button
              type="button"
              size="xs"
              variant={tab === 'recordings' ? 'default' : 'ghost'}
              onClick={() => handleTabChange('recordings')}
            >
              原片回放
            </Button>
            <Button
              type="button"
              size="xs"
              variant={tab === 'config' ? 'default' : 'ghost'}
              onClick={() => handleTabChange('config')}
            >
              配置
            </Button>
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <VideoIcon className="size-3.5 text-primary" />
            <span className="font-medium">
              {selectedCam ? `${selectedCam.name} (${selectedCam.host})` : '未配置摄像头'}
            </span>
          </div>

          {data?.config?.cameras && data.config.cameras.length > 1 && (
            <div className="flex flex-wrap gap-1">
              {data.config.cameras.map(cam => (
                <Button
                  key={cam.id}
                  type="button"
                  size="xs"
                  variant={cam.id === selectedCam?.id ? 'secondary' : 'ghost'}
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
                {formatBytes(data.storage.totalBytes)}/{data.storage.maxStorageGb}GB
                {data.storage.fsFreeBytes !== null ? ` · 余 ${formatBytes(data.storage.fsFreeBytes)}` : ''}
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
            <span>校时</span>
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
      </div>

      {notice && (
        <Alert variant={notice.tone === 'err' ? 'error' : 'default'} className="shrink-0 py-1.5">
          <AlertDescription className="flex items-center justify-between gap-2 text-xs">
            <span className="truncate">{notice.text}</span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {tab === 'live' && (
        !selectedCam ? (
          <div className="flex flex-1 items-center justify-center rounded-xl border bg-card text-sm text-muted-foreground">
            请先在「配置」页添加一台局域网摄像头。
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_312px] lg:overflow-hidden">
            {/* Left primary video stage: fills exact remaining height with object-contain */}
            <div className="flex min-h-64 flex-col overflow-hidden rounded-xl border bg-card lg:min-h-0">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-medium">同源实时预览</span>
                  <span className="text-muted-foreground">
                    {liveMode === 'main'
                      ? '4K HEVC 主码流'
                      : liveMode === 'sub'
                        ? '640×360 H.264 流畅流'
                        : '196 实时 JPEG 抓拍'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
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
                    <span>抓拍</span>
                  </Button>
                </div>
              </div>

              <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
                {liveMode === 'snapshot' ? (
                  <img
                    src={currentSnapSrc}
                    alt={`${selectedCam.name} 实时抓拍`}
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <video
                    key={currentLiveSrc}
                    src={currentLiveSrc}
                    controls
                    autoPlay
                    muted
                    playsInline
                    className="h-full w-full object-contain"
                  />
                )}
              </div>
            </div>

            {/* Right control dock: compact PTZ + scrollable AI vision card */}
            <div className="flex min-h-0 flex-col gap-2.5 lg:overflow-hidden">
              {/* Compact PTZ & Presets card */}
              <div className="flex shrink-0 flex-col gap-2 rounded-xl border bg-card p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">云台与预置位</span>
                  <span className="text-[11px] text-muted-foreground">ONVIF</span>
                </div>

                <div className="flex items-start gap-3">
                  <div className="grid shrink-0 grid-cols-3 gap-1">
                    <div />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向上"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('up')}
                    >
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <div />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向左"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('left')}
                    >
                      <ArrowLeftIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="secondary"
                      aria-label="急停"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('stop')}
                    >
                      <SquareIcon className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向右"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('right')}
                    >
                      <ArrowRightIcon className="size-3.5" />
                    </Button>
                    <div />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向下"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('down')}
                    >
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <div />
                  </div>

                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    {data?.presets && data.presets.length > 0 ? (
                      <div className="flex max-h-14 flex-wrap gap-1 overflow-y-auto">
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
                    ) : (
                      <span className="text-[11px] text-muted-foreground">点击右上「刷新」读取预置位</span>
                    )}

                    <form onSubmit={e => void handleSavePreset(e)} className="flex gap-1">
                      <Input
                        value={presetName}
                        onChange={e => setPresetName(e.target.value)}
                        placeholder="新预置位名"
                        className="h-7 text-xs"
                      />
                      <Button
                        type="submit"
                        size="xs"
                        variant="outline"
                        disabled={!presetName.trim() || Boolean(busyAction)}
                      >
                        <PlusIcon className="size-3" />
                        <span>保存</span>
                      </Button>
                    </form>
                  </div>
                </div>

                {/* Compact built-in device quick toggles */}
                <div className="flex flex-wrap items-center gap-1.5 border-t pt-2">
                  <Button
                    type="button"
                    size="xs"
                    variant={data?.features?.privacy ? 'destructive' : 'outline'}
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleToggleFeature('privacy', !data?.features?.privacy)}
                  >
                    <EyeOffIcon className="size-3" />
                    <span>{data?.features?.privacy ? '隐私遮蔽中' : '隐私遮蔽'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={data?.features?.autoTrack ? 'default' : 'outline'}
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleToggleFeature('autoTrack', !data?.features?.autoTrack)}
                  >
                    <UserCheckIcon className="size-3" />
                    <span>{data?.features?.autoTrack ? '自动跟人:开' : '自动跟人'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={data?.features?.led !== false ? 'secondary' : 'outline'}
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleToggleFeature('led', !(data?.features?.led ?? true))}
                  >
                    <LightbulbIcon className="size-3" />
                    <span>{data?.features?.led === false ? '指示灯:关' : '指示灯:开'}</span>
                  </Button>
                </div>
              </div>

              {/* Flexible AI Vision card: internal scroll for long answers */}
              <div className="flex min-h-40 flex-1 flex-col gap-2 overflow-hidden rounded-xl border bg-card p-3 lg:min-h-0">
                <div className="flex shrink-0 items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                    <SparklesIcon className="size-3.5 text-amber-500" />
                    <span>AI 看图分析</span>
                  </span>
                  <Badge variant="outline" className="text-[10px]">
                    {data?.config.visionModel || 'gemini-3.8-flash'}
                  </Badge>
                </div>

                <form onSubmit={e => void handleAnalyze(e)} className="flex shrink-0 gap-1.5">
                  <Input
                    value={analyzePrompt}
                    onChange={e => setAnalyzePrompt(e.target.value)}
                    placeholder="输入问题，留空默认综合巡检…"
                    className="h-8 text-xs"
                  />
                  <Button type="submit" size="xs" loading={busyAction === 'analyze'} className="shrink-0">
                    <SparklesIcon className="size-3.5" />
                    <span>分析</span>
                  </Button>
                </form>

                <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border bg-muted/30 p-2.5 text-xs leading-relaxed">
                  {analysisResult ? (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                        <span>{analysisResult.model || 'Gemini'}</span>
                        <span>{formatTime(analysisResult.at)}</span>
                      </div>
                      <p className="whitespace-pre-wrap">{analysisResult.text}</p>
                    </div>
                  ) : (
                    <p className="text-muted-foreground">
                      按需抓取当前高清帧进行场景、人物/物品状态识别。未点击时零模型开销。
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )
      )}

      {tab === 'recordings' && (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_300px] lg:overflow-hidden">
          {/* Left recording player */}
          <div className="flex min-h-64 flex-col overflow-hidden rounded-xl border bg-card lg:min-h-0">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <FilmIcon className="size-3.5 shrink-0 text-primary" />
                <span className="truncate font-mono">
                  {activeRec ? `${activeRec.relPath} (${formatBytes(activeRec.sizeBytes)})` : '196 本地 4K 原片回放'}
                </span>
              </div>
              {activeRec && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <a
                    href={activeRec.downloadUrl}
                    download={activeRec.filename}
                    className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-accent"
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
              )}
            </div>

            <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
              {activeRec ? (
                <video
                  key={activeRec.playUrl}
                  src={activeRec.playUrl}
                  controls
                  playsInline
                  className="h-full w-full object-contain"
                />
              ) : (
                <span className="text-sm text-muted-foreground">
                  {busyAction === 'recordings' ? '正在加载录像分片…' : '暂无可回放的原片分片'}
                </span>
              )}
            </div>
          </div>

          {/* Right scrollable segment timeline */}
          <div className="flex min-h-64 flex-col overflow-hidden rounded-xl border bg-card lg:min-h-0">
            <div className="flex shrink-0 flex-col gap-2 border-b p-2.5">
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  className="flex-1"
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
                  className="flex-1"
                  variant={recBucket === 'saved' ? 'default' : 'outline'}
                  onClick={() => {
                    setRecBucket('saved');
                    void loadRecordings('saved', recDate);
                  }}
                >
                  锁定归档 ({data?.storage.savedCount ?? 0})
                </Button>
              </div>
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

            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {recItems.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">当前筛选条件下暂无录像</div>
              ) : (
                <div className="flex flex-col gap-1">
                  {recItems.map(item => {
                    const selected = activeRec?.relPath === item.relPath && activeRec?.bucket === item.bucket;
                    return (
                      <Button
                        key={`${item.bucket}:${item.relPath}`}
                        type="button"
                        variant={selected ? 'secondary' : 'ghost'}
                        size="xs"
                        className="h-auto w-full justify-between gap-2 px-2 py-1.5 text-left"
                        onClick={() => setActiveRec(item)}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <PlayIcon className="size-3 shrink-0" />
                          <span className="truncate font-mono">{item.filename}</span>
                          {item.recordingActive && (
                            <Badge variant="default" className="px-1 py-0 text-[10px]">
                              录制中
                            </Badge>
                          )}
                        </span>
                        <span className="shrink-0 text-[11px] text-muted-foreground">
                          {formatBytes(item.sizeBytes)}
                        </span>
                      </Button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'config' && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="grid items-start gap-3 lg:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">摄像头连接参数</CardTitle>
                <CardDescription className="text-xs">
                  密码仅安全保存在 196 本地配置文件中；修改时留空即保留原密码。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSaveCamera(e)} className="grid gap-2.5">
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
                    <div className="grid gap-1">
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
                <form onSubmit={e => void handleSaveGlobalConfig(e)} className="grid gap-2.5">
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

            <Card className="lg:col-span-2">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">摄像头端侧内置功能（纯本地生效）</CardTitle>
                <CardDescription className="text-xs">
                  直接写入摄像头本地固件，不依赖云端或手机 App；开启 WDR、3D 降噪与定时重启可兼顾画质与 7×24 稳定性。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSaveFeatures(e)} className="flex flex-col gap-3">
                  <div className="grid gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-4">
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featReboot} onCheckedChange={v => setFeatReboot(Boolean(v))} />
                      <span>每周定时重启（周日 03:00）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featWdr} onCheckedChange={v => setFeatWdr(Boolean(v))} />
                      <span>宽动态（WDR 防逆光）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={feat3dNr} onCheckedChange={v => setFeat3dNr(Boolean(v))} />
                      <span>3D 数字降噪（夜景降码率）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featLdc} onCheckedChange={v => setFeatLdc(Boolean(v))} />
                      <span>广角畸变矫正（LDC）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featAutoTrack} onCheckedChange={v => setFeatAutoTrack(Boolean(v))} />
                      <span>人形自动跟拍（水平）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featPrivacy} onCheckedChange={v => setFeatPrivacy(Boolean(v))} />
                      <span>物理隐私遮蔽（藏镜）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featLed} onCheckedChange={v => setFeatLed(Boolean(v))} />
                      <span>机身状态指示灯</span>
                    </label>
                  </div>
                  <div className="flex items-center justify-end">
                    <Button type="submit" size="sm" disabled={!selectedCam} loading={busyAction === 'save-features'}>
                      应用端侧内置功能
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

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
